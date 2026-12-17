// A small operation-based CRDT for a whiteboard.
//
// The document is a map from shape id to a shape. Each shape field (x, y,
// colour, points, ...) is a last-writer-wins (LWW) register stamped with a
// Lamport clock; deleting a shape sets a tombstone that wins over every
// update. Every operation is
//   - commutative: applying ops in any order gives the same document,
//   - idempotent: applying an op twice changes nothing,
// so replicas that have seen the same set of ops are identical, no matter
// how the network reordered or duplicated them. That property is what the
// fuzz test in test/crdt.test.ts checks.

export type ShapeKind = "stroke" | "rect" | "ellipse" | "text";

export interface Shape {
  kind: ShapeKind;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  width: number; // stroke width
  points?: number[]; // stroke points, flat [x0, y0, x1, y1, ...], relative to (x, y)
  text?: string;
  z: number; // draw order
}

/** Lamport timestamp. Ties between actors are broken by actor id, so the order is total. */
export interface Clock {
  c: number; // counter
  a: string; // actor (client) id
}

export function compareClock(x: Clock, y: Clock): number {
  if (x.c !== y.c) return x.c - y.c;
  return x.a < y.a ? -1 : x.a > y.a ? 1 : 0;
}

export type Op =
  | { t: "set"; id: string; fields: Partial<Shape>; clock: Clock } // create or update fields
  | { t: "del"; id: string; clock: Clock };

export function opId(op: Op): string {
  return `${op.clock.a}:${op.clock.c}`;
}

interface Register {
  value: unknown;
  clock: Clock;
}

interface Entry {
  fields: Map<string, Register>;
  deleted?: Clock;
}

/** Highest counter seen from each actor. Used to ask a peer for only the ops we lack. */
export type VersionVector = Record<string, number>;

export class Doc {
  readonly actor: string;
  private counter = 0;
  private entries = new Map<string, Entry>();
  private seen = new Set<string>();
  readonly vector: VersionVector = {};
  private listeners = new Set<(ops: Op[], local: boolean) => void>();

  constructor(actor: string) {
    this.actor = actor;
  }

  /** Next Lamport clock: larger than anything this replica has seen. */
  private tick(): Clock {
    this.counter += 1;
    return { c: this.counter, a: this.actor };
  }

  // ------------------------------------------------------------ local edits

  create(id: string, shape: Shape): Op {
    return this.local({ t: "set", id, fields: { ...shape }, clock: this.tick() });
  }

  update(id: string, fields: Partial<Shape>): Op {
    return this.local({ t: "set", id, fields, clock: this.tick() });
  }

  remove(id: string): Op {
    return this.local({ t: "del", id, clock: this.tick() });
  }

  private local(op: Op): Op {
    this.apply(op);
    for (const l of this.listeners) l([op], true);
    return op;
  }

  // ------------------------------------------------------------ merge

  /** Apply ops from anywhere (network, storage). Returns the ones that were new. */
  applyRemote(ops: Op[]): Op[] {
    const fresh = ops.filter((op) => this.apply(op));
    if (fresh.length) for (const l of this.listeners) l(fresh, false);
    return fresh;
  }

  private apply(op: Op): boolean {
    const key = opId(op);
    if (this.seen.has(key)) return false; // idempotence
    this.seen.add(key);
    this.vector[op.clock.a] = Math.max(this.vector[op.clock.a] ?? 0, op.clock.c);
    // Lamport rule: our next clock must exceed every clock we've seen.
    this.counter = Math.max(this.counter, op.clock.c);

    let e = this.entries.get(op.id);
    if (!e) {
      e = { fields: new Map() };
      this.entries.set(op.id, e);
    }
    if (op.t === "del") {
      if (!e.deleted || compareClock(op.clock, e.deleted) > 0) e.deleted = op.clock;
      return true;
    }
    for (const [k, v] of Object.entries(op.fields)) {
      const cur = e.fields.get(k);
      // LWW: keep the write with the larger clock, whatever order they arrive in.
      if (!cur || compareClock(op.clock, cur.clock) > 0) e.fields.set(k, { value: v, clock: op.clock });
    }
    return true;
  }

  // ------------------------------------------------------------ reads

  get(id: string): Shape | undefined {
    const e = this.entries.get(id);
    if (!e || e.deleted || !e.fields.has("kind")) return undefined; // deleted, or an update that arrived before its create
    // Sorted keys: field order must not depend on the order ops arrived in.
    const s: Record<string, unknown> = {};
    for (const k of [...e.fields.keys()].sort()) s[k] = e.fields.get(k)!.value;
    return s as unknown as Shape;
  }

  /** Visible shapes in draw order (z, then id for a stable tie-break). */
  shapes(): Array<[string, Shape]> {
    const out: Array<[string, Shape]> = [];
    for (const id of this.entries.keys()) {
      const s = this.get(id);
      if (s) out.push([id, s]);
    }
    return out.sort((a, b) => a[1].z - b[1].z || (a[0] < b[0] ? -1 : 1));
  }

  maxZ(): number {
    let z = 0;
    for (const [, s] of this.shapes()) z = Math.max(z, s.z);
    return z;
  }

  /** Canonical JSON of the visible document, for comparing replicas in tests. */
  snapshot(): string {
    return JSON.stringify(this.shapes());
  }

  onChange(fn: (ops: Op[], local: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

/** Ops in `log` that a peer with version vector `have` has not seen. */
export function missingOps(log: Op[], have: VersionVector): Op[] {
  return log.filter((op) => op.clock.c > (have[op.clock.a] ?? 0));
}
