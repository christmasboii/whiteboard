// Load test: N clients join one room; each sends a small edit every
// `intervalMs`, and every other client must receive it. Measures fan-out
// latency (send -> delivery at each receiver).
//
//   node scripts/loadtest.ts [clients=50] [seconds=10] [intervalMs=50] [processes=4]
//
// The server runs in its own process and the clients are spread over
// several processes, so the load generator doesn't compete with the server
// for one event loop (an earlier single-process version measured itself).
import WebSocket from "ws";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const now = () => performance.timeOrigin + performance.now(); // comparable across processes

if (process.argv[2] === "--worker") {
  await worker();
} else {
  await main();
}

async function worker() {
  const [, , , url, first, count, seconds, intervalMs] = process.argv;
  const n = Number(count);
  const lat: number[] = [];
  let sent = 0;
  const sockets: WebSocket[] = [];
  await Promise.all(
    Array.from({ length: n }, (_, k) => {
      const actor = `client${Number(first) + k}`;
      return new Promise<void>((resolve) => {
        const ws = new WebSocket(url);
        sockets.push(ws);
        ws.on("open", () => ws.send(JSON.stringify({ type: "hello", room: "load", actor, vector: {} })));
        ws.on("message", (data) => {
          const m = JSON.parse(data.toString());
          if (m.type === "welcome") resolve();
          else if (m.type === "ops") {
            const t = now();
            for (const op of m.ops) if (op.clock.a !== actor) lat.push(t - op.fields.x); // skip our own echoed ops
          }
        });
      });
    }),
  );
  process.send!({ ready: true });
  await new Promise<void>((r) => process.once("message", () => r())); // start signal
  const counters = new Array(n).fill(0);
  const timer = setInterval(() => {
    sockets.forEach((ws, k) => {
      const c = ++counters[k];
      const actor = `client${Number(first) + k}`;
      ws.send(JSON.stringify({ type: "ops", ops: [{ t: "set", id: actor, clock: { c, a: actor }, fields: { x: now() } }] }));
      sent++;
    });
  }, Number(intervalMs));
  await new Promise((r) => setTimeout(r, Number(seconds) * 1000));
  clearInterval(timer);
  await new Promise((r) => setTimeout(r, 1500)); // drain
  for (const ws of sockets) ws.terminate();
  // Disconnect only after the (large) result has been flushed to the parent.
  process.send!({ sent, lat }, undefined, {}, () => process.disconnect!());
}

async function main() {
  const [clients = 50, seconds = 10, intervalMs = 50, procs = 4] = process.argv.slice(2).map(Number);
  const here = fileURLToPath(import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), "wb-load-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(process.execPath, [join(dirname(here), "..", "src", "server", "main.ts")], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dir },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((r) => server.stdout!.once("data", () => r()));
  const url = `ws://127.0.0.1:${port}`;

  const per = Math.ceil(clients / procs);
  const workers: ChildProcess[] = [];
  const results: Array<{ sent: number; lat: number[] }> = [];
  for (let p = 0, first = 0; first < clients; p++, first += per) {
    const n = Math.min(per, clients - first);
    workers.push(spawn(process.execPath, [here, "--worker", url, String(first), String(n), String(seconds), String(intervalMs)], { stdio: ["ignore", "inherit", "inherit", "ipc"] }));
  }
  await Promise.all(workers.map((w) => new Promise<void>((r) => w.once("message", () => r()))));
  console.log(`${clients} clients in ${workers.length} processes; each sends one edit every ${intervalMs} ms for ${seconds} s`);
  const done = Promise.all(workers.map((w) => new Promise<void>((r) => w.once("message", (m: any) => (results.push(m), r())))));
  for (const w of workers) w.send("go");
  await done;
  server.kill("SIGTERM");

  const sent = results.reduce((a, r) => a + r.sent, 0);
  const lat = results.flatMap((r) => r.lat).sort((a, b) => a - b);
  const expected = sent * (clients - 1);
  const pct = (p: number) => lat[Math.min(lat.length - 1, Math.floor((lat.length * p) / 100))].toFixed(1);
  console.log(`edits sent:          ${sent} (${Math.round(sent / seconds)}/s)`);
  console.log(`messages delivered:  ${lat.length} of ${expected} (${Math.round(lat.length / seconds)}/s)`);
  console.log(`fan-out latency:     p50 ${pct(50)} ms, p95 ${pct(95)} ms, p99 ${pct(99)} ms, max ${pct(100)} ms`);
  rmSync(dir, { recursive: true, force: true });
  process.exit(lat.length === expected ? 0 : 1);
}
