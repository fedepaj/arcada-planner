/**
 * Arcada Planner collaboration server.
 *
 *  - serves the built web app (dist/)
 *  - keeps every layout version on disk (DATA_DIR/versions/*.json)
 *  - relays live edits and cursors between everyone editing the same version
 *  - optional shared password (APP_PASSWORD)
 *
 * Built with esbuild into dist-server/index.mjs (see package.json).
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { applyOps, KINDS, type ClientMsg, type Op, type ServerMsg, type VersionInfo, type PeerInfo, type Role, type ShareMode } from '../src/sync/ops';
import type { FloorState } from '../src/types';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));
const STATIC_DIR = path.resolve(process.env.STATIC_DIR ?? path.join(here, '..', 'dist'));
const PASSWORD = process.env.APP_PASSWORD ?? '';
const BACKUP_KEEP = Number(process.env.BACKUP_KEEP ?? 14);
const VERSIONS_DIR = path.join(DATA_DIR, 'versions');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

fs.mkdirSync(VERSIONS_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

// ── Versions (layouts) ───────────────────────────────────────

interface Version extends VersionInfo { floors: FloorState[] }

const versions = new Map<string, Version>();
const saveTimers = new Map<string, NodeJS.Timeout>();
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

function rid(n = 10) {
  return crypto.randomBytes(n).toString('base64url').slice(0, n);
}

function newFloor(): FloorState {
  return { id: rid(10), order: Date.now(), nodes: [], walls: [], furniture: [] };
}

function versionList(): VersionInfo[] {
  return [...versions.values()]
    .map(({ id, name, createdAt, updatedAt, share }) => ({
      id, name, createdAt, updatedAt,
      share: { mode: share?.mode ?? 'off', token: share?.mode && share.mode !== 'off' ? share.token : null },
    }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function loadVersions() {
  for (const file of fs.readdirSync(VERSIONS_DIR)) {
    if (!file.endsWith('.json')) continue;
    try {
      const v = JSON.parse(fs.readFileSync(path.join(VERSIONS_DIR, file), 'utf8')) as Version;
      if (!ID_RE.test(v.id) || !Array.isArray(v.floors)) continue;
      v.floors = v.floors.map((f, i) => ({ id: f.id ?? rid(10), order: f.order ?? i, nodes: f.nodes ?? [], walls: f.walls ?? [], furniture: f.furniture ?? [] }));
      if (v.floors.length === 0) v.floors = [newFloor()];
      versions.set(v.id, v);
    } catch (e) {
      log('could not read', file, e);
    }
  }
  if (versions.size === 0) createVersion('Main layout', null);
  log(`loaded ${versions.size} layout version(s) from ${VERSIONS_DIR}`);
}

function createVersion(name: string, fromId: string | null): Version {
  const now = new Date().toISOString();
  const src = fromId ? versions.get(fromId) : undefined;
  const v: Version = {
    id: rid(8),
    name: cleanName(name) || 'Untitled layout',
    createdAt: now,
    updatedAt: now,
    floors: src ? JSON.parse(JSON.stringify(src.floors)) : [newFloor()],
  };
  versions.set(v.id, v);
  scheduleSave(v.id, 0);
  return v;
}

function cleanName(s: unknown): string {
  return typeof s === 'string' ? s.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) : '';
}

async function writeAtomic(file: string, data: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

async function saveNow(id: string) {
  saveTimers.delete(id);
  const v = versions.get(id);
  if (!v) return;
  const json = JSON.stringify(v);
  await writeAtomic(path.join(VERSIONS_DIR, `${id}.json`), json);
  // One backup per version per day, keep the newest BACKUP_KEEP
  const day = new Date().toISOString().slice(0, 10);
  const backup = path.join(BACKUP_DIR, `${id}-${day}.json`);
  await writeAtomic(backup, json);
  const mine = (await fsp.readdir(BACKUP_DIR)).filter(f => f.startsWith(`${id}-`)).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - BACKUP_KEEP))) await fsp.rm(path.join(BACKUP_DIR, old), { force: true });
}

function scheduleSave(id: string, delay = 1000) {
  if (saveTimers.has(id)) return;
  saveTimers.set(id, setTimeout(() => { saveNow(id).catch(e => log('save failed', id, e)); }, delay));
}

async function flushAll() {
  for (const [id, t] of saveTimers) { clearTimeout(t); await saveNow(id).catch(e => log('save failed', id, e)); }
}

async function deleteVersionFile(id: string) {
  const t = saveTimers.get(id);
  if (t) { clearTimeout(t); saveTimers.delete(id); }
  await fsp.rm(path.join(VERSIONS_DIR, `${id}.json`), { force: true });
  // backups are kept on purpose, so a deleted layout can be recovered by hand
}

// ── Validation ───────────────────────────────────────────────

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64;

function validFloor(f: unknown): f is FloorState {
  const x = f as FloorState;
  return !!x && isStr(x.id) && KINDS.every(k => Array.isArray(x[k]) && (x[k] as { id: unknown }[]).every(i => i && isNum(i.id)));
}

function validOp(op: unknown): op is Op {
  const o = op as Op;
  if (!o || typeof o !== 'object') return false;
  switch (o.t) {
    case 'floor-add': return isNum(o.index) && validFloor(o.floor);
    case 'floor-del': return isStr(o.floorId);
    case 'put': return isStr(o.floorId) && KINDS.includes(o.kind) && !!o.item && isNum(o.item.id);
    case 'del': return isStr(o.floorId) && KINDS.includes(o.kind) && isNum(o.id);
    default: return false;
  }
}

// ── Auth (optional shared password) ──────────────────────────

const COOKIE = 'arcada_auth';
const authToken = PASSWORD ? crypto.createHmac('sha256', PASSWORD).update('arcada-planner').digest('base64url') : '';

const GUEST_COOKIE = 'arcada_guest';

function readCookies(req: http.IncomingMessage): Record<string, string> {
  return Object.fromEntries((req.headers.cookie ?? '').split(';').filter(c => c.includes('=')).map(c => {
    const i = c.indexOf('=');
    let v = c.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch { /* keep raw */ }
    return [c.slice(0, i).trim(), v];
  }));
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Household member: knows the password (or no password is configured) */
function isMember(req: http.IncomingMessage): boolean {
  if (!PASSWORD) return true;
  return safeEqual(readCookies(req)[COOKIE] ?? '', authToken);
}

/** The layout a guest link token currently opens (null if the link is off or unknown) */
function versionForToken(token: string | undefined): Version | null {
  if (!token) return null;
  for (const v of versions.values()) {
    if (v.share && v.share.mode !== 'off' && v.share.token && safeEqual(v.share.token, token)) return v;
  }
  return null;
}

type Access = { role: 'member' } | { role: 'guest'; token: string; version: Version };

/**
 * Who is this request? A browser that opened a guest link is treated as a guest
 * (even on a machine that also knows the password) until it leaves guest view.
 */
function getAccess(req: http.IncomingMessage): Access | null {
  const token = readCookies(req)[GUEST_COOKIE];
  const gv = versionForToken(token);
  if (gv && token) return { role: 'guest', token, version: gv };
  if (token && !(PASSWORD && isMember(req))) return null; // guest link was switched off
  return isMember(req) ? { role: 'member' } : null;
}

function isAuthed(req: http.IncomingMessage): boolean {
  return getAccess(req) !== null;
}

const messagePage = (title: string, text: string) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Arcada Planner</title>
<style>body{font-family:system-ui,sans-serif;background:#f3f1ee;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
div{background:#fff;padding:32px;border-radius:16px;box-shadow:0 10px 40px rgba(0,0,0,.08);width:320px}
h1{margin:0 0 10px;font-size:20px;color:#1a73e8}p{margin:0;color:#666;font-size:14px;line-height:1.5}</style></head>
<body><div><h1>${title}</h1><p>${text}</p></div></body></html>`;

const loginPage = (error: boolean) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Arcada Planner</title>
<style>body{font-family:system-ui,sans-serif;background:#f3f1ee;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
form{background:#fff;padding:32px;border-radius:16px;box-shadow:0 10px 40px rgba(0,0,0,.08);width:300px;display:flex;flex-direction:column;gap:14px}
h1{margin:0;font-size:22px;color:#1a73e8}p{margin:0;color:#666;font-size:14px}
input{padding:11px 12px;border:1px solid #ddd;border-radius:9px;font-size:15px}
button{padding:11px;border:0;border-radius:9px;background:#1a73e8;color:#fff;font-size:15px;cursor:pointer}
.err{color:#e03131}</style></head><body><form method="post" action="login">
<h1>Arcada Planner</h1><p>Enter the shared password to open your floor plans.</p>
${error ? '<p class="err">Wrong password, try again.</p>' : ''}
<input type="password" name="password" placeholder="Password" autofocus required>
<button type="submit">Open</button></form></body></html>`;

// ── HTTP ─────────────────────────────────────────────────────

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string) {
  const safe = path.normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, '');
  let file = path.join(STATIC_DIR, safe);
  if (!file.startsWith(STATIC_DIR)) { res.writeHead(403).end(); return; }
  try {
    const st = await fsp.stat(file);
    if (st.isDirectory()) file = path.join(file, 'index.html');
  } catch {
    file = path.join(STATIC_DIR, 'index.html'); // single-page app fallback
  }
  try {
    const data = await fsp.readFile(file);
    const ext = path.extname(file);
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': file.includes(`${path.sep}assets${path.sep}`) && ext !== '.svg' ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found — did you run "npm run build"?');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');

  if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok'); return; }

  // Guest link: /s/<token> → remember the token in a cookie and open the shared layout
  const share = url.pathname.match(/^\/s\/([A-Za-z0-9_-]{8,64})\/?$/);
  if (share) {
    const v = versionForToken(share[1]);
    if (!v) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(messagePage('Link not available', 'This floor plan is no longer shared. Ask the owner for a new link.'));
      return;
    }
    const secure = (req.headers['x-forwarded-proto'] ?? '') === 'https' ? '; Secure' : '';
    res.writeHead(303, {
      'Set-Cookie': `${GUEST_COOKIE}=${share[1]}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`,
      Location: `../#v=${v.id}`,
    }).end();
    return;
  }

  // Leave guest view (e.g. the owner tried their own link)
  if (url.pathname === '/leave-guest') {
    res.writeHead(303, { 'Set-Cookie': `${GUEST_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, Location: './' }).end();
    return;
  }

  if (PASSWORD && url.pathname === '/login' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      const pw = new URLSearchParams(body).get('password') ?? '';
      const ok = pw.length === PASSWORD.length && crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(PASSWORD));
      if (!ok) { res.writeHead(401, { 'Content-Type': 'text/html' }).end(loginPage(true)); return; }
      const secure = (req.headers['x-forwarded-proto'] ?? '') === 'https' ? '; Secure' : '';
      res.writeHead(303, {
        'Set-Cookie': `${COOKIE}=${authToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`,
        Location: './',
      }).end();
    });
    return;
  }

  const access = getAccess(req);
  if (!access) {
    if (url.pathname.startsWith('/api/')) { res.writeHead(401).end(); return; }
    if (readCookies(req)[GUEST_COOKIE]) {
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(messagePage('Link not available', 'This floor plan is no longer shared. Ask the owner for a new link.'
          + (PASSWORD ? '<br><br><a href="leave-guest">Household member? Sign in</a>' : '')));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(loginPage(false));
    return;
  }

  // Download a layout as an .arcada file (handy for backups)
  const exp = url.pathname.match(/^\/api\/versions\/([A-Za-z0-9_-]+)\/export$/);
  if (exp) {
    const v = versions.get(exp[1]);
    if (!v) { res.writeHead(404).end(); return; }
    if (access.role === 'guest' && access.version.id !== v.id) { res.writeHead(403).end(); return; }
    const fileName = (v.name.replace(/[^\w\- ]+/g, '').trim() || 'layout') + '.arcada';
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="${fileName}"` });
    res.end(JSON.stringify({ version: '2.0.0', createdAt: v.createdAt, lastModified: v.updatedAt, floors: v.floors, nextId: 1 }));
    return;
  }
  if (url.pathname === '/api/versions') {
    if (access.role !== 'member') { res.writeHead(403).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(versionList()));
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  await serveStatic(req, res, url.pathname);
});

// ── Live collaboration ───────────────────────────────────────

interface Client {
  id: string;
  ws: WebSocket;
  name: string;
  color: string;
  versionId: string | null;
  alive: boolean;
  role: Role;
  /** Guest link token this client came in with */
  guestToken: string | null;
}

const clients = new Map<string, Client>();
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

function sendTo(c: Client, msg: ServerMsg) {
  if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg));
}
function broadcastAll(msg: ServerMsg) {
  for (const c of clients.values()) sendTo(c, msg);
}

/** What this client may do right now (re-checked on every action, so changes apply instantly) */
function guestVersion(c: Client): Version | null {
  return c.role === 'guest' ? versionForToken(c.guestToken ?? undefined) : null;
}
function canEdit(c: Client): boolean {
  if (c.role === 'member') return true;
  const v = guestVersion(c);
  return !!v && v.id === c.versionId && v.share?.mode === 'edit';
}

/** Members see every layout (with share settings); guests only see the one shared with them */
function sendVersions(c: Client) {
  if (c.role === 'member') { sendTo(c, { t: 'versions', list: versionList() }); return; }
  const v = guestVersion(c);
  sendTo(c, { t: 'versions', list: v ? [{ id: v.id, name: v.name, createdAt: v.createdAt, updatedAt: v.updatedAt }] : [] });
}
function sendVersionsAll() { for (const c of clients.values()) sendVersions(c); }

/** Re-check every guest after sharing changed: update their rights or send them away */
function recheckGuests() {
  for (const c of clients.values()) {
    if (c.role !== 'guest') continue;
    const v = guestVersion(c);
    if (!v) {
      sendTo(c, { t: 'revoked', message: 'The owner stopped sharing this floor plan.' });
      c.ws.close(4003, 'revoked');
      continue;
    }
    sendTo(c, { t: 'access', role: 'guest', readOnly: !canEdit(c) });
  }
}
function broadcastVersion(versionId: string, msg: ServerMsg, except?: string) {
  for (const c of clients.values()) if (c.versionId === versionId && c.id !== except) sendTo(c, msg);
}
function peers(): PeerInfo[] {
  return [...clients.values()].map(({ id, name, color, versionId, role }) => ({ id, name, color, versionId, role }));
}
function sendPeers() {
  const all = peers();
  for (const c of clients.values()) {
    // Guests only learn about people on the layout shared with them
    sendTo(c, { t: 'peers', peers: c.role === 'member' ? all : all.filter(p => p.versionId === c.versionId) });
  }
}

function join(c: Client, versionId: string | null) {
  let v: Version;
  if (c.role === 'guest') {
    // Guests can only ever open the layout their link points to
    const gv = guestVersion(c);
    if (!gv) { sendTo(c, { t: 'revoked', message: 'This floor plan is no longer shared.' }); c.ws.close(4003, 'revoked'); return; }
    v = gv;
  } else {
    v = (versionId && versions.get(versionId)) || versions.get(versionList()[0].id)!;
  }
  if (c.versionId && c.versionId !== v.id) broadcastVersion(c.versionId, { t: 'cursor', from: c.id, x: null, y: null, floorId: null }, c.id);
  c.versionId = v.id;
  sendTo(c, { t: 'snapshot', versionId: v.id, floors: v.floors });
  sendPeers();
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname !== '/ws' || !isAuthed(req)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
  const access = getAccess(req);
  if (!access) { ws.close(4001, 'unauthorized'); return; }
  const c: Client = {
    id: rid(8), ws, name: 'Guest', color: '#1c7ed6', versionId: null, alive: true,
    role: access.role, guestToken: access.role === 'guest' ? access.token : null,
  };
  clients.set(c.id, c);
  sendTo(c, {
    t: 'welcome', clientId: c.id, role: c.role, passwordProtected: !!PASSWORD,
    readOnly: access.role === 'guest' && access.version.share?.mode !== 'edit',
  });
  sendVersions(c);

  ws.on('pong', () => { c.alive = true; });

  ws.on('message', (raw) => {
    let msg: ClientMsg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    switch (msg.t) {
      case 'hello':
        c.name = cleanName(msg.name).slice(0, 24) || 'Guest';
        c.color = /^#[0-9a-f]{6}$/i.test(msg.color) ? msg.color : c.color;
        join(c, typeof msg.versionId === 'string' ? msg.versionId : null);
        break;

      case 'join':
        join(c, msg.versionId);
        break;

      case 'profile':
        c.name = cleanName(msg.name).slice(0, 24) || 'Guest';
        if (/^#[0-9a-f]{6}$/i.test(msg.color)) c.color = msg.color;
        sendPeers();
        break;

      case 'ops': {
        const v = c.versionId ? versions.get(c.versionId) : undefined;
        if (!v || !Array.isArray(msg.ops)) break;
        if (!canEdit(c)) {
          // View-only guest: ignore the change and tell them to reload the real state
          sendTo(c, { t: 'access', role: c.role, readOnly: true });
          sendTo(c, { t: 'snapshot', versionId: v.id, floors: v.floors });
          break;
        }
        const ops = msg.ops.filter(validOp);
        v.floors = applyOps(v.floors, ops);
        v.updatedAt = new Date().toISOString();
        // Everyone (including the sender, as an acknowledgement) gets the ops in server order
        broadcastVersion(v.id, { t: 'ops', from: c.id, seq: msg.seq, ops });
        if (v.floors.length === 0) {
          const fix: Op[] = [{ t: 'floor-add', index: 0, floor: newFloor() }];
          v.floors = applyOps(v.floors, fix);
          broadcastVersion(v.id, { t: 'ops', from: 'server', seq: 0, ops: fix });
        }
        scheduleSave(v.id);
        break;
      }

      case 'cursor':
        if (c.versionId) broadcastVersion(c.versionId, { t: 'cursor', from: c.id, x: msg.x, y: msg.y, floorId: msg.floorId }, c.id);
        break;

      case 'version-create':
      case 'version-rename':
      case 'version-delete':
      case 'version-share':
        if (c.role !== 'member') { sendTo(c, { t: 'error', message: 'Guests cannot manage layouts.' }); break; }
        handleVersionMsg(c, msg);
        break;
    }
  });

  ws.on('close', () => {
    clients.delete(c.id);
    if (c.versionId) broadcastVersion(c.versionId, { t: 'cursor', from: c.id, x: null, y: null, floorId: null });
    sendPeers();
  });
});

function handleVersionMsg(c: Client, msg: ClientMsg) {
    switch (msg.t) {
      case 'version-create': {
        const v = createVersion(msg.name, typeof msg.fromId === 'string' ? msg.fromId : null);
        log(`${c.name} created layout "${v.name}"`);
        sendVersionsAll();
        join(c, v.id);
        break;
      }

      case 'version-rename': {
        const v = versions.get(msg.id);
        const name = cleanName(msg.name);
        if (!v || !name) break;
        v.name = name;
        v.updatedAt = new Date().toISOString();
        scheduleSave(v.id, 0);
        sendVersionsAll();
        break;
      }

      case 'version-delete': {
        if (!versions.has(msg.id) || versions.size <= 1) {
          sendTo(c, { t: 'error', message: 'The last layout cannot be deleted.' });
          break;
        }
        const name = versions.get(msg.id)!.name;
        versions.delete(msg.id);
        deleteVersionFile(msg.id).catch(e => log('delete failed', e));
        log(`${c.name} deleted layout "${name}"`);
        sendVersionsAll();
        recheckGuests(); // guests of the deleted layout are sent away
        for (const other of clients.values()) if (other.versionId === msg.id && other.role === 'member') join(other, null);
        break;
      }

      case 'version-share': {
        const v = versions.get(msg.id);
        const modes: ShareMode[] = ['off', 'view', 'edit'];
        if (!v || !modes.includes(msg.mode)) break;
        const prev = v.share;
        if (msg.mode === 'off') {
          v.share = { mode: 'off', token: null };
        } else {
          const token = !prev?.token || msg.resetLink ? rid(22) : prev.token;
          v.share = { mode: msg.mode, token };
        }
        log(`${c.name} set guest access for "${v.name}" to ${msg.mode}${msg.resetLink ? ' (new link)' : ''}`);
        scheduleSave(v.id, 0);
        sendVersionsAll();
        recheckGuests();
        break;
      }
    }
}

// Drop dead connections (e.g. a phone that went to sleep)
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) { c.ws.terminate(); continue; }
    c.alive = false;
    c.ws.ping();
  }
}, 30000).unref();

// ── Start / stop ─────────────────────────────────────────────

loadVersions();
server.listen(PORT, HOST, () => {
  log(`Arcada Planner listening on http://${HOST}:${PORT}${PASSWORD ? ' (password protected)' : ''}`);
  log(`data: ${DATA_DIR}   app: ${STATIC_DIR}`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    log(`${sig} received, saving…`);
    await flushAll();
    process.exit(0);
  });
}
