# whiteboard

A real-time collaborative whiteboard in TypeScript. Several people draw on
the same board at once, see each other's cursors, keep drawing while
offline, and everything merges without conflicts when they reconnect.

The merging is done by a **CRDT I wrote from scratch** (no Yjs or
Automerge), and the sync server is plain Node.js with the `ws` library.

**Live demo:** https://christmasboii.github.io/whiteboard/ (serverless
mode: open it in two tabs and draw in both; "Go offline" in one tab, draw in
both, go online again and watch them merge). For multi-device sync, run the
server (below).

![two users on one board](docs/screenshot.jpg)

## Results

**Correctness.** 217 tests, including a convergence fuzz test: 200 seeds,
3 replicas making 60 random creates, updates and deletes each, with partial
out-of-order gossip in between and a final delivery that is shuffled and
duplicated. Every seed must end with byte-identical documents, and replaying
the **compacted** log must give the same document again. Server tests cover
room isolation, late joiners, offline edits merged with concurrent online
edits, a server restart, log compaction, and rejecting ops forged under
another user's id.

**Load.** `node scripts/loadtest.ts`: server in its own process, clients
spread over 4 processes, every edit must reach every other client.

| clients in one room | edits/s sent | messages delivered/s | p50 | p99 |
|---|---|---|---|---|
| 50  | 805 | 39,445  | 11.1 ms | 13.8 ms |
| 100 | 920 | 91,080  | 13.0 ms | 22.9 ms |
| 200 | 980 | 195,020 | 21.1 ms | 48.5 ms |

Zero messages lost in every run (AMD Ryzen 7 7435HS, Windows, Node 26).

The first version sent every op to every client as its own WebSocket frame.
At 50 clients it delivered only 22,000 messages/s and p99 latency hit
**8.5 seconds** as the server fell behind. Batching ops per room into one
frame every 10 ms (and serializing each batch once for all recipients)
gave the numbers above: 9x the throughput at 200 clients with p99 under 50 ms.

## Features

- Pen (with Ramer-Douglas-Peucker stroke simplification), rectangles,
  ellipses, text, select and move, delete, colours, stroke width
- Pan (space+drag or middle mouse) and zoom around the cursor
- Live cursors and avatars of everyone in the room
- Per-user undo/redo that never undoes other people's work
- Offline editing: edits apply instantly, queue locally (survives a reload),
  and sync on reconnect; the pending count shows in the corner
- Reconnect with exponential backoff and jitter
- Server: rooms, persistence to an append-only file per room with log
  compaction, input validation, per-connection rate limiting (token bucket),
  slow-consumer protection, health endpoint
- Serverless mode for the static demo (tabs sync over `BroadcastChannel`)

## Run it

```bash
npm install
npm run build        # bundle the client with esbuild
npm start            # http://localhost:8080/#myroom
npm test             # 217 tests
npm run typecheck
node scripts/loadtest.ts 100 10 100   # clients, seconds, ms between edits
docker build -t whiteboard . && docker run -p 8080:8080 -v wb:/data whiteboard
```

Node 22.18+ runs the TypeScript server directly (type stripping), so there
is no server build step.

## Layout

```
src/shared/crdt.ts      the CRDT: Lamport clocks, LWW registers, tombstones, version vectors
src/shared/compact.ts   log compaction that provably keeps the same document
src/shared/sync.ts      client sync engine: offline queue, acks, reconnect
src/shared/protocol.ts  wire messages and limits
src/shared/local.ts     serverless sync between tabs
src/server/server.ts    rooms, persistence, validation, rate limits, batching
src/client/app.ts       canvas UI, tools, undo/redo, presence
src/client/geometry.ts  stroke simplification and hit testing
test/                   CRDT fuzz tests and server integration tests
scripts/loadtest.ts     multi-process load generator
```

## Study guide

### The problem

Two people move the same rectangle at the same time, one of them on a
train with no signal. When the edits meet, every screen must end up showing
the same thing, without asking anyone to resolve a conflict.

Two families of solutions exist:

- **Operational transformation (OT)**, used by Google Docs: a central server
  rewrites ("transforms") concurrent operations against each other. Correct
  transforms are famously hard, and it needs the server to order everything.
- **CRDTs** (conflict-free replicated data types): design the data so that
  merging is always well defined. Any replica can apply any operation in any
  order, and replicas that have seen the same operations are equal. No
  central authority is needed for correctness. That's what this project uses.

### The CRDT here

The board is a map from shape id to shape. Each **field** of a shape
(`x`, `y`, `color`, `points`, ...) is a **last-writer-wins register**:
it stores a value plus the timestamp of the write that set it, and a write
only replaces the value if its timestamp is larger.

**Timestamps are Lamport clocks**, not wall clocks (wall clocks on two
laptops disagree, so "last" would be wrong). Each replica keeps a counter;
every local edit increments it; every op received bumps it to at least the
op's counter. So an edit made after seeing another edit always has a larger
timestamp. Ties between replicas at the same counter are broken by actor
id, which makes the order total: every replica picks the same winner.

Why this converges: for each register, the winner is "the write with the
largest timestamp", and the maximum of a set doesn't depend on the order
you look at its elements. Applying an op twice changes nothing
(**idempotent**), applying two ops in either order gives the same result
(**commutative**). Ops are also deduplicated by id.

**Per-field registers** mean concurrent edits to different fields both
survive: if I move a shape while you recolour it, it ends up moved and
recoloured. A whole-shape register would lose one of the edits.

**Deletes are tombstones** that win over every update, so a delete
concurrent with a move doesn't leave a half-deleted shape. Undo of a delete
creates a copy with a new id (the tombstone stays).

**Updates that arrive before their create** are stored and stay invisible
until the create arrives (a shape has no `kind` yet), so delivery order
doesn't matter.

### Sync protocol

Each replica keeps a **version vector**: for each actor, the highest counter
it has seen from that actor. On (re)connect the client sends its vector, and
the server replies with exactly the ops the client lacks, plus the highest
counter it has from this client. The client then re-sends any of its own
ops the server never got (edits made offline). This relies on each client's
ops reaching the server in order, which one WebSocket per client gives.

**Acknowledgements**: the client keeps its edits in a pending queue
(persisted to `localStorage`, so a reload while offline loses nothing)
until the server acks them. Duplicates are harmless, so "send again if
unsure" is always safe. That is the main practical win of idempotent ops.

### Server design

- **Validation**: every op is checked (known fields only, finite numbers,
  size limits), and a client may only send ops under its own actor id, so
  one user can't forge another's edits.
- **Rate limiting**: a token bucket per connection (400 ops/s, refilled
  continuously).
- **Batching**: ops are collected per room for 10 ms and sent as one frame,
  serialized once. The sender gets its own ops back and ignores them; that
  costs a little bandwidth but saves serializing per recipient.
- **Slow consumers**: if a client's send buffer passes 8 MB, the server drops
  it rather than buffering without limit; it resyncs when it reconnects.
- **Persistence**: ops are appended to a file per room (`.jsonl`). A torn last
  line after a crash is ignored.
- **Compaction**: dragging a shape creates hundreds of updates, and only the
  last one matters. An op can be dropped once it no longer wins any register,
  and all ops of a deleted shape except its delete can be dropped. The
  compacted log is written to a temp file and renamed over the old one. The
  fuzz test checks that replaying the compacted log gives the same document.

### Client details

- **Rendering**: canvas, redrawn only when something changed (a dirty flag
  checked once per animation frame).
- **Strokes**: points are sent while drawing so others see the line grow,
  then simplified with Ramer-Douglas-Peucker (drop points closer than ~1 px
  to the simplified line), so a stroke is stored and sent with far fewer points.
- **Undo is local**: each user's stack holds inverse operations of their own
  edits, and undo applies them as new ops. Undoing never reverts someone
  else's change, and it syncs like any other edit.

### Limits and what I'd do next

- **Scaling past one server**: rooms are independent, so shard rooms across
  servers by hashing the room name, with a shared pub/sub (e.g. Redis) only
  if one room must span servers.
- **Text editing inside a shape** would need a sequence CRDT (like RGA or
  Yjs's YATA), since LWW on a whole string loses concurrent typing.
- **Z-order** uses numbers; concurrent "bring to front" can tie. Fractional
  indexing would fix that.
- **Auth**: rooms are open to anyone with the link; a real product needs
  accounts and per-room permissions.
- **Garbage**: tombstones are kept forever. They could be dropped once every
  client has seen them, which needs tracking each client's vector.

### Questions an interviewer may ask

- *CRDT vs OT?* CRDTs need no central transform logic and work peer to peer
  and offline; the price is metadata (timestamps, tombstones).
- *Why not wall-clock timestamps?* Clock skew: a laptop 5 minutes fast would
  win every conflict. Lamport clocks respect causality.
- *What if two people edit the same field at the same time?* One wins,
  deterministically, on every screen. For a whiteboard that's acceptable;
  for text it isn't, which is why text needs a sequence CRDT.
- *How do you know it converges?* The fuzz test: random edits, random
  delivery orders, duplicates, then compare every replica byte for byte.
- *Where is the bottleneck?* Fan-out: one edit in a room of N people becomes
  N messages. Batching per tick makes the cost depend on the tick rate, not
  the edit rate.
