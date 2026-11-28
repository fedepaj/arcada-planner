import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown, Copy, Download, FilePlus2, Layers, Pencil, Trash2, Check, X,
  Share2, Link2, Eye, PenLine, Lock, RefreshCw, AlertTriangle,
} from 'lucide-react';
import {
  usePresence, joinVersion, createVersion, renameVersion, deleteVersion, setProfile, PROFILE_COLORS,
  shareVersion, shareUrl,
} from '../sync/client';
import type { ShareMode } from '../sync/ops';

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  return (parts[0][0] + (parts[1]?.[0] ?? '')).toUpperCase();
}

function timeAgo(iso: string) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

// ── Layout versions dropdown ──────────────────────────────────
function VersionMenu() {
  const versions = usePresence(s => s.versions);
  const versionId = usePresence(s => s.versionId);
  const peers = usePresence(s => s.peers);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const fn = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) { setOpen(false); setEditing(null); } };
    document.addEventListener('pointerdown', fn);
    return () => document.removeEventListener('pointerdown', fn);
  }, [open]);

  const current = versions.find(v => v.id === versionId);

  const startRename = (id: string, name: string) => { setEditing(id); setDraft(name); };
  const commitRename = () => {
    if (editing && draft.trim()) renameVersion(editing, draft.trim());
    setEditing(null);
  };

  const newLayout = (copy: boolean) => {
    const base = copy ? `${current?.name ?? 'Layout'} (copy)` : `Layout ${versions.length + 1}`;
    createVersion(base, copy);
    setOpen(false);
  };

  return (
    <div className="version-menu" ref={ref}>
      <button className="version-current" onClick={() => setOpen(o => !o)} title="Switch layout version">
        <Layers size={16} />
        <span className="version-name">{current?.name ?? 'Loading…'}</span>
        <ChevronDown size={14} className={'chev' + (open ? ' up' : '')} />
      </button>

      {open && (
        <div className="version-dropdown">
          <div className="vd-title">Layout versions</div>
          <ul>
            {versions.map(v => {
              const here = peers.filter(p => p.versionId === v.id);
              return (
                <li key={v.id} className={v.id === versionId ? 'active' : ''}>
                  {editing === v.id ? (
                    <form className="vd-rename" onSubmit={e => { e.preventDefault(); commitRename(); }}>
                      <input autoFocus value={draft} maxLength={60} onChange={e => setDraft(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Escape') setEditing(null); }} />
                      <button type="submit" title="Save"><Check size={14} /></button>
                      <button type="button" title="Cancel" onClick={() => setEditing(null)}><X size={14} /></button>
                    </form>
                  ) : (
                    <>
                      <button className="vd-pick" onClick={() => { joinVersion(v.id); setOpen(false); }}>
                        <span className="vd-name">
                          {v.name}
                          {v.share && v.share.mode !== 'off' && (
                            <span className="vd-shared" title={v.share.mode === 'edit' ? 'Shared with guests (can edit)' : 'Shared with guests (view only)'}>
                              <Link2 size={11} /> {v.share.mode === 'edit' ? 'guests edit' : 'guests view'}
                            </span>
                          )}
                        </span>
                        <span className="vd-meta">
                          edited {timeAgo(v.updatedAt)}
                          {here.map(p => <i key={p.id} className="vd-dot" style={{ background: p.color }} title={`${p.name} is here`} />)}
                        </span>
                      </button>
                      <button className="vd-icon" title="Rename" onClick={() => startRename(v.id, v.name)}><Pencil size={13} /></button>
                      <button className="vd-icon danger" title="Delete" disabled={versions.length <= 1}
                        onClick={() => { if (confirm(`Delete layout "${v.name}"? This removes it for everyone.`)) deleteVersion(v.id); }}>
                        <Trash2 size={13} />
                      </button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          <div className="vd-actions">
            <button onClick={() => newLayout(true)}><Copy size={14} /> Duplicate current</button>
            <button onClick={() => newLayout(false)}><FilePlus2 size={14} /> New blank layout</button>
            {versionId && (
              <a href={`${import.meta.env.BASE_URL}api/versions/${versionId}/export`} onClick={() => setOpen(false)}>
                <Download size={14} /> Download as .arcada
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Share with guests ─────────────────────────────────────────
const SHARE_OPTIONS: { mode: ShareMode; icon: React.ReactNode; title: string; text: string }[] = [
  { mode: 'off',  icon: <Lock size={18} />,    title: 'Not shared',   text: 'Only your household can open this layout.' },
  { mode: 'view', icon: <Eye size={18} />,     title: 'View only',    text: 'Guests can look around, zoom, switch floors and print.' },
  { mode: 'edit', icon: <PenLine size={18} />, title: 'Can edit',     text: 'Guests can change this layout together with you.' },
];

function ShareDialog({ onClose }: { onClose: () => void }) {
  const versions = usePresence(s => s.versions);
  const versionId = usePresence(s => s.versionId);
  const peers = usePresence(s => s.peers);
  const passwordProtected = usePresence(s => s.passwordProtected);
  const v = versions.find(x => x.id === versionId);
  const [copied, setCopied] = useState(false);
  if (!v) return null;
  const mode = v.share?.mode ?? 'off';
  const link = v.share?.token ? shareUrl(v.share.token) : '';
  const guestsHere = peers.filter(p => p.role === 'guest' && p.versionId === v.id);

  const copy = async () => {
    try { await navigator.clipboard.writeText(link); }
    catch {
      const el = document.querySelector<HTMLInputElement>('.share-link input');
      el?.select(); document.execCommand('copy');
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="help-overlay" onClick={onClose}>
      <div className="help-box share-box" onClick={e => e.stopPropagation()}>
        <div className="share-head">
          <h3>Share “{v.name}”</h3>
          <button className="share-close" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>
        <p className="profile-hint">Guests open this one layout with a link. They can't see or change your other layouts.</p>

        <div className="share-options">
          {SHARE_OPTIONS.map(o => (
            <button key={o.mode} className={'share-opt' + (mode === o.mode ? ' on' : '')} onClick={() => shareVersion(v.id, o.mode)}>
              <span className="so-icon">{o.icon}</span>
              <span className="so-text"><b>{o.title}</b><span>{o.text}</span></span>
            </button>
          ))}
        </div>

        {mode !== 'off' && link && (
          <>
            <div className="share-link">
              <input readOnly value={link} onFocus={e => e.target.select()} />
              <button onClick={copy}>{copied ? <><Check size={14} /> Copied</> : <><Copy size={14} /> Copy</>}</button>
            </div>
            <div className="share-foot">
              <button className="share-reset" onClick={() => { if (confirm('Make a new link? The old link stops working immediately.')) shareVersion(v.id, mode, true); }}>
                <RefreshCw size={13} /> New link
              </button>
              {guestsHere.length > 0 && <span className="share-guests">{guestsHere.length} guest{guestsHere.length > 1 ? 's' : ''} here now</span>}
            </div>
          </>
        )}

        {mode !== 'off' && !passwordProtected && (
          <p className="share-warn"><AlertTriangle size={14} /> Your planner has no password, so anyone who can reach it gets full access anyway. Set <code>APP_PASSWORD</code> to keep guests limited to their link.</p>
        )}
      </div>
    </div>
  );
}

function RevokedOverlay({ message }: { message: string }) {
  return (
    <div className="help-overlay">
      <div className="help-box">
        <h3>Link no longer shared</h3>
        <p className="profile-hint">{message} Ask the owner for a new link.</p>
      </div>
    </div>
  );
}

// ── Profile (name + colour) ───────────────────────────────────
export function ProfileDialog({ onClose }: { onClose?: () => void }) {
  const me = usePresence(s => s.me);
  const [name, setName] = useState(me.name);
  const [color, setColor] = useState(me.color);
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setProfile(name, color);
    onClose?.();
  };
  return (
    <div className="help-overlay" onClick={() => onClose?.()}>
      <form className="help-box profile-box" onClick={e => e.stopPropagation()} onSubmit={save}>
        <h3>Who's designing?</h3>
        <p className="profile-hint">Your name and colour are shown to others editing the plan with you.</p>
        <input className="profile-name" autoFocus placeholder="Your name" value={name} maxLength={24}
          onChange={e => setName(e.target.value)} />
        <div className="profile-colors">
          {PROFILE_COLORS.map(c => (
            <button type="button" key={c} className={'swatch' + (c === color ? ' on' : '')} style={{ background: c }}
              onClick={() => setColor(c)} aria-label={c} />
          ))}
        </div>
        <button type="submit" disabled={!name.trim()}>Start designing</button>
      </form>
    </div>
  );
}

// ── Who's online ──────────────────────────────────────────────
function Presence({ onEditProfile }: { onEditProfile: () => void }) {
  const status = usePresence(s => s.status);
  const me = usePresence(s => s.me);
  const peers = usePresence(s => s.peers);
  const versionId = usePresence(s => s.versionId);
  const here = peers.filter(p => p.versionId === versionId);
  const label = status === 'online' ? 'Live' : status === 'connecting' ? 'Connecting…' : 'Reconnecting…';

  return (
    <div className="presence">
      <span className={'conn-dot ' + status} title={label} />
      <span className="conn-label">{label}</span>
      <div className="avatars">
        <button className="avatar me" style={{ background: me.color }} title={`You (${me.name || 'Guest'}) — click to change`} onClick={onEditProfile}>
          {initials(me.name || 'Guest')}
        </button>
        {here.map(p => (
          <span key={p.id} className={'avatar' + (p.role === 'guest' ? ' guest' : '')} style={{ background: p.color }}
            title={p.role === 'guest' ? `${p.name} (guest)` : `${p.name} is editing this layout`}>
            {initials(p.name)}
          </span>
        ))}
      </div>
    </div>
  );
}

function GuestLayoutPill() {
  const versions = usePresence(s => s.versions);
  const versionId = usePresence(s => s.versionId);
  const readOnly = usePresence(s => s.readOnly);
  const v = versions.find(x => x.id === versionId);
  return (
    <div className="version-current guest-pill" title="This layout was shared with you">
      <Layers size={16} />
      <span className="version-name">{v?.name ?? 'Loading…'}</span>
      <span className={'guest-badge' + (readOnly ? '' : ' edit')}>{readOnly ? <><Eye size={12} /> View only</> : <><PenLine size={12} /> Can edit</>}</span>
    </div>
  );
}

export function TopBar() {
  const serverSeen = usePresence(s => s.serverSeen);
  const meName = usePresence(s => s.me.name);
  const role = usePresence(s => s.role);
  const revoked = usePresence(s => s.revoked);
  const shareMode = usePresence(s => s.versions.find(v => v.id === s.versionId)?.share?.mode ?? 'off');
  const [profileOpen, setProfileOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);

  if (revoked) return <RevokedOverlay message={revoked} />;

  if (!serverSeen) {
    return (
      <div className="top-bar">
        <div className="presence local" title="No collaboration server found — changes stay in this browser. Use Save to keep a file.">
          <span className="conn-dot offline" /> <span className="conn-label">Local mode</span>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="top-bar">
        {role === 'guest' ? <GuestLayoutPill /> : <VersionMenu />}
        {role === 'member' && (
          <button className={'share-btn' + (shareMode !== 'off' ? ' active' : '')} onClick={() => setShareOpen(true)} title="Share this layout with guests">
            <Share2 size={16} /> <span>{shareMode === 'off' ? 'Share' : 'Shared'}</span>
          </button>
        )}
        <Presence onEditProfile={() => setProfileOpen(true)} />
      </div>
      {shareOpen && <ShareDialog onClose={() => setShareOpen(false)} />}
      {(profileOpen || !meName) && <ProfileDialog onClose={meName ? () => setProfileOpen(false) : undefined} />}
    </>
  );
}
