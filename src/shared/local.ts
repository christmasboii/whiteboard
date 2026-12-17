import type { Doc, Op } from "./crdt.ts";

// Serverless mode for the static demo (GitHub Pages): tabs of the same
// browser sync through a BroadcastChannel and share a log in localStorage.
// The CRDT doesn't care how ops travel, so the same Doc works unchanged.
export class LocalSync {
  private ch: BroadcastChannel;
  private log: Op[] = [];
  private key: string;
  private offline = false;
  private outbox: Op[] = [];
  private timer?: ReturnType<typeof setTimeout>;

  constructor(room: string, doc: Doc) {
    this.key = `wb-local:${room}`;
    this.ch = new BroadcastChannel(`wb:${room}`);
    const saved = localStorage.getItem(this.key);
    if (saved) doc.applyRemote(JSON.parse(saved));
    this.log = saved ? JSON.parse(saved) : [];

    doc.onChange((ops, local) => {
      this.log.push(...ops);
      this.persist();
      if (!local) return;
      if (this.offline) this.outbox.push(...ops);
      else this.ch.postMessage({ type: "ops", ops });
    });
    this.ch.onmessage = (ev) => {
      if (this.offline) return;
      const m = ev.data;
      if (m.type === "ops") doc.applyRemote(m.ops);
      if (m.type === "hello") this.ch.postMessage({ type: "ops", ops: this.log });
    };
    this.ch.postMessage({ type: "hello" }); // ask open tabs for what they have
  }

  private persist() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      // Merge with what other tabs saved; duplicates are dropped by the Doc anyway.
      localStorage.setItem(this.key, JSON.stringify(this.log));
    }, 300);
  }

  setOffline(off: boolean) {
    this.offline = off;
    if (!off) {
      this.ch.postMessage({ type: "ops", ops: this.outbox });
      this.outbox = [];
      this.ch.postMessage({ type: "hello" }); // pull what we missed
    }
  }
}
