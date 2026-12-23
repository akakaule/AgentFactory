import { useEffect, useRef, useState } from 'react';
import '../styles/workspaces.css';
import '../styles/detail.css';
import type { CredentialHealthView, Workspace } from '../types.js';
import { api } from '../api.js';
import { wsColor } from '../wsColor.js';
import { I } from '../icons.js';
import { attentionLabel } from '../components/WorkspaceSwitcher.js';
import { WorkspaceSettings, type WorkspaceSection } from '../components/WorkspaceSettings.js';
import { useWorkerHosts } from '../useSupervisors.js';

type Chip = 'all' | 'attention' | 'azdo' | 'github';

interface Props {
  workspaces: Workspace[];
  counts: Record<string, number>;
  credentials: CredentialHealthView[];
  onCredentialCheck: (workspace: string) => Promise<void>;
  selected: string | null; // null = the first workspace
  section: WorkspaceSection | null; // scroll the settings to this section when they open
  creating: boolean;
  switchBlocked: boolean;
  onSelect: (workspace: string) => void; // the page decides whether it may switch (unsaved changes)
  onCreate: () => void;
  onCancelCreate: () => void;
  onWorkspacesChanged: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onBack: () => void;
}

function CreateWorkspaceForm({ onCreated, onCancel }: { onCreated: (name: string) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const create = () => {
    const n = name.trim();
    const p = repoPath.trim();
    if (!n || !p) { setError('Name and repo path are required.'); return; }
    setBusy(true);
    api.createWorkspace({ name: n, repoPath: p })
      .then(() => onCreated(n))
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };
  return (
    <form className="af-wsp-form af-wsp-create" onSubmit={(e) => { e.preventDefault(); create(); }}>
      <h2>New workspace</h2>
      <p className="af-wsf-hint">A workspace is a git repo agents work in. After creating it, set its token, verify command and delivery here.</p>
      <div className="af-wsf">
        <label className="af-wsf-label" htmlFor="ws-new-name">Name</label>
        <input id="ws-new-name" type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="workspace-slug" autoFocus />
      </div>
      <div className="af-wsf">
        <label className="af-wsf-label" htmlFor="ws-new-path">Repo path</label>
        <input id="ws-new-path" type="text" className="mono" value={repoPath} onChange={(e) => setRepoPath(e.target.value)} placeholder="Absolute repo path" />
      </div>
      {error && <div className="af-err">{error}</div>}
      <div className="af-wsf-row">
        <button type="submit" className="af-btn-primary" disabled={busy}>Create workspace</button>
        <button type="button" className="af-mini" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** The Workspaces page: a filterable list of workspaces next to the selected one's settings. */
export function WorkspacesView(props: Props) {
  const { workspaces, counts, credentials, selected, creating } = props;
  const [filter, setFilter] = useState('');
  const [chip, setChip] = useState<Chip>('all');
  const [created, setCreated] = useState<string | null>(null); // just created, until the list refetch brings it
  const hosts = useWorkerHosts();

  const credentialOf = (name: string) => credentials.find((c) => c.workspace === name);
  const needsAttention = (w: Workspace) => attentionLabel(credentialOf(w.name)) !== null;
  const inChip = (w: Workspace, c: Chip) =>
    c === 'all' || (c === 'attention' ? needsAttention(w) : w.remote?.provider === c);
  const sorted = [...workspaces].sort((a, b) => a.name.localeCompare(b.name));
  const q = filter.trim().toLowerCase();
  const rows = sorted.filter((w) => inChip(w, chip) && (!q || w.name.toLowerCase().includes(q) || w.repoPath.toLowerCase().includes(q)));
  const chips: { id: Chip; label: string }[] = [
    { id: 'all', label: 'All' }, { id: 'attention', label: 'Attention' }, { id: 'azdo', label: 'Azure DevOps' }, { id: 'github', label: 'GitHub' },
  ];

  const current = selected === null ? sorted[0] : workspaces.find((w) => w.name === selected);

  // another workspace (or the create form) opens at the top, unless a section was asked for
  const mainRef = useRef<HTMLDivElement>(null);
  const shownKey = creating ? '\u0000create' : current?.name;
  useEffect(() => {
    if (mainRef.current && !props.section) mainRef.current.scrollTop = 0;
  }, [shownKey, props.section]);

  return (
    <main className="af-wsp">
      <nav className="af-wsp-list" aria-label="Workspaces">
        <button type="button" className="af-mini af-wsp-back" onClick={props.onBack}>← Back to board</button>
        <button type="button" className="af-btn-primary af-wsp-new" onClick={props.onCreate}>{I.plus({ width: 14, height: 14 })} New workspace</button>
        <input className="af-wsp-filter" value={filter} onChange={(e) => setFilter(e.target.value)}
          placeholder={`Filter ${workspaces.length} workspaces…`} aria-label="Filter workspaces" />
        <div className="af-wsp-chips">
          {chips.map((c) => (
            <button key={c.id} type="button" aria-pressed={chip === c.id} onClick={() => setChip(c.id)}>
              {c.label} {sorted.filter((w) => inChip(w, c.id)).length}
            </button>
          ))}
        </div>
        <div className="af-wsp-rows">
          {rows.map((w) => {
            const attention = attentionLabel(credentialOf(w.name), true);
            const on = !creating && current?.name === w.name;
            return (
              <button key={w.id} type="button" className={'af-wsp-row' + (on ? ' on' : '')} aria-label={w.name}
                aria-current={on ? 'page' : undefined} title={w.repoPath} onClick={() => props.onSelect(w.name)}>
                <span className="af-ws-dot" style={{ background: wsColor(workspaces, w.name) }}></span>
                <span className="nm">{w.name}</span>
                {attention && <span className={`af-ws-attn ${credentialOf(w.name)?.state ?? ''}`}>{attention}</span>}
                <span className="cnt">{counts[w.name] ?? 0}</span>
              </button>
            );
          })}
          {rows.length === 0 && <div className="af-wsf-hint">No workspace matches.</div>}
        </div>
      </nav>

      <div className="af-wsp-main" ref={mainRef}>
        {creating ? (
          <CreateWorkspaceForm
            onCancel={props.onCancelCreate}
            onCreated={(name) => { setCreated(name); props.onWorkspacesChanged(); props.onSelect(name); }}
          />
        ) : current ? (
          <WorkspaceSettings
            key={current.name}
            workspace={current}
            workspaces={workspaces}
            taskCount={counts[current.name] ?? 0}
            credential={credentialOf(current.name)}
            onCheck={props.onCredentialCheck}
            onSaved={props.onWorkspacesChanged}
            onDirtyChange={props.onDirtyChange}
            switchBlocked={props.switchBlocked}
            initialSection={props.section}
            hosts={hosts}
          />
        ) : (
          <div className="af-wsp-form af-wsf-hint">
            {selected !== null && selected === created ? `Loading ${selected}…` : selected !== null ? `There is no workspace named “${selected}”.` : 'No workspaces yet.'}
          </div>
        )}
      </div>
    </main>
  );
}
