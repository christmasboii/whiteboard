import type { Shape } from "../shared/crdt.ts";

/** Ramer-Douglas-Peucker simplification on a flat [x0, y0, x1, y1, ...] list. */
export function simplify(pts: number[], eps: number): number[] {
  const n = pts.length / 2;
  if (n <= 2) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack: Array<[number, number]> = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let maxD = -1;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = segDist(pts[2 * i], pts[2 * i + 1], pts[2 * a], pts[2 * a + 1], pts[2 * b], pts[2 * b + 1]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    // Keep the farthest point if it matters, then simplify each half.
    if (maxD > eps) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[2 * i], pts[2 * i + 1]);
  return out;
}

/** Distance from point p to segment ab. */
export function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function bounds(pts: number[]) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    minX = Math.min(minX, pts[i]);
    minY = Math.min(minY, pts[i + 1]);
    maxX = Math.max(maxX, pts[i]);
    maxY = Math.max(maxY, pts[i + 1]);
  }
  return { minX, minY, w: maxX - minX, h: maxY - minY };
}

export function hitTest(s: Shape, x: number, y: number, tol: number): boolean {
  const lx = x - s.x;
  const ly = y - s.y;
  switch (s.kind) {
    case "rect":
    case "ellipse":
      return lx >= -tol && ly >= -tol && lx <= s.w + tol && ly <= s.h + tol;
    case "text":
      return lx >= -tol && lx <= (s.text?.length ?? 0) * (6 + s.width) + tol && ly <= tol && ly >= -(14 + s.width * 2) - tol;
    case "stroke": {
      const p = s.points ?? [];
      if (p.length === 2) return Math.hypot(lx - p[0], ly - p[1]) <= tol + s.width;
      for (let i = 2; i < p.length; i += 2) {
        if (segDist(lx, ly, p[i - 2], p[i - 1], p[i], p[i + 1]) <= tol + s.width / 2) return true;
      }
      return false;
    }
  }
}
