import { createServer, type Server as HttpServer } from "node:http";
import { readFile, mkdir, appendFile, writeFile, rename } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { join, extname, normalize } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { missingOps, opId, type Op, type VersionVector } from "../shared/crdt.ts";
import { compact } from "../shared/compact.ts";
import { LIMITS, type ClientMsg, type Presence, type ServerMsg } from "../shared/protocol.ts";

interface Client {
  ws: WebSocket;
  actor: string;
  room: Room;
  tokens: number;
  lastRefill: number;
}

interface Room {
  name: string;
  log: Op[];
  seen: Set<string>;
  vector: VersionVector;
  clients: Set<Client>;
  presence: Map<string, Presence>;
  sinceCompaction: number;
  outbox: Op[]; // ops waiting for the next broadcast tick
  flushTimer?: ReturnType<typeof setTimeout>;
  writing: Promise<void>; // serializes file writes for this room
}

export interface ServerOptions {
  port: number;
  dataDir: string;
  publicDir: string;
  compactEvery?: number;
}

export interface Stats {
  rooms: number;
  clients: number;
  opsReceived: number;
  opsBroadcast: number;
  compactions: number;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
};

export class WhiteboardServer {
  private rooms = new Map<string, Room>();
  private http: HttpServer;
  private wss: WebSocketServer;
  readonly stats: Stats = { rooms: 0, clients: 0, opsReceived: 0, opsBroadcast: 0, compactions: 0 };

  private opts: ServerOptions;

  constructor(opts: ServerOptions) {
    this.opts = opts;
    this.http = createServer((req, res) => void this.serveStatic(req.url ?? "/", res));
    this.wss = new WebSocketServer({ server: this.http, maxPayload: LIMITS.maxMessageBytes });
    this.wss.on("connection", (ws) => this.onConnection(ws));
  }

  async listen(): Promise<number> {
    await mkdir(this.opts.dataDir, { recursive: true });
    await new Promise<void>((r) => this.http.listen(this.opts.port, r));
    const addr = this.http.address();
    return typeof addr === "object" && addr ? addr.port : this.opts.port;
  }

  async close(): Promise<void> {
    for (const r of this.rooms.values()) clearTimeout(r.flushTimer);
    for (const c of this.wss.clients) c.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
    await new Promise<void>((r) => this.http.close(() => r()));
    await Promise.all([...this.rooms.values()].map((r) => r.writing));
  }

  // ---------------------------------------------------------------- static files

  private async serveStatic(url: string, res: import("node:http").ServerResponse) {
    const path = url.split("?")[0];
    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(this.stats));
      return;
    }
    const rel = normalize(path === "/" ? "/index.html" : path).replace(/^([/\\])+/, "");
    if (rel.includes("..")) return void res.writeHead(400).end();
    try {
      const body = await readFile(join(this.opts.publicDir, rel));
      res.writeHead(200, { "content-type": MIME[extname(rel)] ?? "application/octet-stream" }).end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  }

  // ---------------------------------------------------------------- rooms

  private room(name: string): Room {
    let r = this.rooms.get(name);
    if (r) return r;
    const log: Op[] = [];
    const file = this.file(name);
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line) continue;
        try {
          log.push(JSON.parse(line));
        } catch {
          break; // torn last line after a crash: ignore it
        }
      }
    }
    r = { name, log: [], seen: new Set(), vector: {}, clients: new Set(), presence: new Map(), sinceCompaction: 0, outbox: [], writing: Promise.resolve() };
    for (const op of log) this.record(r, op);
    this.rooms.set(name, r);
    this.stats.rooms = this.rooms.size;
    return r;
  }

  private file(room: string) {
    return join(this.opts.dataDir, `${room}.jsonl`);
  }

  /** Add an op to the room's log if new. */
  private record(r: Room, op: Op): boolean {
    const id = opId(op);
    if (r.seen.has(id)) return false;
    r.seen.add(id);
    r.log.push(op);
    r.vector[op.clock.a] = Math.max(r.vector[op.clock.a] ?? 0, op.clock.c);
    return true;
  }

  private persist(r: Room, ops: Op[]) {
    const lines = ops.map((o) => JSON.stringify(o)).join("\n") + "\n";
    r.sinceCompaction += ops.length;
    const every = this.opts.compactEvery ?? 5000;
    r.writing = r.writing.then(async () => {
      await appendFile(this.file(r.name), lines);
      if (r.sinceCompaction >= every) await this.compactRoom(r);
    });
  }

  private async compactRoom(r: Room) {
    r.sinceCompaction = 0;
    const before = r.log.length;
    r.log = compact(r.log);
    // Write to a temp file and rename: a crash leaves the old or new file, never half.
    const tmp = this.file(r.name) + ".tmp";
    await writeFile(tmp, r.log.map((o) => JSON.stringify(o)).join("\n") + "\n");
    await rename(tmp, this.file(r.name));
    this.stats.compactions++;
    if (process.env.WB_DEBUG) console.log(`compacted ${r.name}: ${before} -> ${r.log.length} ops`);
  }

  // ---------------------------------------------------------------- connections

  private onConnection(ws: WebSocket) {
    let client: Client | undefined;
    ws.on("message", (data) => {
      let msg: ClientMsg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return this.fail(ws, "bad json");
      }
      if (!client) {
        if (msg.type !== "hello" || !LIMITS.roomName.test(msg.room) || !/^[a-zA-Z0-9_-]{4,40}$/.test(msg.actor)) {
          return this.fail(ws, "expected hello with valid room and actor");
        }
        client = this.join(ws, msg.room, msg.actor, msg.vector ?? {});
        return;
      }
      if (msg.type === "ops") this.onOps(client, msg.ops);
      else if (msg.type === "presence") this.onPresence(client, msg.p);
    });
    ws.on("close", () => client && this.leave(client));
    ws.on("error", () => ws.terminate());
  }

  private join(ws: WebSocket, roomName: string, actor: string, vector: VersionVector): Client {
    const room = this.room(roomName);
    const client: Client = { ws, actor, room, tokens: LIMITS.opsPerSecond, lastRefill: Date.now() };
    room.clients.add(client);
    this.stats.clients++;
    this.send(ws, {
      type: "welcome",
      ops: missingOps(room.log, vector),
      yourAck: room.vector[actor] ?? 0,
      peers: Object.fromEntries(room.presence),
    });
    return client;
  }

  private leave(c: Client) {
    c.room.clients.delete(c);
    c.room.presence.delete(c.actor);
    this.stats.clients--;
    this.broadcast(c.room, { type: "leave", actor: c.actor }, c);
  }

  private onOps(c: Client, ops: unknown) {
    if (!Array.isArray(ops) || ops.length > LIMITS.maxOpsPerMessage) return this.fail(c.ws, "too many ops");
    // Token bucket: refill continuously, spend one token per op.
    const now = Date.now();
    c.tokens = Math.min(LIMITS.opsPerSecond, c.tokens + ((now - c.lastRefill) / 1000) * LIMITS.opsPerSecond);
    c.lastRefill = now;
    if (ops.length > c.tokens) return this.fail(c.ws, "rate limited");
    c.tokens -= ops.length;

    const fresh: Op[] = [];
    for (const op of ops) {
      if (!validOp(op)) return this.fail(c.ws, "invalid op");
      // A client may only author ops under its own actor id.
      if (op.clock.a !== c.actor) return this.fail(c.ws, "op from another actor");
      if (this.record(c.room, op)) fresh.push(op);
    }
    this.stats.opsReceived += ops.length;
    if (fresh.length) {
      this.persist(c.room, fresh);
      this.enqueue(c.room, fresh);
    }
    this.send(c.ws, { type: "ack", upTo: c.room.vector[c.actor] ?? 0 });
  }

  private onPresence(c: Client, p: Presence) {
    if (!p || typeof p.x !== "number" || typeof p.y !== "number") return;
    const clean = { x: p.x, y: p.y, name: String(p.name).slice(0, 32), color: String(p.color).slice(0, 16) };
    c.room.presence.set(c.actor, clean);
    this.broadcast(c.room, { type: "presence", actor: c.actor, p: clean }, c);
  }

  /**
   * Batch broadcasts: collect ops for up to BATCH_MS, then send them to
   * every client as ONE message. Without this, 50 clients each sending 20
   * edits/s means 50,000 WebSocket frames per second; with it, the frame
   * count depends on the tick rate, not the edit rate. The sender gets its
   * own ops back too, which it ignores (ops are idempotent); that lets the
   * server serialize each batch once instead of once per recipient.
   */
  private enqueue(room: Room, ops: Op[]) {
    room.outbox.push(...ops);
    if (room.flushTimer) return;
    room.flushTimer = setTimeout(() => {
      room.flushTimer = undefined;
      const batch = room.outbox;
      room.outbox = [];
      this.broadcast(room, { type: "ops", ops: batch });
    }, BATCH_MS);
  }

  private broadcast(room: Room, msg: ServerMsg, except?: Client) {
    const data = JSON.stringify(msg); // serialize once, send to everyone
    for (const c of room.clients) {
      if (c === except || c.ws.readyState !== WebSocket.OPEN) continue;
      // Slow consumer protection: drop a client whose send buffer keeps growing
      // instead of letting it use unbounded server memory. It resyncs on reconnect.
      if (c.ws.bufferedAmount > 8 * 1024 * 1024) {
        c.ws.terminate();
        continue;
      }
      c.ws.send(data);
      if (msg.type === "ops") this.stats.opsBroadcast += msg.ops.length;
    }
  }

  private send(ws: WebSocket, msg: ServerMsg) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private fail(ws: WebSocket, message: string) {
    this.send(ws, { type: "error", message });
    ws.close(1008, message);
  }
}

const BATCH_MS = 10;

const KINDS = new Set(["stroke", "rect", "ellipse", "text"]);
const NUMERIC = ["x", "y", "w", "h", "width", "z"];

export function validOp(op: any): op is Op {
  if (!op || typeof op.id !== "string" || op.id.length > 64) return false;
  if (!op.clock || !Number.isSafeInteger(op.clock.c) || op.clock.c < 1 || typeof op.clock.a !== "string") return false;
  if (op.t === "del") return true;
  if (op.t !== "set" || typeof op.fields !== "object" || op.fields === null) return false;
  const f = op.fields;
  for (const k of Object.keys(f)) {
    if (NUMERIC.includes(k)) {
      if (!Number.isFinite(f[k])) return false;
    } else if (k === "kind") {
      if (!KINDS.has(f[k])) return false;
    } else if (k === "color") {
      if (typeof f[k] !== "string" || f[k].length > 32) return false;
    } else if (k === "text") {
      if (typeof f[k] !== "string" || f[k].length > 2000) return false;
    } else if (k === "points") {
      if (!Array.isArray(f[k]) || f[k].length > LIMITS.maxPointsPerStroke * 2 || !f[k].every(Number.isFinite)) return false;
    } else return false; // unknown field
  }
  return true;
}
