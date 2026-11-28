import { METER, WALL_THICKNESS, INTERIOR_WALL_THICKNESS } from './constants';
import type { FloorState } from './types';

export interface Pt { x: number; y: number }

export interface Room {
  /** Stable-ish key built from the node ids around the room */
  key: string;
  /** Room outline along the inner faces of the walls (world units) */
  inner: Pt[];
  /** Net floor area in m² (inside the walls) */
  area: number;
  /** Good spot for the area label (inside the room) */
  label: Pt;
}

const MIN_ROOM_AREA_M2 = 0.05;

function signedArea(pts: Pt[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    s += a.x * b.y - b.x * a.y;
  }
  return s / 2;
}

function pointInPolygon(p: Pt, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function distToSeg(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Point well inside the polygon (approximate "pole of inaccessibility") */
function labelPoint(poly: Pt[]): Pt {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of poly) {
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
  }
  // Centroid first — it is the nicest spot for convex rooms
  let cx = 0, cy = 0, a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    const f = p.x * q.y - q.x * p.y;
    cx += (p.x + q.x) * f; cy += (p.y + q.y) * f; a += f;
  }
  const centroid = a !== 0 ? { x: cx / (3 * a), y: cy / (3 * a) } : { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  const edgeDist = (p: Pt) => {
    let d = Infinity;
    for (let i = 0; i < poly.length; i++) d = Math.min(d, distToSeg(p, poly[i], poly[(i + 1) % poly.length]));
    return d;
  };
  const size = Math.min(maxX - minX, maxY - minY);
  if (pointInPolygon(centroid, poly) && edgeDist(centroid) > size * 0.25) return centroid;

  // Otherwise sample a grid and pick the point farthest from the walls
  let best = centroid, bestD = pointInPolygon(centroid, poly) ? edgeDist(centroid) : -1;
  const N = 24;
  for (let i = 1; i < N; i++) for (let j = 1; j < N; j++) {
    const p = { x: minX + ((maxX - minX) * i) / N, y: minY + ((maxY - minY) * j) / N };
    if (!pointInPolygon(p, poly)) continue;
    const d = edgeDist(p);
    if (d > bestD) { bestD = d; best = p; }
  }
  return best;
}

/** Offset every edge inward by its own half wall thickness */
function insetPolygon(pts: Pt[], half: number[]): Pt[] {
  const n = pts.length;
  const ccw = signedArea(pts) > 0;
  const lines = pts.map((a, i) => {
    const b = pts[(i + 1) % n];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    // Inward normal: left side for positive signed area, right side otherwise
    const nx = (ccw ? -dy : dy) / len, ny = (ccw ? dx : -dx) / len;
    const h = half[i];
    return { p: { x: a.x + nx * h, y: a.y + ny * h }, d: { x: dx, y: dy }, nx, ny, h };
  });
  const out: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const L1 = lines[(i - 1 + n) % n], L2 = lines[i];
    const cross = L1.d.x * L2.d.y - L1.d.y * L2.d.x;
    if (Math.abs(cross) < 1e-6 * Math.hypot(L1.d.x, L1.d.y) * Math.hypot(L2.d.x, L2.d.y)) {
      // Collinear edges: just push the corner inward
      out.push({ x: pts[i].x + L2.nx * L2.h, y: pts[i].y + L2.ny * L2.h });
      continue;
    }
    const t = ((L2.p.x - L1.p.x) * L2.d.y - (L2.p.y - L1.p.y) * L2.d.x) / cross;
    out.push({ x: L1.p.x + L1.d.x * t, y: L1.p.y + L1.d.y * t });
  }
  return out;
}

/**
 * Find closed rooms in the wall graph of a floor.
 *
 * Walls form a planar graph (nodes = wall nodes, edges = walls). Every
 * bounded face of that graph is a room. Faces are found by walking
 * half-edges and always turning to the next edge in angular order.
 */
export function detectRooms(floor: FloorState): Room[] {
  const nodes = new Map(floor.nodes.map(n => [n.id, n]));
  const adj = new Map<number, number[]>();
  const halfThick = new Map<string, number>();
  const ek = (a: number, b: number) => a < b ? `${a}_${b}` : `${b}_${a}`;

  for (const w of floor.walls) {
    const a = nodes.get(w.a), b = nodes.get(w.b);
    if (!a || !b || w.a === w.b) continue;
    if (a.x === b.x && a.y === b.y) continue;
    const k = ek(w.a, w.b);
    const h = (w.exterior ? WALL_THICKNESS : INTERIOR_WALL_THICKNESS) / 2;
    if (halfThick.has(k)) { halfThick.set(k, Math.max(halfThick.get(k)!, h)); continue; }
    halfThick.set(k, h);
    if (!adj.has(w.a)) adj.set(w.a, []);
    if (!adj.has(w.b)) adj.set(w.b, []);
    adj.get(w.a)!.push(w.b);
    adj.get(w.b)!.push(w.a);
  }

  // Sort neighbours of every node by angle
  for (const [id, list] of adj) {
    const c = nodes.get(id)!;
    list.sort((p, q) => {
      const np = nodes.get(p)!, nq = nodes.get(q)!;
      return Math.atan2(np.y - c.y, np.x - c.x) - Math.atan2(nq.y - c.y, nq.x - c.x);
    });
  }

  const visited = new Set<string>();
  const faces: number[][] = [];
  for (const [u, list] of adj) {
    for (const v0 of list) {
      if (visited.has(`${u}>${v0}`)) continue;
      const cycle: number[] = [];
      let a = u, b = v0, guard = 0;
      while (!visited.has(`${a}>${b}`) && guard++ < 10000) {
        visited.add(`${a}>${b}`);
        cycle.push(a);
        const nb = adj.get(b)!;
        const idx = nb.indexOf(a);
        const next = nb[(idx - 1 + nb.length) % nb.length];
        a = b; b = next;
      }
      faces.push(cycle);
    }
  }

  const rooms: Room[] = [];
  for (const raw of faces) {
    // Remove dead-end "spikes" (walls sticking into a room): ... a, b, a ...
    let seq = raw.slice();
    let changed = true;
    while (changed && seq.length >= 3) {
      changed = false;
      for (let i = 0; i < seq.length; i++) {
        const prev = seq[(i - 1 + seq.length) % seq.length];
        const next = seq[(i + 1) % seq.length];
        if (prev === next) {
          // drop current node and one copy of its neighbour
          const j = (i + 1) % seq.length;
          seq = seq.filter((_, k) => k !== i && k !== j);
          changed = true;
          break;
        }
      }
    }
    if (seq.length < 3) continue;

    const pts = seq.map(id => ({ x: nodes.get(id)!.x, y: nodes.get(id)!.y }));
    const s = signedArea(pts);
    // With this walking rule bounded faces have positive signed area;
    // the unbounded outer face of each wall group comes out negative.
    if (s <= 0) continue;

    const half = seq.map((id, i) => halfThick.get(ek(id, seq[(i + 1) % seq.length])) ?? INTERIOR_WALL_THICKNESS / 2);
    const inner = insetPolygon(pts, half);
    const innerArea = signedArea(inner);
    // If the inset flipped (tiny room), there is no usable floor area
    const area = Math.sign(innerArea) === Math.sign(s) ? Math.abs(innerArea) / (METER * METER) : 0;
    if (area < MIN_ROOM_AREA_M2) continue;

    rooms.push({
      key: [...seq].sort((p, q) => p - q).join('-'),
      inner,
      area,
      label: labelPoint(inner),
    });
  }
  return rooms;
}

export function formatArea(m2: number): string {
  return `${m2.toFixed(m2 >= 100 ? 0 : 1)} m²`;
}
