import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { Status, Task } from './types.js';
import { STATUS_LABELS, reviewCloseRevision } from './status.js';
import { useTasks } from './useTasks.js';
import { useWorkspaces } from './useWorkspaces.js';
import { errorMessage, matchesTaskFilter } from './useQuery.js';
import { setEventStreamPaused } from './useEventStream.js';
import { api, getToken, setToken, setUnauthorizedHandler } from './api.js';
import { setDisplayCurrencyState } from './currency.js';
import { BoardView } from './views/BoardView.js';
import { needsYou } from './needsYou.js';
import { DetailPanel } from './components/DetailPanel.js';
import { ReviewStack } from './components/ReviewStack.js';
import { isDecision, isPhone } from './phone.js';
import { LazyBoundary, lazyView as lazy, readViewRecovery } from './components/LazyBoundary.js';
import { Modal } from './components/Modal.js';
import { TaskForm } from './components/TaskForm.js';
import { useWorkerHosts } from './useSupervisors.js';
import type { WorkspaceSection } from './components/WorkspaceSettings.js';
import { CredentialAlerts } from './components/CredentialAlerts.js';
import { QuotaStrip, useQuota } from './components/QuotaStrip.js';
import { useCredentialHealth } from './useCredentialHealth.js';
import { AgentPromptsModal } from './components/AgentPromptsModal.js';
import { WorkspaceSwitcher } from './components/WorkspaceSwitcher.js';
import { TokenGate, USER_TOKEN_HINT } from './components/TokenGate.js';
import { BuildVersion } from './components/BuildVersion.js';
import { IntakeSettingsPanel } from './components/IntakeSettingsPanel.js';
import { queueBlockMessage } from './queueGate.js';
import { Mark, I } from './icons.js';

// Every view but the board is loaded when it is first opened. Dialogs come with the page: they must answer at once.
const ListView = lazy(() => import('./views/ListView.js').then((m) => ({ default: m.ListView })));
const ArchiveView = lazy(() => import('./views/ArchiveView.js').then((m) => ({ default: m.ArchiveView })));
const AnalyticsView = lazy(() => import('./views/AnalyticsView.js').then((m) => ({ default: m.AnalyticsView })));
const LiveView = lazy(() => import('./views/LiveView.js').then((m) => ({ default: m.LiveView })));
const TelemetryView = lazy(() => import('./views/TelemetryView.js').then((m) => ({ default: m.TelemetryView })));
const NeedsYouView = lazy(() => import('./views/NeedsYouView.js').then((m) => ({ default: m.NeedsYouView })));
const WorkspacesView = lazy(() => import('./views/WorkspacesView.js').then((m) => ({ default: m.WorkspacesView })));

type View = 'needs' | 'board' | 'list' | 'archive' | 'analytics' | 'live' | 'telemetry' | 'workspaces';

const NAV_VIEWS: ReadonlyArray<{ id: View; label: string; icon: () => ReactElement }> = [
  { id: 'needs', label: 'Needs you', icon: () => I.person({}) },
  { id: 'board', label: 'Board', icon: () => I.board({}) },
  { id: 'list', label: 'List', icon: () => I.list({}) },
  { id: 'archive', label: 'Archive', icon: () => I.folder({}) },
  { id: 'analytics', label: 'Analytics', icon: () => I.chart({}) },
  { id: 'live', label: 'Live', icon: () => I.bot({}) },
  { id: 'telemetry', label: 'Telemetry', icon: () => I.clock({}) },
];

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

/** The workspace a `#workspace=NAME` link names ('' for `#workspaces`), or null when the hash is not a workspace link. */
function hashWorkspace(): string | null {
  const h = window.location.hash;
  if (h === '#workspaces') return '';
  const m = /^#workspace=(.+)$/.exec(h);
  if (!m) return null;
  try { return decodeURIComponent(m[1]!); } catch { return null; }
}

/** Mirror the workspace settings page into the URL (null = leave it) without adding history entries. */
function writeWorkspaceHash(name: string | null | undefined): void {
  const { pathname, search, hash } = window.location;
  const next = name === undefined ? '' : name === null ? '#workspaces' : `#workspace=${encodeURIComponent(name)}`;
  if (name === undefined && !hash.startsWith('#workspace')) return;
  if (hash !== next) window.history.replaceState(window.history.state, '', `${pathname}${search}${next}`);
}

/** Mirror the open drawer into the URL without adding history entries or firing hashchange. */
function writeTaskHash(key: string | null): void {
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, '', key ? `${pathname}${search}#task=${key}` : `${pathname}${search}`);
}

const queryTaskKey = () => new URLSearchParams(window.location.search).get('task');

export function App() {
  const [recovered] = useState(readViewRecovery);
  const [view, setView] = useState<View>(() => (hashWorkspace() !== null ? 'workspaces' : recovered && (recovered.view === 'workspaces' || NAV_VIEWS.some((v) => v.id === recovered.view)) ? (recovered.view as View) : 'board'));
  // the Workspaces page: which workspace it shows, the section to scroll to, and whether it is creating one
  const [wsPage, setWsPage] = useState<{ selected: string | null; section: WorkspaceSection | null; creating: boolean }>(
    () => ({ selected: hashWorkspace() || null, section: null, creating: false }),
  );
  const [wsDirty, setWsDirty] = useState(false);
  const [wsSwitchBlocked, setWsSwitchBlocked] = useState(false);
  const [rangeDays, setRangeDays] = useState<number | null>(7);
  // on a phone the task is read first (below), to know which of the two screens it opens
  const [selectedKey, setSelectedKey] = useState<string | null>(() => (isPhone() ? null : queryTaskKey()));
  const [signInHeld, setSignInHeld] = useState(false);
  const [asDecision, setAsDecision] = useState(false); // chosen when a task is opened, so it does not change under a person who is typing
  const [creating, setCreating] = useState(false);
  const workerHosts = useWorkerHosts(creating);
  const [managingPrompts, setManagingPrompts] = useState(false); // global agent system-prompt editor
  const [managingIntake, setManagingIntake] = useState(false);
  const [wsFilter, setWsFilter] = useState(() => recovered?.wsFilter ?? 'all');
  const [query, setQuery] = useState('');
  const [lastWorkspace, setLastWorkspace] = useState('default');
  // The tasks before the workspaces: requests go out in this order, and on a fresh server the first workspaces
  // answer starts dozens of git processes, which holds its event loop for most of a second on Windows. A task
  // list asked for after it waits that long.
  const { tasks, refetch } = useTasks(); // all tasks; filtering is client-side
  const { workspaces, refetch: refetchWorkspaces } = useWorkspaces();
  const credentials = useCredentialHealth();
  const quota = useQuota();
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

  const visible = useMemo(
    () => tasks.filter((t) => matchesTaskFilter(t, wsFilter, query)),
    [tasks, wsFilter, query],
  );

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
        .catch((e: unknown) => setActionError(errorMessage(e, 'Could not move task.')));
      return;
    }
    const revision = task ? reviewCloseRevision(task, to) : undefined;
    api.setStatus(key, to, undefined, undefined, revision)
      .then(refetch)
      .catch((e: unknown) => setActionError(errorMessage(e, 'Could not move task.')));
  };

  const lookup = useRef(0); // the latest link being looked up; opening a task by hand outdates it
  const openTask = (key: string) => {
    lookup.current++;
    const task = tasks.find((t) => t.key === key);
    setAsDecision(isPhone() && !!task && isDecision(task));
    setSelectedKey(key);
    writeTaskHash(key);
  };
  // closing a drawer opened over the Workspaces page puts that page's link back
  const closeTask = () => {
    setSelectedKey(null);
    writeTaskHash(null);
    if (view === 'workspaces') writeWorkspaceHash(wsPage.creating ? null : wsPage.selected);
  };

  // `#task=KEY` opens that task's drawer on load and on hashchange; an unknown key opens nothing.
  // Only a confirmed 404 drops the hash: a 401 keeps it so the sign-in reload retries the link,
  // and a transient failure keeps it so a reload can.
  useEffect(() => {
    const follow = (linked?: string | null) => {
      const key = hashTaskKey() ?? linked;
      const mine = ++lookup.current;
      if (!key) return;
      api.getTask(key)
        .then((task) => { if (mine === lookup.current) { setAsDecision(isPhone() && isDecision(task)); setSelectedKey(key); } })
        .catch((e: unknown) => {
          if (mine !== lookup.current) return;
          setSelectedKey(null); // the hash no longer names the open drawer
          if ((e as { status?: unknown }).status === 404) writeTaskHash(null);
        });
    };
    const onHash = () => follow();
    follow(isPhone() ? queryTaskKey() : null);
    window.addEventListener('hashchange', onHash);
    return () => { lookup.current++; window.removeEventListener('hashchange', onHash); };
  }, []);

  // unsaved workspace settings hold the page: leaving or switching is refused until they are saved or discarded
  const switchView = (v: View) => {
    if (view === 'workspaces' && v !== 'workspaces' && wsDirty) { setWsSwitchBlocked(true); return; }
    setView(v);
    closeTask();
  };
  const openWorkspaces = (target: { selected?: string | null; section?: WorkspaceSection; creating?: boolean }) => {
    const selected = target.selected === undefined ? wsPage.selected : target.selected;
    const creating = target.creating ?? false;
    // the page shows the first workspace (by name) when none is selected
    const shown = (name: string | null) => name ?? [...workspaces].map((w) => w.name).sort((a, b) => a.localeCompare(b))[0] ?? null;
    if (view === 'workspaces' && wsDirty && (creating || shown(selected) !== shown(wsPage.selected))) { setWsSwitchBlocked(true); return; }
    setSelectedKey(null);
    // also when nothing changes: the effect below only writes the link when the page's state does
    writeWorkspaceHash(creating ? null : selected);
    setView('workspaces');
    setWsPage({ selected, section: target.section ?? null, creating });
  };
  // `#workspace=NAME` (or `#workspaces`) typed or linked while the board is open opens the page too
  const openWorkspacesRef = useRef(openWorkspaces);
  openWorkspacesRef.current = openWorkspaces;
  useEffect(() => {
    const follow = () => {
      const name = hashWorkspace();
      if (name !== null) openWorkspacesRef.current({ selected: name || null });
    };
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  const onWsDirtyChange = useCallback((dirty: boolean) => { setWsDirty(dirty); if (!dirty) setWsSwitchBlocked(false); }, []);
  useEffect(() => {
    if (view === 'workspaces') writeWorkspaceHash(wsPage.creating ? null : wsPage.selected);
    else writeWorkspaceHash(undefined);
  }, [view, wsPage.selected, wsPage.creating]);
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
          {NAV_VIEWS.map((v) => (
            <button key={v.id} className={view === v.id ? 'on' : ''} title={v.label} onClick={() => switchView(v.id)}>
              {v.icon()}<span className="lbl">{v.label}</span>{v.id === 'needs' && needBadge}
            </button>
          ))}
        </div>
        <WorkspaceSwitcher
          workspaces={workspaces}
          value={wsFilter}
          counts={counts}
          credentials={credentials.health}
          onChange={setWsFilter}
          onNewWorkspace={() => openWorkspaces({ creating: true })}
          onOpenSettings={(name) => openWorkspaces({ selected: name })}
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
      <QuotaStrip data={quota} />

      <CredentialAlerts
        health={credentials.health}
        onCheck={credentials.check}
        onUpdatePat={(name) => openWorkspaces({ selected: name, section: 'access' })}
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
          quotaWaits={quota?.waits}
          onMove={moveTask}
          onAddTask={() => { createdTaskRef.current = null; setCreating(true); }}
          onArchiveAll={() => {
            setActionError(null);
            api.archiveDone(wsFilter !== 'all' ? { workspace: wsFilter } : {})
              .then(refetch)
              .catch((e: unknown) => setActionError(errorMessage(e, 'Could not archive completed tasks.')));
          }}
        />
      )}
      <LazyBoundary content={view} wsFilter={wsFilter} recoveredView={recovered?.view ?? null} busy={() => !!(selectedKey || creating || managingPrompts || managingIntake || wsDirty || authNeeded)}>
        {view === 'needs' && <NeedsYouView tasks={tasks.filter((t) => wsFilter === 'all' || t.workspace === wsFilter)} multiWs={multiWs} onOpen={openTask} onChanged={refetch} />}
        {view === 'list' && <ListView tasks={visible} multiWs={multiWs} onOpen={openTask} onChanged={refetch} />}
        {view === 'archive' && <ArchiveView wsFilter={wsFilter} query={query} multiWs={multiWs} onOpen={openTask} />}
        {view === 'analytics' && <AnalyticsView ws={wsFilter} rangeDays={rangeDays} onRange={setRangeDays} onOpen={openTask} workspaces={workspaces} />}
        {view === 'live' && <LiveView onOpen={openTask} />}
        {view === 'telemetry' && <TelemetryView onOpen={openTask} />}
        {view === 'workspaces' && (
          <WorkspacesView
            workspaces={workspaces}
            counts={counts}
            credentials={credentials.health}
            onCredentialCheck={credentials.check}
            selected={wsPage.selected}
            section={wsPage.section}
            creating={wsPage.creating}
            switchBlocked={wsSwitchBlocked}
            onSelect={(name) => openWorkspaces({ selected: name })}
            onCreate={() => openWorkspaces({ creating: true })}
            onCancelCreate={() => setWsPage((p) => ({ ...p, creating: false }))}
            // tasks too: Automation saves the intake settings, which the change signal does not cover
            onWorkspacesChanged={() => { refetchWorkspaces(); refetch(); }}
            onDirtyChange={onWsDirtyChange}
            onBack={() => switchView('board')}
          />
        )}
      </LazyBoundary>

      <BuildVersion />

      {/* Bottom tab bar — shown only on phones (CSS); the header switcher hides there */}
      <nav className="af-tabbar" aria-label="Views">
        {NAV_VIEWS.map((v) => (
          <button key={v.id} className={view === v.id ? 'on' : ''} onClick={() => switchView(v.id)}>
            {v.icon()}<span>{v.label}{v.id === 'needs' && needBadge}</span>
          </button>
        ))}
      </nav>

      {selectedKey && asDecision && (
        <ReviewStack
          key={selectedKey}
          taskKey={selectedKey}
          status={tasks.find((t) => t.key === selectedKey)?.status}
          onClose={closeTask}
          onFull={() => setAsDecision(false)}
          onChanged={refetch}
          onHoldSignIn={setSignInHeld}
        />
      )}
      {selectedKey && !asDecision && (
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
            hosts={workerHosts}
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

      {managingIntake && <IntakeSettingsPanel workspaces={workspaces} onSaved={refetch} onClose={() => setManagingIntake(false)} />}

      {managingPrompts && <AgentPromptsModal onClose={() => setManagingPrompts(false)} />}

      {authNeeded && !signInHeld && <TokenGate reason={authReason} />}
    </div>
  );
}
