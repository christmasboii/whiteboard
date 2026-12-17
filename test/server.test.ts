import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { WhiteboardServer, validOp } from "../src/server/server.ts";
import { Doc, type Shape } from "../src/shared/crdt.ts";
import { MemoryKV, Sync } from "../src/shared/sync.ts";

const shape = (over: Partial<Shape> = {}): Shape => ({ kind: "rect", x: 0, y: 0, w: 10, h: 10, color: "#000", width: 2, z: 1, ...over });

async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

let dir: string;
let server: WhiteboardServer;
let url: string;
const syncs: Sync[] = [];

async function startServer(compactEvery?: number) {
  server = new WhiteboardServer({ port: 0, dataDir: dir, publicDir: dir, compactEvery });
  url = `ws://127.0.0.1:${await server.listen()}`;
}

function client(actor: string, room = "test", storage = new MemoryKV()) {
  const doc = new Doc(actor);
  const sync = new Sync({ url, room, doc, WebSocket: WebSocket as any, storage });
  syncs.push(sync);
  return { doc, sync, storage };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "wb-"));
  await startServer();
});

afterEach(async () => {
  for (const s of syncs.splice(0)) s.disconnect();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("server", () => {
  it("relays edits between clients in the same room only", async () => {
    const a = client("alice1");
    const b = client("bob1");
    const other = client("carol1", "elsewhere");
    await until(() => a.sync.status === "online" && b.sync.status === "online" && other.sync.status === "online");
    a.doc.create("s1", shape({ x: 42 }));
    await until(() => b.doc.get("s1")?.x === 42);
    await new Promise((r) => setTimeout(r, 100));
    expect(other.doc.get("s1")).toBeUndefined();
  });

  it("a late joiner receives the existing board", async () => {
    const a = client("alice2");
    await until(() => a.sync.status === "online");
    for (let i = 0; i < 50; i++) a.doc.create(`s${i}`, shape({ z: i }));
    await until(() => a.sync.pendingCount === 0);
    const b = client("bob2");
    await until(() => b.doc.shapes().length === 50);
    expect(b.doc.snapshot()).toBe(a.doc.snapshot());
  });

  it("edits made offline are merged on reconnect, with concurrent online edits", async () => {
    const a = client("alice3");
    const b = client("bob3");
    await until(() => a.sync.status === "online" && b.sync.status === "online");
    a.doc.create("s", shape());
    await until(() => b.doc.get("s") !== undefined);

    a.sync.disconnect();
    await until(() => a.sync.status === "offline");
    a.doc.update("s", { x: 77 }); // offline edit
    a.doc.create("offline-shape", shape());
    b.doc.update("s", { color: "red" }); // concurrent online edit, different field
    await new Promise((r) => setTimeout(r, 100));
    expect(a.sync.pendingCount).toBe(2);

    a.sync.reconnect();
    await until(() => a.sync.pendingCount === 0 && b.doc.get("offline-shape") !== undefined && a.doc.get("s")?.color === "red");
    await until(() => b.doc.get("s")?.x === 77);
    expect(a.doc.snapshot()).toBe(b.doc.snapshot());
  });

  it("the board survives a server restart", async () => {
    const a = client("alice4");
    await until(() => a.sync.status === "online");
    a.doc.create("keep", shape({ x: 5 }));
    await until(() => a.sync.pendingCount === 0);
    for (const s of syncs.splice(0)) s.disconnect();
    await server.close();
    await startServer();
    const b = client("bob4");
    await until(() => b.doc.get("keep")?.x === 5);
  });

  it("compacts the log without changing the board", async () => {
    await server.close();
    await startServer(100);
    const a = client("alice5");
    await until(() => a.sync.status === "online");
    a.doc.create("s", shape());
    for (let i = 0; i < 300; i++) a.doc.update("s", { x: i });
    await until(() => a.sync.pendingCount === 0);
    await until(() => server.stats.compactions > 0);
    const b = client("bob5");
    await until(() => b.doc.get("s")?.x === 299);
    expect(b.doc.snapshot()).toBe(a.doc.snapshot());
  });

  it("rejects ops claiming another author", async () => {
    const ws = new WebSocket(url);
    await new Promise((r) => ws.on("open", r));
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    ws.send(JSON.stringify({ type: "hello", room: "test", actor: "mallory", vector: {} }));
    ws.send(JSON.stringify({ type: "ops", ops: [{ t: "del", id: "x", clock: { c: 1, a: "alice" } }] }));
    expect(await closed).toBe(1008);
  });
});

describe("validOp", () => {
  it("accepts well-formed ops and rejects junk", () => {
    expect(validOp({ t: "set", id: "a", fields: { x: 1, kind: "rect" }, clock: { c: 1, a: "u" } })).toBe(true);
    expect(validOp({ t: "set", id: "a", fields: { x: Infinity }, clock: { c: 1, a: "u" } })).toBe(false);
    expect(validOp({ t: "set", id: "a", fields: { evil: 1 }, clock: { c: 1, a: "u" } })).toBe(false);
    expect(validOp({ t: "set", id: "a", fields: { kind: "virus" }, clock: { c: 1, a: "u" } })).toBe(false);
    expect(validOp({ t: "del", id: "a", clock: { c: 0, a: "u" } })).toBe(false);
  });
});
