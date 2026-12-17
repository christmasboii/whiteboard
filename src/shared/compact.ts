import { compareClock, type Clock, type Op } from "./crdt.ts";

// Log compaction. The server keeps every op so that a client returning
// from offline can be sent what it missed. But most ops stop mattering:
// dragging a shape produces hundreds of position updates, and only the
// last one is visible. An op can be dropped when it no longer wins any
// register, and every op on a deleted shape can be dropped except the
// winning delete. Replaying the compacted log gives exactly the same
// document as replaying the full one (checked in test/crdt.test.ts).
export function compact(log: Op[]): Op[] {
  const owner = new Map<string, { clock: Clock; idx: number }>(); // "shapeId/field" -> winning op
  const del = new Map<string, { clock: Clock; idx: number }>();
  log.forEach((op, idx) => {
    if (op.t === "del") {
      const cur = del.get(op.id);
      if (!cur || compareClock(op.clock, cur.clock) > 0) del.set(op.id, { clock: op.clock, idx });
      return;
    }
    for (const f of Object.keys(op.fields)) {
      const k = `${op.id}/${f}`;
      const cur = owner.get(k);
      if (!cur || compareClock(op.clock, cur.clock) > 0) owner.set(k, { clock: op.clock, idx });
    }
  });

  const keep = new Set<number>();
  for (const { idx } of del.values()) keep.add(idx);
  // For each kept op, keep only the fields it still owns.
  const fieldsFor = new Map<number, string[]>();
  for (const [k, { idx }] of owner) {
    const id = k.slice(0, k.lastIndexOf("/"));
    if (del.has(id)) continue; // tombstoned: the delete alone is enough
    keep.add(idx);
    const f = k.slice(k.lastIndexOf("/") + 1);
    (fieldsFor.get(idx) ?? fieldsFor.set(idx, []).get(idx)!).push(f);
  }

  const out: Op[] = [];
  log.forEach((op, idx) => {
    if (!keep.has(idx)) return;
    if (op.t === "del") {
      out.push(op);
      return;
    }
    const fields: Record<string, unknown> = {};
    for (const f of fieldsFor.get(idx) ?? []) fields[f] = (op.fields as Record<string, unknown>)[f];
    out.push({ ...op, fields });
  });
  return out;
}
