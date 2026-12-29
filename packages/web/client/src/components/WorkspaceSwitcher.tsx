import { useEffect, useRef, useState } from 'react';
import type { CredentialHealthView, Workspace } from '../types.js';
import { wsColor } from '../wsColor.js';
import { I } from '../icons.js';

const PINNED_KEY = 'af.ws.pinned';

function readPinned(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(PINNED_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Where a workspace points, for a one-line row: `azdo · Project · branch` / `github · branch`, else its path. */
export function originLabel(w: Workspace): string {
  const branch = w.profile?.baseBranch.value;
  const host = w.remote?.provider === 'azdo' ? `azdo · ${w.remote.project}` : w.remote?.provider === 'github' ? 'github' : null;
  if (!host) return w.repoPath;
  return branch ? `${host} · ${branch}` : host;
}

/** The credential problem a workspace's row should show, if any. */
export function attentionLabel(c: CredentialHealthView | undefined, short = false): string | null {
  if (c?.state === 'failing') return short ? 'PAT ✕' : 'PAT rejected';
  if (c?.state === 'expiring') return short ? `PAT ${c.expiresInDays}d` : `PAT expires in ${c.expiresInDays}d`;
  return null;
}

interface Props {
  workspaces: Workspace[];
  value: string; // workspace slug or 'all'
  counts: Record<string, number>; // per slug + 'all'
  credentials: CredentialHealthView[];
  onChange: (value: string) => void;
  onOpenSettings: (workspace: string | null) => void; // null = the settings page without a particular workspace
  onNewWorkspace: () => void;
}

/** The header's workspace filter: search, pinned and needs-attention groups, and the way into workspace settings. */
export function WorkspaceSwitcher({ workspaces, value, counts, credentials, onChange, onOpenSettings, onNewWorkspace }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [pinned, setPinned] = useState<string[]>(readPinned);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  useEffect(() => { if (!open) setQuery(''); }, [open]);

  const togglePin = (name: string) => {
    const next = pinned.includes(name) ? pinned.filter((p) => p !== name) : [...pinned, name];
    setPinned(next);
    try { localStorage.setItem(PINNED_KEY, JSON.stringify(next)); } catch { /* storage unavailable: pins last this session */ }
  };

  const cur = value === 'all' ? null : workspaces.find((w) => w.name === value);
  const credentialOf = (name: string) => credentials.find((c) => c.workspace === name);
  const q = query.trim().toLowerCase();
  const shown = [...workspaces]
    .filter((w) => !q || [w.name, w.repoPath, originLabel(w)].some((s) => s.toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name));
  // each workspace appears once: pinned first, then needing attention, then the rest
  const pinnedRows = shown.filter((w) => pinned.includes(w.name));
  const attentionRows = shown.filter((w) => !pinned.includes(w.name) && attentionLabel(credentialOf(w.name)) !== null);
  const restRows = shown.filter((w) => !pinnedRows.includes(w) && !attentionRows.includes(w));

  const pick = (v: string) => { onChange(v); setOpen(false); };
  const row = (w: Workspace) => {
    const isPinned = pinned.includes(w.name);
    const attention = attentionLabel(credentialOf(w.name));
    return (
      <div key={w.id} className="af-ws-optrow">
        <button type="button" className={'af-ws-opt' + (value === w.name ? ' on' : '')} aria-label={w.name} title={w.repoPath} onClick={() => pick(w.name)}>
          <span className="af-ws-dot" style={{ background: wsColor(workspaces, w.name) }}></span>
          <span className="col"><span className="nm">{w.name}</span><span className="rp">{originLabel(w)}</span></span>
          {attention && <span className={`af-ws-attn ${credentialOf(w.name)?.state ?? ''}`}>{attention}</span>}
          <span className="cnt">{counts[w.name] ?? 0}</span>
        </button>
        <button type="button" className={'af-ws-iconbtn' + (isPinned ? ' on' : '')} aria-label={`${isPinned ? 'Unpin' : 'Pin'} ${w.name}`}
          title={isPinned ? 'Unpin' : 'Pin to the top'} onClick={() => togglePin(w.name)}>
          {I.pin({ width: 13, height: 13 })}
        </button>
        <button type="button" className="af-ws-iconbtn" aria-label={`Settings for ${w.name}`} title={`Settings for ${w.name}`}
          onClick={() => { setOpen(false); onOpenSettings(w.name); }}>
          {I.gear({ width: 14, height: 14 })}
        </button>
      </div>
    );
  };
  const group = (label: string, rows: Workspace[]) => rows.length > 0 && (
    <div role="group" aria-label={label} className="af-ws-group">
      <div className="af-ws-grouphd">{label}</div>
      {rows.map(row)}
    </div>
  );

  return (
    <div className="af-ws" ref={ref}>
      <button className="af-ws-btn" aria-label="Workspace filter" onClick={() => setOpen((o) => !o)}>
        <span className="af-ws-dot" style={{ background: cur ? wsColor(workspaces, cur.name) : 'var(--ink-3)' }}></span>
        <span className="af-ws-name">{value === 'all' ? 'All workspaces' : value}</span>
        {cur && <span className="af-ws-repo">{originLabel(cur)}</span>}
        {I.chev({ width: 14, height: 14, style: { color: 'var(--ink-3)' } })}
      </button>
      {open && (
        <div className="af-ws-menu" role="menu" onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }}>
          <label className="af-ws-find">
            {I.search({ width: 14, height: 14 })}
            <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a workspace, repo or path…" aria-label="Find a workspace" />
          </label>
          {!q && (
            <button type="button" className={'af-ws-opt' + (value === 'all' ? ' on' : '')} aria-label="All workspaces" onClick={() => pick('all')}>
              <span className="af-ws-dot" style={{ background: 'var(--ink-3)' }}></span>
              <span className="col"><span className="nm">All workspaces</span><span className="rp">{workspaces.length} repos</span></span>
              <span className="cnt">{counts['all'] ?? 0}</span>
            </button>
          )}
          <div className="af-ws-scroll">
            {group('Pinned', pinnedRows)}
            {group('Needs attention', attentionRows)}
            {group(pinnedRows.length + attentionRows.length > 0 ? 'All' : 'Workspaces', restRows)}
            {shown.length === 0 && <div className="af-ws-empty">No workspace matches “{query.trim()}”.</div>}
          </div>
          <div className="af-ws-foot">
            <button type="button" className="af-mini" onClick={() => { setOpen(false); onOpenSettings(null); }}>Manage workspaces</button>
            <button type="button" className="af-mini af-ws-newbtn" onClick={() => { setOpen(false); onNewWorkspace(); }}>
              {I.plus({ width: 13, height: 13 })} New workspace
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
