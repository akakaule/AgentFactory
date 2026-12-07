import { useEffect, useMemo, useRef, useState } from 'react';
import type { Status, Task } from './types.js';
import { STATUS_LABELS, reviewCloseRevision } from './status.js';
import { useTasks } from './useTasks.js';
import { useWorkspaces } from './useWorkspaces.js';
import { setEventStreamPaused } from './useEventStream.js';
import { api, getToken, setToken, setUnauthorizedHandler } from './api.js';
import { setDisplayCurrencyState } from './currency.js';
import { ListView } from './views/ListView.js';
import { BoardView } from './views/BoardView.js';
import { ArchiveView } from './views/ArchiveView.js';
import { AnalyticsView } from './views/AnalyticsView.js';
import { LiveView } from './views/LiveView.js';
import { TelemetryView } from './views/TelemetryView.js';
import { NeedsYouView } from './views/NeedsYouView.js';
import { needsYou } from './needsYou.js';
import { DetailPanel } from './components/DetailPanel.js';
import { Modal } from './components/Modal.js';
import { TaskForm } from './components/TaskForm.js';
import { WorkspacesModal } from './components/WorkspacesModal.js';
import { CredentialAlerts } from './components/CredentialAlerts.js';
import { useCredentialHealth } from './useCredentialHealth.js';
import { AgentPromptsModal } from './components/AgentPromptsModal.js';
import { WorkspaceSwitcher } from './components/WorkspaceSwitcher.js';
import { TokenGate, USER_TOKEN_HINT } from './components/TokenGate.js';
import { IntakeSettingsPanel } from './components/IntakeSettingsPanel.js';
import { queueBlockMessage } from './queueGate.js';
import { Mark, I } from './icons.js';

type View = 'needs' | 'board' | 'list' | 'archive' | 'analytics' | 'live' | 'telemetry';

/** ticker line derived from real board changes between SSE refetches */
function useChangeTicker(tasks: Task[]): string | null {
  const [line, setLine] = useState<string | null>(null);
  const prev = useRef<Map<string, Status> | null>(null);
  useEffect(() => {
    const cur = new Map(tasks.map((t) => [t.key, t.status] as const));
    if (prev.current !== null) {
      for (const [key, status] of cur) {
        const before = prev.current.get(key);
        if (before === undefined) { setLine(`${key} created`); break; }
        if (before !== status) { setLine(`${key} → ${STATUS_LABELS[status]}`); break; }
      }
    }
    if (tasks.length > 0 || prev.current !== null) prev.current = cur;
  }, [tasks]);
  return line;
}

/** The task key a `#task=KEY` deep link names, or null. */
function hashTaskKey(): string | null {
  const m = /^#task=([A-Za-z][A-Za-z0-9]*-\d+)$/.exec(window.location.hash);
  return m ? m[1]! : null;
}

/** Mirror the open drawer into the URL without adding history entries or firing hashchange. */
function writeTaskHash(key: string | null): void {
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, '', key ? `${pathname}${search}#task=${key}` : `${pathname}${search}`);
}

export function App() {
  const [view, setView] = useState<View>('board');
  const [rangeDays, setRangeDays] = useState<number | null>(7);
  const [selectedKey, setSelectedKey] = useState<string | null>(() => new URLSearchParams(window.location.search).get('task'));
  const [creating, setCreating] = useState(false);
  const [managingWorkspaces, setManagingWorkspaces] = useState(false);
  const [editWorkspace, setEditWorkspace] = useState<string | null>(null); // which workspace the editor should focus
  const [managingPrompts, setManagingPrompts] = useState(false); // global agent system-prompt editor
  const [managingIntake, setManagingIntake] = useState(false);
  const [wsFilter, setWsFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [lastWorkspace, setLastWorkspace] = useState('default');
  const { workspaces, refetch: refetchWorkspaces } = useWorkspaces();
  const credentials = useCredentialHealth();
  const { tasks, refetch } = useTasks(); // all tasks; filtering is client-side
  const ticker = useChangeTicker(tasks);

  // token-mode (remote) deployments: a 401 surfaces the sign-in gate. Inert in none-mode.
  const [authNeeded, setAuthNeeded] = useState(false);
  const [authReason, setAuthReason] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | null>(null);
  const createdTaskRef = useRef<{ key: string; uploaded: number } | null>(null);
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setEventStreamPaused(true);
      setAuthNeeded(true);
    });
  }, []);
  useEffect(() => { setEventStreamPaused(authNeeded); }, [authNeeded]);
  // board-wide display currency for every cost (USD until loaded; reloaded after a sign-in)
  useEffect(() => {
    if (authNeeded) return;
    api.getDisplayCurrency().then(setDisplayCurrencyState).catch(() => {});
  }, [authNeeded]);
  // A browser signed in with a SERVICE token reads fine but 403s on every human action
  // (approve, send back, edit). Check the stored token once and send it back to sign-in.
  useEffect(() => {
    if (!getToken()) return;
    api.whoami().then((who) => {
      if (who.kind !== 'service') return;
      setToken(null);
      setAuthReason(`This browser was signed in with the service token '${who.label ?? ''}', which cannot approve, send back or edit. ${USER_TOKEN_HINT}`);
      setAuthNeeded(true);
    }).catch(() => { /* unreachable board: the normal 401/error paths handle it */ });
  }, []);

  const multiWs = workspaces.length >= 2;
  const showBadges = multiWs && wsFilter === 'all'; // badge only in the all-workspaces view

  // the nav badge: everything waiting on the human in the current workspace filter
  const needCount = useMemo(() => needsYou(tasks.filter((t) => wsFilter === 'all' || t.workspace === wsFilter)).length, [tasks, wsFilter]);
  const needBadge = needCount > 0 ? <span className="af-ny-badge" aria-label={`${needCount} waiting`}>{needCount}</span> : null;

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: tasks.length };
    for (const w of workspaces) c[w.name] = tasks.filter((t) => t.workspace === w.name).length;
    return c;
  }, [tasks, workspaces]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) =>
      (wsFilter === 'all' || t.workspace === wsFilter) &&
      (!q || t.key.toLowerCase().includes(q) || t.title.toLowerCase().includes(q) || t.spec.toLowerCase().includes(q)));
  }, [tasks, wsFilter, query]);

  const moveTask = (key: string, to: Status) => {
    setActionError(null);
    const task = tasks.find((candidate) => candidate.key === key);
    const queueing = task !== undefined && task.status === 'backlog' && to === 'queued';
    const blocked = queueing ? queueBlockMessage(task) : null;
    if (blocked) { window.alert(`${blocked}. Edit the task; it is re-assessed automatically.`); return; }
    if (queueing && task.queueGate?.action === 'acknowledge' && task.intake) {
      const confirmed = window.confirm('Task Intelligence flagged this task. Queue it anyway?');
      if (!confirmed) return;
      api.setStatus(key, to, undefined, { expectedRevision: task.intake.assessment.sourceRevision })
        .then(refetch)
        .catch((e: unknown) => setActionError(e instanceof Error && e.message ? e.message : 'Could not move task.'));
      return;
    }
    const revision = task ? reviewCloseRevision(task, to) : undefined;
    api.setStatus(key, to, undefined, undefined, revision)
      .then(refetch)
      .catch((e: unknown) => setActionError(e instanceof Error && e.message ? e.message : 'Could not move task.'));
  };

  const openTask = (key: string) => { setSelectedKey(key); writeTaskHash(key); };
  const closeTask = () => { setSelectedKey(null); writeTaskHash(null); };

  // `#task=KEY` opens that task's drawer on load and on hashchange; an unknown key opens nothing.
  // Only a confirmed 404 drops the hash: a 401 keeps it so the sign-in reload retries the link,
  // and a transient failure keeps it so a reload can.
  useEffect(() => {
    let generation = 0;
    const follow = () => {
      const key = hashTaskKey();
      const mine = ++generation;
      if (!key) return;
      api.getTask(key)
        .then(() => { if (mine === generation) setSelectedKey(key); })
        .catch((e: unknown) => {
          if (mine !== generation) return;
          setSelectedKey(null); // the hash no longer names the open drawer
          if ((e as { status?: unknown }).status === 404) writeTaskHash(null);
        });
    };
    follow();
    window.addEventListener('hashchange', follow);
    return () => { generation++; window.removeEventListener('hashchange', follow); };
  }, []);

  const switchView = (v: View) => { setView(v); closeTask(); };
  const taskChrome = view === 'board' || view === 'list' || view === 'archive'; // search + New task



  return (
    <div id="app">
      <header className="af-header">
        <div className="af-brand">
          <Mark />
          <h1 className="af-title">AgentFactory<span className="dim"> · {view}</span></h1>
        </div>
        <span className="af-sep"></span>
        <div className="af-views">
          <button className={view === 'needs' ? 'on' : ''} title="Needs you" onClick={() => switchView('needs')}>{I.person({})}<span className="lbl">Needs you</span>{needBadge}</button>
          <button className={view === 'board' ? 'on' : ''} title="Board" onClick={() => switchView('board')}>{I.board({})}<span className="lbl">Board</span></button>
          <button className={view === 'list' ? 'on' : ''} title="List" onClick={() => switchView('list')}>{I.list({})}<span className="lbl">List</span></button>
          <button className={view === 'archive' ? 'on' : ''} title="Archive" onClick={() => switchView('archive')}>{I.folder({})}<span className="lbl">Archive</span></button>
          <button className={view === 'analytics' ? 'on' : ''} title="Analytics" onClick={() => switchView('analytics')}>{I.chart({})}<span className="lbl">Analytics</span></button>
          <button className={view === 'live' ? 'on' : ''} title="Live" onClick={() => switchView('live')}>{I.bot({})}<span className="lbl">Live</span></button>
          <button className={view === 'telemetry' ? 'on' : ''} title="Telemetry" onClick={() => switchView('telemetry')}>{I.clock({})}<span className="lbl">Telemetry</span></button>
        </div>
        <WorkspaceSwitcher
          workspaces={workspaces}
          value={wsFilter}
          counts={counts}
          onChange={setWsFilter}
          onNewWorkspace={() => { setEditWorkspace(null); setManagingWorkspaces(true); }}
          onEditWorkspace={(name) => { setEditWorkspace(name); setManagingWorkspaces(true); }}
        />
        <button className="af-mini af-hdr-act" title="Configure agent models and system prompts" aria-label="Agents" onClick={() => setManagingPrompts(true)}>
          {I.bot({ width: 14, height: 14 })}<span className="lbl">Agents</span>
        </button>
        <button className="af-mini af-hdr-act" title="Configure task intelligence" aria-label="Task Intelligence" onClick={() => setManagingIntake(true)}>
          {I.spark({ width: 14, height: 14 })}<span className="lbl">Task Intelligence</span>
        </button>
        {taskChrome && (
          <label className="af-search">
            {I.search({})}
            <input placeholder="Search tasks…" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
        )}

        <span className="af-spacer"></span>

        {view === 'board' && ticker && (
          <div className="af-ticker">
            <span className="ic">›</span><span>{ticker}</span>
          </div>
        )}

        {taskChrome && (
          <button className="af-btn-primary af-hdr-new" aria-label="New task" onClick={() => { createdTaskRef.current = null; setCreating(true); }}>
            {I.plus({ width: 15, height: 15 })}<span className="lbl">New task</span>
          </button>
        )}
      </header>

      <CredentialAlerts
        health={credentials.health}
        onCheck={credentials.check}
        onUpdatePat={(name) => { setEditWorkspace(name); setManagingWorkspaces(true); }}
      />

      {actionError && (
        <div className="af-err" role="alert" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 16px', gap: 12 }}>
          <span>{actionError}</span>
          <button className="af-mini" onClick={() => setActionError(null)}>Dismiss</button>
        </div>
      )}

      {view === 'board' && (
        <BoardView
          tasks={visible}
          onSelect={openTask}
          showWorkspaceBadges={showBadges}
          workspaces={workspaces}
          onMove={moveTask}
          onAddTask={() => { createdTaskRef.current = null; setCreating(true); }}
          onArchiveAll={() => {
            setActionError(null);
            api.archiveDone(wsFilter !== 'all' ? { workspace: wsFilter } : {})
              .then(refetch)
              .catch((e: unknown) => setActionError(e instanceof Error && e.message ? e.message : 'Could not archive completed tasks.'));
          }}
        />
      )}
      {view === 'needs' && <NeedsYouView tasks={tasks.filter((t) => wsFilter === 'all' || t.workspace === wsFilter)} multiWs={multiWs} onOpen={openTask} onChanged={refetch} />}
      {view === 'list' && <ListView tasks={visible} multiWs={multiWs} onOpen={openTask} onChanged={refetch} />}
      {view === 'archive' && <ArchiveView wsFilter={wsFilter} query={query} multiWs={multiWs} onOpen={openTask} />}
      {view === 'analytics' && <AnalyticsView ws={wsFilter} rangeDays={rangeDays} onRange={setRangeDays} onOpen={openTask} workspaces={workspaces} />}
      {view === 'live' && <LiveView onOpen={openTask} />}
      {view === 'telemetry' && <TelemetryView onOpen={openTask} />}

      {/* Bottom tab bar — shown only on phones (CSS); the header switcher hides there */}
      <nav className="af-tabbar" aria-label="Views">
        <button className={view === 'needs' ? 'on' : ''} onClick={() => switchView('needs')}>{I.person({})}<span>Needs you{needBadge}</span></button>
        <button className={view === 'board' ? 'on' : ''} onClick={() => switchView('board')}>{I.board({})}<span>Board</span></button>
        <button className={view === 'list' ? 'on' : ''} onClick={() => switchView('list')}>{I.list({})}<span>List</span></button>
        <button className={view === 'archive' ? 'on' : ''} onClick={() => switchView('archive')}>{I.folder({})}<span>Archive</span></button>
        <button className={view === 'analytics' ? 'on' : ''} onClick={() => switchView('analytics')}>{I.chart({})}<span>Analytics</span></button>
        <button className={view === 'live' ? 'on' : ''} onClick={() => switchView('live')}>{I.bot({})}<span>Live</span></button>
        <button className={view === 'telemetry' ? 'on' : ''} onClick={() => switchView('telemetry')}>{I.clock({})}<span>Telemetry</span></button>
      </nav>

      {selectedKey && (
        <DetailPanel
          taskKey={selectedKey}
          tasks={tasks}
          workspaces={workspaces.map((w) => w.name)}
          onOpenTask={openTask}
          onClose={closeTask}
          onChanged={refetch}
        />
      )}

      {creating && (
        <Modal ariaLabel="New task" onClose={() => { createdTaskRef.current = null; setCreating(false); }}>
          <TaskForm
            mode="create"
            workspaces={workspaces.map((w) => w.name)}
            initialWorkspace={wsFilter !== 'all' ? wsFilter : lastWorkspace}
            onSubmit={async (b, images) => {
              let created = createdTaskRef.current;
              if (!created) {
                const task = await api.createTask(b);
                created = { key: task.key, uploaded: 0 };
                createdTaskRef.current = created;
                if (b.workspace) setLastWorkspace(b.workspace);
                refetch();
              }
              for (let i = created.uploaded; i < images.length; i++) {
                await api.addAttachment(created.key, images[i]!);
                created.uploaded = i + 1;
              }
              createdTaskRef.current = null;
              setCreating(false);
              refetch();
            }}
            onCancel={() => { createdTaskRef.current = null; setCreating(false); }}
          />
        </Modal>
      )}

      {managingWorkspaces && (
        <WorkspacesModal
          workspaces={workspaces}
          focusWorkspace={editWorkspace}
          onCreated={refetchWorkspaces}
          onClose={() => { setManagingWorkspaces(false); setEditWorkspace(null); }}
          credentials={credentials.health}
          onCredentialCheck={credentials.check}
        />
      )}
      {managingIntake && <IntakeSettingsPanel workspaces={workspaces} onSaved={refetch} onClose={() => setManagingIntake(false)} />}

      {managingPrompts && <AgentPromptsModal onClose={() => setManagingPrompts(false)} />}

      {authNeeded && <TokenGate reason={authReason} />}
    </div>
  );
}
