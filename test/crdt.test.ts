import { describe, expect, it } from "vitest";
import { Doc, missingOps, type Op, type Shape } from "../src/shared/crdt.ts";
import { compact } from "../src/shared/compact.ts";

const shape = (over: Partial<Shape> = {}): Shape => ({ kind: "rect", x: 0, y: 0, w: 10, h: 10, color: "#000", width: 2, z: 1, ...over });

// Small seeded PRNG so a failing case can be reproduced.
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function shuffle<T>(a: T[], r: () => number): T[] {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
}

describe("Doc", () => {
  it("creates, updates and deletes", () => {
    const d = new Doc("a");
    d.create("s1", shape());
    d.update("s1", { x: 5 });
    expect(d.get("s1")?.x).toBe(5);
    d.remove("s1");
    expect(d.get("s1")).toBeUndefined();
  });

  it("concurrent updates to the same field: the larger clock wins on every replica", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    const create = a.create("s", shape());
    b.applyRemote([create]);
    const ua = a.update("s", { color: "red" }); // both at counter 2: tie broken by actor id
    const ub = b.update("s", { color: "blue" });
    a.applyRemote([ub]);
    b.applyRemote([ua]);
    expect(a.get("s")!.color).toBe("blue");
    expect(b.get("s")!.color).toBe("blue");
  });

  it("concurrent updates to different fields both survive", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    const c = a.create("s", shape());
    b.applyRemote([c]);
    const ua = a.update("s", { x: 100 });
    const ub = b.update("s", { color: "green" });
    a.applyRemote([ub]);
    b.applyRemote([ua]);
    expect(a.get("s")).toEqual(b.get("s"));
    expect(a.get("s")).toMatchObject({ x: 100, color: "green" });
  });

  it("delete wins over a concurrent update", () => {
    const a = new Doc("a");
    const b = new Doc("b");
    const c = a.create("s", shape());
    b.applyRemote([c]);
    const del = a.remove("s");
    const upd = b.update("s", { x: 9 });
    a.applyRemote([upd]);
    b.applyRemote([del]);
    expect(a.get("s")).toBeUndefined();
    expect(b.get("s")).toBeUndefined();
  });

  it("an update arriving before its create is held until the create arrives", () => {
    const a = new Doc("a");
    const c = a.create("s", shape());
    const u = a.update("s", { y: 7 });
    const b = new Doc("b");
    b.applyRemote([u]);
    expect(b.get("s")).toBeUndefined();
    b.applyRemote([c]);
    expect(b.get("s")!.y).toBe(7);
  });

  it("is idempotent", () => {
    const a = new Doc("a");
    const ops = [a.create("s", shape()), a.update("s", { x: 3 })];
    const b = new Doc("b");
    expect(b.applyRemote([...ops, ...ops, ...ops])).toHaveLength(2);
    expect(b.snapshot()).toBe(a.snapshot());
  });

  it("Lamport clocks move past everything seen", () => {
    const a = new Doc("a");
    for (let i = 0; i < 10; i++) a.create(`s${i}`, shape());
    const b = new Doc("b");
    b.applyRemote(missingOps([], {}));
    const ops: Op[] = [];
    a.onChange((o) => ops.push(...o));
    b.applyRemote(a.shapes().map(([id, s]) => ({ t: "set", id, fields: s, clock: { c: 10, a: "a" } })));
    // b's next edit must beat a's latest so "last writer" means what users expect.
    expect(b.update("s0", { x: 1 }).clock.c).toBe(11);
  });
});

// The core property: replicas that receive the same ops, in any order,
// with duplicates, end up identical.
describe("convergence fuzz", () => {
  for (let seed = 1; seed <= 200; seed++) {
    it(`seed ${seed}`, () => {
      const r = rng(seed);
      const actors = ["alice", "bob", "carol"];
      const docs = actors.map((a) => new Doc(a));
      const all: Op[] = [];
      for (let step = 0; step < 60; step++) {
        const i = Math.floor(r() * docs.length);
        const d = docs[i];
        const ids = d.shapes().map(([id]) => id);
        const roll = r();
        if (roll < 0.3 || ids.length === 0) {
          all.push(d.create(`${actors[i]}-${step}`, shape({ x: Math.floor(r() * 100), z: step })));
        } else if (roll < 0.85) {
          const id = ids[Math.floor(r() * ids.length)];
          const fields = r() < 0.5 ? { x: Math.floor(r() * 100) } : { color: ["red", "green", "blue"][Math.floor(r() * 3)], y: step };
          all.push(d.update(id, fields));
        } else {
          all.push(d.remove(ids[Math.floor(r() * ids.length)]));
        }
        // Partial, out-of-order gossip so replicas edit on different states.
        if (r() < 0.3) {
          const j = Math.floor(r() * docs.length);
          docs[j].applyRemote(shuffle(all, r).slice(0, Math.floor(r() * all.length)));
        }
      }
      // Final delivery: everything, shuffled, with duplicates.
      for (const d of docs) d.applyRemote(shuffle([...all, ...all.slice(0, 20)], r));
      const snaps = docs.map((d) => d.snapshot());
      expect(snaps[1]).toBe(snaps[0]);
      expect(snaps[2]).toBe(snaps[0]);

      // Compaction must not change the result.
      const fresh = new Doc("z");
      fresh.applyRemote(shuffle(compact(all), r));
      expect(fresh.snapshot()).toBe(snaps[0]);
    });
  }
});

describe("compaction", () => {
  it("drops superseded drag updates", () => {
    const a = new Doc("a");
    const log: Op[] = [a.create("s", shape())];
    for (let i = 0; i < 500; i++) log.push(a.update("s", { x: i, y: i }));
    const c = compact(log);
    expect(c.length).toBe(2); // the create (still owns kind, w, h, ...) and the last move
    const b = new Doc("b");
    b.applyRemote(c);
    expect(b.snapshot()).toBe(a.snapshot());
  });

  it("keeps only the delete for a deleted shape", () => {
    const a = new Doc("a");
    const log: Op[] = [a.create("s", shape()), a.update("s", { x: 1 }), a.remove("s")];
    expect(compact(log)).toEqual([log[2]]);
  });
});

describe("missingOps", () => {
  it("returns only ops newer than the peer's version vector", () => {
    const a = new Doc("a");
    const log = [a.create("1", shape()), a.create("2", shape()), a.create("3", shape())];
    expect(missingOps(log, { a: 2 })).toEqual([log[2]]);
    expect(missingOps(log, {})).toHaveLength(3);
  });
});
