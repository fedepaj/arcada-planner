/**
 * Live collaboration client.
 *
 * Every local change to the floor plan is turned into small ops (see ops.ts),
 * sent to the server and broadcast to everyone editing the same version.
 * The server echoes our own ops back as an acknowledgement; while one of our
 * changes to an item is still unacknowledged, incoming changes to that same
 * item are skipped (ours will win on the server anyway), so every client ends
 * up with exactly the same plan.
 */
import { create } from 'zustand';
import { useStore, emptyFloor } from '../store';
import type { FloorState } from '../types';
import { applyOps, diffFloors, opKey, type ClientMsg, type Op, type PeerInfo, type Role, type ServerMsg, type ShareMode, type VersionInfo } from './ops';

export type ConnStatus = 'connecting' | 'online' | 'offline';

export interface Peer extends PeerInfo {
  cursor: { x: number; y: number; floorId: string } | null;
}

interface PresenceState {
  status: ConnStatus;
  /** true once the server has answered at least once (collaboration available) */
  serverSeen: boolean;
  clientId: string | null;
  me: { name: string; color: string };
  peers: Peer[];
  versions: VersionInfo[];
  versionId: string | null;
  role: Role;
  readOnly: boolean;
  /** Set when a guest link was switched off while we were using it */
  revoked: string | null;
  passwordProtected: boolean;
}

const COLORS = ['#e8590c', '#d6336c', '#7048e8', '#1c7ed6', '#0ca678', '#f59f00', '#ae3ec9', '#2f9e44'];

function loadProfile(): { name: string; color: string } {
  try {
    const raw = localStorage.getItem('arcada-profile');
    if (raw) {
      const p = JSON.parse(raw);
      if (typeof p.name === 'string' && typeof p.color === 'string') return p;
    }
  } catch { /* ignore */ }
  return { name: '', color: COLORS[Math.floor(Math.random() * COLORS.length)] };
}

export const usePresence = create<PresenceState>(() => ({
  status: 'connecting',
  serverSeen: false,
  clientId: null,
  me: loadProfile(),
  peers: [],
  versions: [],
  versionId: null,
  role: 'member',
  readOnly: false,
  revoked: null,
  passwordProtected: false,
}));

function setAccess(role: Role, readOnly: boolean) {
  usePresence.setState({ role, readOnly });
  useStore.getState().setReadOnly(readOnly);
}

export const PROFILE_COLORS = COLORS;

// ── Internal state ────────────────────────────────────────────
let ws: WebSocket | null = null;
let lastSynced: FloorState[] = useStore.getState().floors;
let applyingRemote = false;
let joined = false;                       // got a snapshot for the current version
let everJoined = false;
const queue = new Map<string, Op>();      // local ops not yet sent (coalesced per key)
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let seq = 0;
const inflight = new Map<number, Op[]>(); // sent, waiting for the server's echo
const pendingKeys = new Map<string, number>();
let retryDelay = 1000;
let started = false;

function send(msg: ClientMsg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function hashVersion(): string | null {
  const m = location.hash.match(/v=([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

function setHashVersion(id: string) {
  const want = `#v=${id}`;
  if (location.hash !== want) history.replaceState(null, '', want);
  try { localStorage.setItem('arcada-version', id); } catch { /* ignore */ }
}

function addPending(ops: Op[], delta: number) {
  for (const op of ops) {
    const k = opKey(op);
    const n = (pendingKeys.get(k) ?? 0) + delta;
    if (n <= 0) pendingKeys.delete(k); else pendingKeys.set(k, n);
  }
}

function flush() {
  flushTimer = null;
  if (queue.size === 0 || !joined) return;
  const ops = [...queue.values()];
  queue.clear();
  const s = ++seq;
  inflight.set(s, ops);
  addPending(ops, 1);
  send({ t: 'ops', seq: s, ops });
}

function scheduleFlush() {
  if (!flushTimer) flushTimer = setTimeout(flush, 40);
}

function queueOps(ops: Op[]) {
  for (const op of ops) {
    const k = opKey(op);
    queue.delete(k); // keep newest, move to the end so order is preserved
    queue.set(k, op);
  }
  if (ops.length) scheduleFlush();
}

function applyRemoteFloors(floors: FloorState[]) {
  applyingRemote = true;
  lastSynced = floors;
  if (floors.length === 0) {
    // Someone removed the last floor at the same time as us — never leave the editor without a floor
    const placeholder = [emptyFloor()];
    useStore.getState().setFloorsRemote(placeholder);
    lastSynced = placeholder;
    queueOps(diffFloors([], placeholder));
  } else {
    useStore.getState().setFloorsRemote(floors);
  }
  applyingRemote = false;
}

function hasContent(floors: FloorState[]) {
  return floors.some(f => f.nodes.length || f.walls.length || f.furniture.length);
}

// Watch the editor store for local changes
function watchStore() {
  useStore.subscribe((state) => {
    if (applyingRemote) return;
    if (state.floors === lastSynced) return;
    const ops = diffFloors(lastSynced, state.floors);
    lastSynced = state.floors;
    if (ops.length === 0 || !usePresence.getState().serverSeen || usePresence.getState().readOnly) return;
    queueOps(ops);
  });
}

function handle(msg: ServerMsg) {
  switch (msg.t) {
    case 'welcome':
      usePresence.setState({ clientId: msg.clientId, passwordProtected: !!msg.passwordProtected });
      setAccess(msg.role ?? 'member', !!msg.readOnly);
      break;

    case 'access':
      setAccess(msg.role, msg.readOnly);
      if (msg.readOnly) { queue.clear(); inflight.clear(); pendingKeys.clear(); }
      break;

    case 'revoked':
      usePresence.setState({ revoked: msg.message });
      break;

    case 'versions':
      usePresence.setState({ versions: msg.list });
      break;

    case 'peers': {
      const old = new Map(usePresence.getState().peers.map(p => [p.id, p]));
      const me = usePresence.getState().clientId;
      usePresence.setState({
        peers: msg.peers.filter(p => p.id !== me).map(p => ({ ...p, cursor: old.get(p.id)?.cursor ?? null })),
      });
      break;
    }

    case 'snapshot': {
      const sameVersion = usePresence.getState().versionId === msg.versionId && joined;
      usePresence.setState({ versionId: msg.versionId });
      setHashVersion(msg.versionId);
      if (sameVersion) {
        // Reconnected: keep our unsent / unacknowledged work and replay it
        const unacked = [...inflight.values()].flat();
        const floors = applyOps(msg.floors, unacked);
        applyRemoteFloors(floors);
        if (unacked.length) {
          inflight.clear(); pendingKeys.clear();
          queueOps(unacked);
        }
      } else {
        const firstJoin = usePresence.getState().versionId === null || !joined;
        const local = useStore.getState().floors;
        inflight.clear(); pendingKeys.clear(); queue.clear();
        if (firstJoin && !everJoined && !hasContent(msg.floors) && hasContent(local)) {
          // Server layout is empty but we already drew something offline: upload it
          lastSynced = msg.floors;
          queueOps(diffFloors(msg.floors, local));
          lastSynced = local;
        } else {
          applyingRemote = true;
          useStore.getState().replaceFloors(msg.floors);
          lastSynced = useStore.getState().floors;
          applyingRemote = false;
        }
      }
      everJoined = true;
      joined = true;
      if (queue.size) scheduleFlush();
      break;
    }

    case 'ops': {
      if (msg.from === usePresence.getState().clientId) {
        // Our own change, confirmed by the server
        const ops = inflight.get(msg.seq);
        if (ops) { addPending(ops, -1); inflight.delete(msg.seq); }
        break;
      }
      const ops = msg.ops.filter(op => !pendingKeys.has(opKey(op)) && !queue.has(opKey(op)));
      if (ops.length === 0) break;
      const floors = applyOps(useStore.getState().floors, ops);
      if (floors !== useStore.getState().floors) applyRemoteFloors(floors);
      break;
    }

    case 'cursor':
      usePresence.setState(s => ({
        peers: s.peers.map(p => p.id === msg.from
          ? { ...p, cursor: msg.x === null || msg.y === null || !msg.floorId ? null : { x: msg.x, y: msg.y, floorId: msg.floorId } }
          : p),
      }));
      break;

    case 'error':
      console.warn('[arcada] server:', msg.message);
      break;
  }
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = import.meta.env.BASE_URL.replace(/\/?$/, '/');
  const url = new URL(`${base}ws`, location.href);
  url.protocol = proto;
  usePresence.setState(s => ({ status: s.serverSeen ? 'connecting' : s.status }));

  let opened = false;
  try {
    ws = new WebSocket(url.toString());
  } catch {
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    opened = true;
    retryDelay = 1000;
    usePresence.setState({ status: 'online', serverSeen: true });
    const { me, versionId } = usePresence.getState();
    let wanted = versionId ?? hashVersion();
    if (!wanted) { try { wanted = localStorage.getItem('arcada-version'); } catch { /* ignore */ } }
    send({ t: 'hello', name: me.name || 'Guest', color: me.color, versionId: wanted });
  };
  ws.onmessage = (ev) => {
    try { handle(JSON.parse(ev.data)); } catch (e) { console.error(e); }
  };
  ws.onclose = (ev) => {
    ws = null;
    if (ev.code === 4003 || usePresence.getState().revoked) {
      usePresence.setState({ status: 'offline', peers: [], revoked: usePresence.getState().revoked ?? 'This floor plan is no longer shared.' });
      return; // link switched off — don't keep reconnecting
    }
    usePresence.setState({ status: 'offline', peers: [] });
    if (!opened && !usePresence.getState().serverSeen) {
      // No server at all (e.g. static hosting) — local-only mode, keep probing slowly
      retryDelay = Math.min(retryDelay * 2, 30000);
    }
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  setTimeout(connect, retryDelay);
  retryDelay = Math.min(retryDelay * 1.5, 10000);
}

// ── Public API ────────────────────────────────────────────────

export function startSync() {
  if (started) return;
  started = true;
  watchStore();
  connect();
  window.addEventListener('hashchange', () => {
    const v = hashVersion();
    if (v && v !== usePresence.getState().versionId) joinVersion(v);
  });
}

export function joinVersion(id: string) {
  if (id === usePresence.getState().versionId) return;
  if (flushTimer) { clearTimeout(flushTimer); flush(); }
  joined = false;
  send({ t: 'join', versionId: id });
}

export function createVersion(name: string, copyCurrent: boolean) {
  if (flushTimer) { clearTimeout(flushTimer); flush(); }
  send({ t: 'version-create', name, fromId: copyCurrent ? usePresence.getState().versionId : null });
}

export function renameVersion(id: string, name: string) {
  send({ t: 'version-rename', id, name });
}

export function deleteVersion(id: string) {
  send({ t: 'version-delete', id });
}

export function shareVersion(id: string, mode: ShareMode, resetLink = false) {
  send({ t: 'version-share', id, mode, resetLink });
}

export function shareUrl(token: string): string {
  const base = import.meta.env.BASE_URL.replace(/\/?$/, '/');
  return new URL(`${base}s/${token}`, location.href).toString();
}

export function setProfile(name: string, color: string) {
  const me = { name: name.trim().slice(0, 24), color };
  usePresence.setState({ me });
  try { localStorage.setItem('arcada-profile', JSON.stringify(me)); } catch { /* ignore */ }
  send({ t: 'profile', ...me });
}

let lastCursorSent = 0;
let cursorTimer: ReturnType<typeof setTimeout> | null = null;
let cursorPending: ClientMsg | null = null;
export function sendCursor(x: number | null, y: number | null) {
  if (!ws || usePresence.getState().peers.length === 0) return;
  const s = useStore.getState();
  cursorPending = { t: 'cursor', x: x === null ? null : Math.round(x), y: y === null ? null : Math.round(y), floorId: s.floors[s.fi]?.id ?? null };
  const now = Date.now();
  const go = () => { if (cursorPending) send(cursorPending); cursorPending = null; lastCursorSent = Date.now(); cursorTimer = null; };
  if (now - lastCursorSent > 50) go();
  else if (!cursorTimer) cursorTimer = setTimeout(go, 50);
}
