/**
 * Change operations exchanged between collaborators.
 *
 * This file is shared by the browser app and the server (server/index.ts),
 * so both sides apply changes in exactly the same way.
 */
import type { FloorState } from '../types';

export type Kind = 'nodes' | 'walls' | 'furniture';
export const KINDS: Kind[] = ['nodes', 'walls', 'furniture'];

export type Op =
  | { t: 'floor-add'; index: number; floor: FloorState }
  | { t: 'floor-del'; floorId: string }
  | { t: 'put'; floorId: string; kind: Kind; item: { id: number } & Record<string, unknown> }
  | { t: 'del'; floorId: string; kind: Kind; id: number };

/** Ops that touch the same thing share a key (used for coalescing and conflict handling) */
export function opKey(op: Op): string {
  switch (op.t) {
    case 'floor-add': return `floor:${op.floor.id}`;
    case 'floor-del': return `floor:${op.floorId}`;
    case 'put': return `${op.floorId}:${op.kind}:${op.item.id}`;
    case 'del': return `${op.floorId}:${op.kind}:${op.id}`;
  }
}

/** Deterministic floor order, so floors added at the same time by two people end up in the same order everywhere */
export function sortFloors(floors: FloorState[]): FloorState[] {
  const key = (f: FloorState, i: number) => f.order ?? i;
  const withIdx = floors.map((f, i) => ({ f, k: key(f, i) }));
  withIdx.sort((a, b) => a.k - b.k || (a.f.id < b.f.id ? -1 : a.f.id > b.f.id ? 1 : 0));
  return withIdx.map(x => x.f);
}

/** Pure function: returns new floors with the ops applied (unchanged parts keep their identity) */
export function applyOps(floors: FloorState[], ops: Op[]): FloorState[] {
  let out = floors;
  for (const op of ops) {
    if (op.t === 'floor-add') {
      if (out.some(f => f.id === op.floor.id)) continue;
      const i = Math.max(0, Math.min(op.index, out.length));
      out = sortFloors([...out.slice(0, i), op.floor, ...out.slice(i)]);
    } else if (op.t === 'floor-del') {
      if (!out.some(f => f.id === op.floorId)) continue;
      out = out.filter(f => f.id !== op.floorId);
    } else {
      const fi = out.findIndex(f => f.id === op.floorId);
      if (fi < 0) continue;
      const floor = out[fi];
      const list = floor[op.kind] as { id: number }[];
      let next: { id: number }[];
      if (op.t === 'put') {
        const idx = list.findIndex(x => x.id === op.item.id);
        next = idx >= 0 ? list.map((x, i) => (i === idx ? op.item : x)) : [...list, op.item];
      } else {
        if (!list.some(x => x.id === op.id)) continue;
        next = list.filter(x => x.id !== op.id);
      }
      out = out.map((f, i) => (i === fi ? { ...floor, [op.kind]: next } : f));
    }
  }
  return out;
}

function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** Compute the ops that turn `prev` into `next` */
export function diffFloors(prev: FloorState[], next: FloorState[]): Op[] {
  if (prev === next) return [];
  const ops: Op[] = [];
  const prevById = new Map(prev.map(f => [f.id, f]));
  const nextIds = new Set(next.map(f => f.id));

  for (const f of prev) if (!nextIds.has(f.id)) ops.push({ t: 'floor-del', floorId: f.id });

  next.forEach((f, index) => {
    const old = prevById.get(f.id);
    if (!old) { ops.push({ t: 'floor-add', index, floor: f }); return; }
    if (old === f) return;
    for (const kind of KINDS) {
      const a = old[kind] as { id: number }[];
      const b = f[kind] as { id: number }[];
      if (a === b) continue;
      const aById = new Map(a.map(x => [x.id, x]));
      const bIds = new Set(b.map(x => x.id));
      for (const x of a) if (!bIds.has(x.id)) ops.push({ t: 'del', floorId: f.id, kind, id: x.id });
      for (const x of b) {
        const o = aById.get(x.id);
        if (!o || !same(o, x)) ops.push({ t: 'put', floorId: f.id, kind, item: x as { id: number } & Record<string, unknown> });
      }
    }
  });
  return ops;
}

// ── Wire messages ─────────────────────────────────────────────

export type ShareMode = 'off' | 'view' | 'edit';

export interface VersionInfo {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  /** Guest link settings — only sent to household members */
  share?: { mode: ShareMode; token: string | null };
}

export type Role = 'member' | 'guest';

export interface PeerInfo {
  id: string;
  name: string;
  color: string;
  versionId: string | null;
  role: Role;
}

export type ClientMsg =
  | { t: 'hello'; name: string; color: string; versionId: string | null }
  | { t: 'join'; versionId: string }
  | { t: 'ops'; seq: number; ops: Op[] }
  | { t: 'cursor'; x: number | null; y: number | null; floorId: string | null }
  | { t: 'profile'; name: string; color: string }
  | { t: 'version-create'; name: string; fromId: string | null }
  | { t: 'version-rename'; id: string; name: string }
  | { t: 'version-delete'; id: string }
  | { t: 'version-share'; id: string; mode: ShareMode; resetLink?: boolean };

export type ServerMsg =
  | { t: 'welcome'; clientId: string; role: Role; readOnly: boolean; passwordProtected: boolean }
  | { t: 'access'; role: Role; readOnly: boolean }
  | { t: 'revoked'; message: string }
  | { t: 'snapshot'; versionId: string; floors: FloorState[] }
  | { t: 'ops'; from: string; seq: number; ops: Op[] }
  | { t: 'versions'; list: VersionInfo[] }
  | { t: 'peers'; peers: PeerInfo[] }
  | { t: 'cursor'; from: string; x: number | null; y: number | null; floorId: string | null }
  | { t: 'error'; message: string };
