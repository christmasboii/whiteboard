import type { Op, VersionVector } from "./crdt.ts";

// Wire protocol, JSON over one WebSocket per client.
//
// Sync on (re)connect: the client sends the version vector of what it has;
// the server replies with only the ops the client is missing, plus how far
// it has this client's own ops, so the client re-sends any edits it made
// offline that the server never received. After that both sides stream ops.

export interface Presence {
  x: number;
  y: number;
  name: string;
  color: string;
}

export type ClientMsg =
  | { type: "hello"; room: string; actor: string; vector: VersionVector }
  | { type: "ops"; ops: Op[] }
  | { type: "presence"; p: Presence };

export type ServerMsg =
  | { type: "welcome"; ops: Op[]; yourAck: number; peers: Record<string, Presence> }
  | { type: "ops"; ops: Op[] }
  | { type: "ack"; upTo: number } // server has every op from you with counter <= upTo
  | { type: "presence"; actor: string; p: Presence }
  | { type: "leave"; actor: string }
  | { type: "error"; message: string };

export const LIMITS = {
  maxMessageBytes: 256 * 1024,
  maxOpsPerMessage: 500,
  maxPointsPerStroke: 4000,
  opsPerSecond: 400, // per connection, token bucket
  roomName: /^[a-zA-Z0-9_-]{1,64}$/,
};
