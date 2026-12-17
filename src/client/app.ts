import { Doc, type Shape, type ShapeKind } from "../shared/crdt.ts";
import { Sync } from "../shared/sync.ts";
import { LocalSync } from "../shared/local.ts";
import type { Presence } from "../shared/protocol.ts";
import { simplify, hitTest, bounds } from "./geometry.ts";

// ---------------------------------------------------------------- setup

const params = new URLSearchParams(location.search);
const room = (location.hash.slice(1) || "lobby").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "lobby";
const actorKey = "wb-actor";
const actor = sessionStorage.getItem(actorKey) ?? `u${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
sessionStorage.setItem(actorKey, actor); // one actor per tab, stable across reloads
const doc = new Doc(actor);

const names = ["Otter", "Falcon", "Lynx", "Heron", "Koala", "Puma", "Orca", "Ibis"];
const me = { name: names[Math.floor(Math.random() * names.length)], color: `hsl(${Math.floor(Math.random() * 360)} 70% 45%)` };

const canvas = document.getElementById("board") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const statusEl = document.getElementById("status")!;
const offlineBtn = document.getElementById("offline") as HTMLButtonElement;
const peersEl = document.getElementById("peers")!;

const peers = new Map<string, Presence>();
const useServer = params.get("mode") !== "local" && location.protocol !== "file:" && !location.hostname.endsWith("github.io");
let sync: Sync | undefined;
let local: LocalSync | undefined;
let offline = false;

function setStatus(s: string) {
  statusEl.textContent = s;
  statusEl.className = `status ${s}`;
}

if (useServer) {
  const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
  sync = new Sync({
    url,
    room,
    doc,
    WebSocket,
    storage: localStorage,
    onStatus: (s) => setStatus(offline ? "offline" : s),
    onPresence: (a, p) => {
      if (p) peers.set(a, p);
      else peers.delete(a);
      renderPeers();
      dirty = true;
    },
  });
} else {
  local = new LocalSync(room, doc);
  setStatus("local");
  document.getElementById("hint")!.textContent = "Demo mode: open this page in a second tab to collaborate. Run the server for multi-device sync.";
}

offlineBtn.onclick = () => {
  offline = !offline;
  offlineBtn.textContent = offline ? "Go online" : "Go offline";
  if (sync) offline ? sync.disconnect() : sync.reconnect();
  if (local) local.setOffline(offline);
  setStatus(offline ? "offline" : useServer ? sync!.status : "local");
};

function renderPeers() {
  peersEl.innerHTML = "";
  for (const p of [{ ...me, x: 0, y: 0 }, ...peers.values()]) {
    const d = document.createElement("span");
    d.className = "peer";
    d.style.background = p.color;
    d.textContent = p.name[0];
    d.title = p.name;
    peersEl.appendChild(d);
  }
}
renderPeers();

// ---------------------------------------------------------------- view state

let tool: ShapeKind | "select" = "stroke";
let color = "#1f2937";
let width = 3;
let view = { x: 0, y: 0, scale: 1 };
let selected: string | null = null;
let dirty = true;

doc.onChange(() => (dirty = true));

function resize() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = canvas.clientWidth * dpr;
  canvas.height = canvas.clientHeight * dpr;
  dirty = true;
}
window.addEventListener("resize", resize);
resize();

const toWorld = (e: PointerEvent | WheelEvent) => {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) / view.scale + view.x, y: (e.clientY - r.top) / view.scale + view.y };
};

// ---------------------------------------------------------------- undo / redo
//
// Undo is per user (you undo your own edits, not someone else's), and is
// itself just more CRDT ops: an inverse update, or re-creating a deleted shape.

type Action = { undo: () => Action };
const undoStack: Action[] = [];
const redoStack: Action[] = [];

function did(a: Action) {
  undoStack.push(a);
  redoStack.length = 0;
}

function createAction(id: string): Action {
  return {
    undo: () => {
      const shape = doc.get(id);
      doc.remove(id);
      return deleteAction(shape!);
    },
  };
}

function deleteAction(shape: Shape): Action {
  // A delete is final in the CRDT (tombstones win), so undoing it creates a copy with a new id.
  return {
    undo: () => {
      const id = newId();
      doc.create(id, shape);
      return createAction(id);
    },
  };
}

function updateAction(id: string, before: Partial<Shape>): Action {
  return {
    undo: () => {
      const cur = doc.get(id);
      if (!cur) return updateAction(id, before); // someone deleted it meanwhile: nothing to undo
      const now: Partial<Shape> = {};
      for (const k of Object.keys(before) as (keyof Shape)[]) (now as any)[k] = cur[k];
      doc.update(id, before);
      return updateAction(id, now);
    },
  };
}

function undo() {
  const a = undoStack.pop();
  if (a) redoStack.push(a.undo());
}
function redo() {
  const a = redoStack.pop();
  if (a) undoStack.push(a.undo());
}

const newId = () => `${actor}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

// ---------------------------------------------------------------- input

let drag:
  | { kind: "draw"; id: string; pts: number[]; x0: number; y0: number }
  | { kind: "box"; id: string; x0: number; y0: number }
  | { kind: "move"; id: string; dx: number; dy: number; before: Partial<Shape> }
  | { kind: "pan"; sx: number; sy: number; vx: number; vy: number }
  | null = null;
let spaceDown = false;
let lastPresence = 0;

canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  const p = toWorld(e);
  if (e.button === 1 || spaceDown) {
    drag = { kind: "pan", sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
    return;
  }
  if (tool === "select") {
    const hit = [...doc.shapes()].reverse().find(([, s]) => hitTest(s, p.x, p.y, 6 / view.scale));
    selected = hit ? hit[0] : null;
    if (hit) drag = { kind: "move", id: hit[0], dx: p.x - hit[1].x, dy: p.y - hit[1].y, before: { x: hit[1].x, y: hit[1].y } };
    dirty = true;
    return;
  }
  if (tool === "text") {
    const text = prompt("Text:");
    if (text) {
      const id = newId();
      doc.create(id, { kind: "text", x: p.x, y: p.y, w: 0, h: 0, color, width, text: text.slice(0, 2000), z: doc.maxZ() + 1 });
      did(createAction(id));
    }
    return;
  }
  const id = newId();
  const base = { x: p.x, y: p.y, w: 0, h: 0, color, width, z: doc.maxZ() + 1 };
  if (tool === "stroke") {
    doc.create(id, { ...base, kind: "stroke", points: [0, 0] });
    drag = { kind: "draw", id, pts: [0, 0], x0: p.x, y0: p.y };
  } else {
    doc.create(id, { ...base, kind: tool });
    drag = { kind: "box", id, x0: p.x, y0: p.y };
  }
});

canvas.addEventListener("pointermove", (e) => {
  const p = toWorld(e);
  if (sync && performance.now() - lastPresence > 40) {
    lastPresence = performance.now();
    sync.presence({ x: p.x, y: p.y, name: me.name, color: me.color });
  }
  if (!drag) return;
  if (drag.kind === "pan") {
    view.x = drag.vx - (e.clientX - drag.sx) / view.scale;
    view.y = drag.vy - (e.clientY - drag.sy) / view.scale;
    dirty = true;
  } else if (drag.kind === "draw") {
    drag.pts.push(p.x - drag.x0, p.y - drag.y0);
    // Send the stroke while drawing so others see it live; simplified at the end.
    if (drag.pts.length % 8 === 0) doc.update(drag.id, { points: drag.pts.slice() });
    else dirty = true;
  } else if (drag.kind === "box") {
    doc.update(drag.id, {
      x: Math.min(drag.x0, p.x),
      y: Math.min(drag.y0, p.y),
      w: Math.abs(p.x - drag.x0),
      h: Math.abs(p.y - drag.y0),
    });
  } else if (drag.kind === "move") {
    doc.update(drag.id, { x: p.x - drag.dx, y: p.y - drag.dy });
  }
});

canvas.addEventListener("pointerup", () => {
  if (!drag) return;
  if (drag.kind === "draw") {
    // Ramer-Douglas-Peucker: drop points that don't change the shape (often 70-90% of them).
    const raw = simplify(drag.pts, 0.8 / view.scale);
    // Re-anchor so (x, y) is the top-left corner of the stroke's bounding box.
    const b = bounds(raw);
    const pts = raw.map((v, i) => (i % 2 ? v - b.minY : v - b.minX));
    doc.update(drag.id, { points: pts, x: drag.x0 + b.minX, y: drag.y0 + b.minY, w: b.w, h: b.h });
    did(createAction(drag.id));
  } else if (drag.kind === "box") {
    const s = doc.get(drag.id);
    if (s && s.w < 2 && s.h < 2) doc.remove(drag.id); // a click, not a drag
    else did(createAction(drag.id));
  } else if (drag.kind === "move") {
    did(updateAction(drag.id, drag.before));
  }
  drag = null;
});

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const before = toWorld(e);
    view.scale = Math.min(8, Math.max(0.1, view.scale * Math.exp(-e.deltaY * 0.0015)));
    const after = toWorld(e);
    view.x += before.x - after.x; // zoom around the cursor
    view.y += before.y - after.y;
    dirty = true;
  },
  { passive: false },
);

window.addEventListener("keydown", (e) => {
  if (e.key === " ") spaceDown = true;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === "z") (e.shiftKey ? redo() : undo(), e.preventDefault());
  else if (mod && e.key.toLowerCase() === "y") (redo(), e.preventDefault());
  else if ((e.key === "Delete" || e.key === "Backspace") && selected) {
    const s = doc.get(selected);
    if (s) {
      doc.remove(selected);
      did(deleteAction(s));
    }
    selected = null;
  } else if (!mod && e.target === document.body) {
    const map: Record<string, typeof tool> = { v: "select", p: "stroke", r: "rect", e: "ellipse", t: "text" };
    if (map[e.key]) setTool(map[e.key]);
  }
});
window.addEventListener("keyup", (e) => {
  if (e.key === " ") spaceDown = false;
});

// ---------------------------------------------------------------- toolbar

function setTool(t: typeof tool) {
  tool = t;
  document.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((b) => b.classList.toggle("active", b.dataset.tool === t));
  canvas.style.cursor = t === "select" ? "default" : "crosshair";
}
document.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((b) => (b.onclick = () => setTool(b.dataset.tool as typeof tool)));
document.querySelectorAll<HTMLButtonElement>("[data-color]").forEach(
  (b) =>
    (b.onclick = () => {
      color = b.dataset.color!;
      document.querySelectorAll("[data-color]").forEach((x) => x.classList.toggle("active", x === b));
      if (selected) {
        const s = doc.get(selected);
        if (s) {
          doc.update(selected, { color });
          did(updateAction(selected, { color: s.color }));
        }
      }
    }),
);
(document.getElementById("width") as HTMLInputElement).oninput = (e) => (width = Number((e.target as HTMLInputElement).value));
document.getElementById("undo")!.onclick = undo;
document.getElementById("redo")!.onclick = redo;
(document.getElementById("room") as HTMLElement).textContent = `#${room}`;
setTool("stroke");

// ---------------------------------------------------------------- render
//
// Redraw only when something changed (dirty flag), at most once per frame.

function draw() {
  requestAnimationFrame(draw);
  if (!dirty) return;
  dirty = false;
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr * view.scale, 0, 0, dpr * view.scale, -view.x * dpr * view.scale, -view.y * dpr * view.scale);
  for (const [id, s] of doc.shapes()) {
    drawShape(s, drag?.kind === "draw" && drag.id === id ? drag.pts : undefined);
    if (id === selected) {
      ctx.save();
      ctx.strokeStyle = "#2563eb";
      ctx.setLineDash([4 / view.scale, 4 / view.scale]);
      ctx.lineWidth = 1 / view.scale;
      const b = s.kind === "text" ? { w: ctx.measureText(s.text ?? "").width, h: 20 } : s;
      ctx.strokeRect(s.x - 4, s.y - (s.kind === "text" ? 18 : 4), b.w + 8, b.h + 8);
      ctx.restore();
    }
  }
  for (const p of peers.values()) {
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.scale(1 / view.scale, 1 / view.scale);
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, 16);
    ctx.lineTo(11, 11);
    ctx.fill();
    ctx.font = "12px system-ui";
    ctx.fillText(p.name, 12, 24);
    ctx.restore();
  }
  const pend = sync?.pendingCount ?? 0;
  document.getElementById("pending")!.textContent = pend ? `${pend} unsynced edit${pend > 1 ? "s" : ""}` : "";
}

function drawShape(s: Shape, livePts?: number[]) {
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = s.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (s.kind === "stroke") {
    const pts = livePts ?? s.points ?? [];
    ctx.beginPath();
    ctx.moveTo(s.x + pts[0], s.y + pts[1]);
    for (let i = 2; i < pts.length; i += 2) ctx.lineTo(s.x + pts[i], s.y + pts[i + 1]);
    if (pts.length === 2) ctx.lineTo(s.x + pts[0] + 0.1, s.y + pts[1]);
    ctx.stroke();
  } else if (s.kind === "rect") {
    ctx.strokeRect(s.x, s.y, s.w, s.h);
  } else if (s.kind === "ellipse") {
    ctx.beginPath();
    ctx.ellipse(s.x + s.w / 2, s.y + s.h / 2, s.w / 2, s.h / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (s.kind === "text") {
    ctx.font = `${12 + s.width * 2}px system-ui`;
    ctx.fillText(s.text ?? "", s.x, s.y);
  }
}

setInterval(() => (dirty = true), 500); // keeps the pending counter fresh
draw();
