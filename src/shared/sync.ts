import { Doc, opId, type Op } from "./crdt.ts";
import type { ClientMsg, Presence, ServerMsg } from "./protocol.ts";

// Client-side sync engine. Works in the browser and in Node tests (pass the
// WebSocket class and a storage object).
//
// Offline-first: every local edit is applied to the Doc immediately and put
// in a pending queue (saved to storage). Pending ops are sent whenever we
// are connected and removed once the server acknowledges them. On reconnect
// the server tells us how far it has our ops, so anything it missed is sent
// again; duplicates are harmless because ops are idempotent.

export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

export class MemoryKV implements KV {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
}

type WSLike = {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: any) => any) | null;
  onmessage: ((ev: any) => any) | null;
  onclose: ((ev: any) => any) | null;
  onerror: ((ev: any) => any) | null;
};

export interface SyncOptions {
  url: string;
  room: string;
  doc: Doc;
  WebSocket: new (url: string) => WSLike;
  storage?: KV;
  onStatus?: (s: "connecting" | "online" | "offline") => void;
  onPresence?: (actor: string, p: Presence | null) => void;
}

export class Sync {
  private ws?: WSLike;
  private pending: Op[] = [];
  private stopped = false;
  private retry = 0;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private storage: KV;
  private key: string;
  status: "connecting" | "online" | "offline" = "connecting";

  private o: SyncOptions;
  private log: Op[] = [];
  private saveTimer?: ReturnType<typeof setTimeout>;

  constructor(o: SyncOptions) {
    this.o = o;
    this.storage = o.storage ?? new MemoryKV();
    this.key = `wb:${o.room}:${o.doc.actor}`;
    // Restore everything we had (our own unsent edits and the last known doc).
    const saved = this.storage.getItem(this.key);
    if (saved) {
      const { log, pending } = JSON.parse(saved) as { log: Op[]; pending: Op[] };
      o.doc.applyRemote(log);
      this.log = log;
      this.pending = pending;
    }
    o.doc.onChange((ops, local) => {
      if (local) {
        this.pending.push(...ops);
        this.scheduleFlush();
      }
      this.save(ops);
    });
    this.connect();
  }

  private save(ops: Op[]) {
    this.log.push(...ops);
    // Throttled: writing the whole log on every pointer move would be slow.
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.storage.setItem(this.key, JSON.stringify({ log: this.log, pending: this.pending })), 300);
  }
  private setStatus(s: Sync["status"]) {
    this.status = s;
    this.o.onStatus?.(s);
  }

  private connect() {
    if (this.stopped) return;
    this.setStatus("connecting");
    const ws = new this.o.WebSocket(this.o.url);
    this.ws = ws;
    ws.onopen = () => {
      this.send({ type: "hello", room: this.o.room, actor: this.o.doc.actor, vector: { ...this.o.doc.vector } });
    };
    ws.onmessage = (ev: { data: unknown }) => this.onMessage(JSON.parse(String(ev.data)) as ServerMsg);
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.setStatus("offline");
      if (this.stopped) return;
      // Exponential backoff with jitter, capped at 10 s, so a server restart
      // isn't hit by every client at the same instant.
      const delay = Math.min(10_000, 250 * 2 ** this.retry) * (0.5 + Math.random() / 2);
      this.retry = Math.min(this.retry + 1, 6);
      setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => ws.close();
  }

  private onMessage(m: ServerMsg) {
    switch (m.type) {
      case "welcome":
        this.retry = 0;
        this.o.doc.applyRemote(m.ops);
        this.ack(m.yourAck);
        this.setStatus("online");
        for (const [a, p] of Object.entries(m.peers)) this.o.onPresence?.(a, p);
        this.flush(); // anything the server didn't have
        break;
      case "ops":
        this.o.doc.applyRemote(m.ops);
        break;
      case "ack":
        this.ack(m.upTo);
        break;
      case "presence":
        this.o.onPresence?.(m.actor, m.p);
        break;
      case "leave":
        this.o.onPresence?.(m.actor, null);
        break;
      case "error":
        console.warn("server error:", m.message);
        break;
    }
  }

  private ack(upTo: number) {
    this.pending = this.pending.filter((op) => op.clock.c > upTo);
  }

  // Batch edits made within a few ms into one message (a drag produces many).
  private scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, 16);
  }

  private flush() {
    if (this.status !== "online" || !this.pending.length) return;
    // De-duplicate in case an op was queued twice, keep order.
    const seen = new Set<string>();
    const ops = this.pending.filter((o) => !seen.has(opId(o)) && seen.add(opId(o)));
    for (let i = 0; i < ops.length; i += 400) this.send({ type: "ops", ops: ops.slice(i, i + 400) });
  }

  presence(p: Presence) {
    if (this.status === "online") this.send({ type: "presence", p });
  }

  private send(m: ClientMsg) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  /** Simulate going offline (for the demo and tests). */
  disconnect() {
    this.stopped = true;
    this.ws?.close();
  }

  reconnect() {
    this.stopped = false;
    this.retry = 0;
    this.connect();
  }

  get pendingCount() {
    return this.pending.length;
  }
}
