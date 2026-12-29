import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const viewState = vi.hoisted(() => ({
  list: 'missing' as 'missing' | 'ok',
}));

// Each mocked view has one clear failure mode so Vitest's module cache never leaks across tests:
// - AnalyticsView & LiveView: always missing (simulate stale hashes after an update)
// - ArchiveView: loads cleanly, then throws while drawing (render crash)
// - ListView: missing on first load, then available after simulated reload
vi.mock('../../client/src/views/AnalyticsView.js', () => {
  throw new Error('Failed to fetch dynamically imported module');
});
vi.mock('../../client/src/views/LiveView.js', () => {
  throw new Error('Failed to fetch dynamically imported module');
});
vi.mock('../../client/src/views/ArchiveView.js', () => ({
  ArchiveView: () => { throw new Error('render crash'); },
}));
vi.mock('../../client/src/components/Markdown.js', () => {
  throw new Error('Failed to fetch dynamically imported module');
});
vi.mock('../../client/src/views/ListView.js', () => {
  if (viewState.list === 'missing') throw new Error('Failed to fetch dynamically imported module');
  return {
    ListView: ({ tasks }: { tasks: Array<{ key: string; workspace: string }> }) => (
      <div>List ready · {tasks.map((t) => `${t.key}:${t.workspace}`).join(',')}</div>
    ),
  };
});

import { App } from '../../client/src/App.js';
import { LazyBoundary, lazyView } from '../../client/src/components/LazyBoundary.js';

const memoryStorage = (): Storage => {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; }, clear: () => m.clear(), key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); },
  };
};

function setupEnv(opts: { health?: () => Promise<Response>; page?: () => Promise<Response>; workspacesFail?: boolean } = {}) {
  const reload = vi.fn();
  vi.stubGlobal('location', { ...window.location, reload });
  vi.stubGlobal('localStorage', memoryStorage());
  globalThis.EventSource = vi.fn().mockImplementation(() => ({
    addEventListener: vi.fn(),
    close: vi.fn(),
  })) as unknown as typeof EventSource;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/') return opts.page ? opts.page() : new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    if (url === '/health') return opts.health ? opts.health() : new Response('{"ok":true}', { status: 200 });
    if (url === '/api/quota') return new Response('{"engines":[],"alertAt":[80,95],"entries":[]}', { status: 200 });
    if (url === '/api/tasks/AF-1') {
      return new Response(JSON.stringify({
        id: 1, key: 'AF-1', title: 'Alpha task', status: 'backlog', stage: 'implementation', kind: 'code', branch: null, plan: null,
        spec: '## Plain spec\nKeep this readable after an update.', acceptanceCriteria: 'Stays visible', resultSummary: null,
        seq: 1, workspace: 'alpha', repoPath: '.', unmetDependencyCount: 0, claimedBy: null, claimedAt: null, archivedAt: null,
        aiReview: null, failure: null, delivery: null, originalSpec: null, originalAcceptanceCriteria: null, policy: null, verifyCommand: null,
        hasVisualization: false, visualizationGeneratedAt: null, createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
        activity: [], links: [], attachments: [], dependencies: [], dependents: [],
        metrics: { queueMin: 0, workMin: 0, reviewMin: 0, blockedMin: 0, deliveringMin: 0, rounds: 0, reopened: false, claimCount: 0, doneAt: null, model: null, tokensIn: null, tokensOut: null, costUsd: null },
      }), { status: 200 });
    }
    if (url === '/api/tasks/AF-1/transcript') return new Response('{"state":"none","engine":null,"attempt":null,"bytes":null,"blocks":[]}', { status: 200 });
    if (url.startsWith('/api/attention')) return new Response('{"occurrences":[],"outbox":[]}', { status: 200 });
    if (url === '/api/tasks') {
      return new Response(JSON.stringify([
        { id: 1, key: 'AF-1', title: 'Alpha task', status: 'backlog', stage: 'implementation', kind: 'code', branch: null, plan: null, spec: '', acceptanceCriteria: '', resultSummary: null, seq: 1, workspace: 'alpha', repoPath: '.', unmetDependencyCount: 0, claimedBy: null, claimedAt: null, archivedAt: null, aiReview: null, failure: null, delivery: null, createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z' },
        { id: 2, key: 'AF-2', title: 'Beta task', status: 'review', stage: 'implementation', kind: 'code', branch: null, plan: null, spec: '', acceptanceCriteria: '', resultSummary: null, seq: 2, workspace: 'beta', repoPath: '.', unmetDependencyCount: 0, claimedBy: null, claimedAt: null, archivedAt: null, aiReview: null, failure: null, delivery: null, createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z' },
      ]), { status: 200 });
    }
    if (url === '/api/workspaces') {
      if (opts.workspacesFail) return new Response('500', { status: 500 });
      return new Response(JSON.stringify([
        { id: 1, name: 'alpha', repoPath: '.', policy: null, verifyCommand: null, hasPat: false, promptOverrides: {}, createdAt: '2024-01-01T00:00:00Z' },
        { id: 2, name: 'beta', repoPath: '.', policy: null, verifyCommand: null, hasPat: false, promptOverrides: {}, createdAt: '2024-01-01T00:00:00Z' },
      ]), { status: 200 });
    }
    if (url === '/api/build') return new Response('{"version":"0.0.0"}', { status: 200 });
    if (url === '/api/display-currency') return new Response('{"currency":"USD","usdToDkk":null}', { status: 200 });
    return new Response('[]', { status: 200 });
  }) as unknown as typeof fetch;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  return { reload };
}

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  viewState.list = 'missing';
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('lazy view recovery after an update', () => {
  it('reloads once when a view chunk is missing, opens it with the same workspace filter, and forgets the guard once loaded', async () => {
    const { reload } = setupEnv();
    const user = userEvent.setup();
    const first = render(<App />);

    // Pick workspace 'beta' before clicking List
    await user.click(await screen.findByLabelText('Workspace filter'));
    await user.click(within(screen.getByRole('menu')).getByText('beta'));

    await user.click(screen.getAllByRole('button', { name: 'List' })[0]!);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));

    // Simulate reload onto the new build where ListView now loads (build version unknown / 0.0.0)
    first.unmount();
    reload.mockClear();
    viewState.list = 'ok';
    const second = render(<App />);
    expect(await screen.findByText('List ready · AF-2:beta')).toBeInTheDocument();

    // After the view has loaded, the once-guard is forgotten so a later update reloads again
    await user.click(screen.getAllByRole('button', { name: 'Live' })[0]!);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(JSON.parse(sessionStorage.getItem('af_view_reload')!)).toEqual({ view: 'live', wsFilter: 'beta' });
    second.unmount();
  });

  it('does not loop when the view still fails after the one reload, and leaves the rest of the board working', async () => {
    const { reload } = setupEnv();
    const user = userEvent.setup();
    const first = render(<App />);
    await user.click(screen.getAllByRole('button', { name: 'Analytics' })[0]!);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));

    // Reloaded page: AnalyticsView STILL fails -> no second reload, notice with button stays
    first.unmount();
    reload.mockClear();
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(reload).not.toHaveBeenCalled();

    // Switching to Board works, and returning to the still-broken Analytics still does not loop
    await user.click(screen.getAllByRole('button', { name: 'Board' })[0]!);
    expect(await screen.findByPlaceholderText('Search tasks…')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(screen.getAllByRole('button', { name: 'Analytics' })[0]!);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    await new Promise((r) => setTimeout(r, 50));
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not reload when a view loads fine and crashes while drawing', async () => {
    const { reload } = setupEnv();
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getAllByRole('button', { name: 'Archive' })[0]!);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    await new Promise((r) => setTimeout(r, 50));
    expect(reload).not.toHaveBeenCalled();
  });

  it('never reloads with an open form/dialog, open task (incl. phone ReviewStack), unsaved workspace changes, or typed text outside search — but allows reload with search text', async () => {
    const { reload } = setupEnv();

    // 1. Open New task form modal blocks auto-reload
    const user = userEvent.setup();
    const app = render(<App />);
    await user.click(screen.getByRole('button', { name: 'New task' }));
    expect(screen.getByRole('dialog', { name: 'New task' })).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Analytics' })[0]!);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    await new Promise((r) => setTimeout(r, 50));
    expect(reload).not.toHaveBeenCalled();
    app.unmount();

    // 2. Non-search textarea with typed text blocks auto-reload
    const Broken = lazyView(() => Promise.reject(new Error('missing chunk')));
    const withTextarea = render(
      <div>
        <textarea defaultValue="draft reply" />
        <LazyBoundary content="analytics"><Broken /></LazyBoundary>
      </div>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    await new Promise((r) => setTimeout(r, 50));
    expect(reload).not.toHaveBeenCalled();
    withTextarea.unmount();

    // 3. Open dialog (DetailPanel / phone ReviewStack) or busy flag (wsDirty / open task) blocks auto-reload
    const Broken2 = lazyView(() => Promise.reject(new Error('missing chunk')));
    const withDialog = render(
      <div>
        <div role="dialog" aria-label="Decision" />
        <LazyBoundary content="analytics"><Broken2 /></LazyBoundary>
      </div>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    await new Promise((r) => setTimeout(r, 50));
    expect(reload).not.toHaveBeenCalled();
    withDialog.unmount();

    const Broken3 = lazyView(() => Promise.reject(new Error('missing chunk')));
    const withBusy = render(<LazyBoundary content="analytics" busy={() => true}><Broken3 /></LazyBoundary>);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    await new Promise((r) => setTimeout(r, 50));
    expect(reload).not.toHaveBeenCalled();
    withBusy.unmount();

    // 4. Text ONLY in the header search input (.af-search) does NOT block auto-reload
    const Broken4 = lazyView(() => Promise.reject(new Error('missing chunk')));
    render(
      <div>
        <label className="af-search"><input defaultValue="AF-12" /></label>
        <LazyBoundary content="analytics"><Broken4 /></LazyBoundary>
      </div>,
    );
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('does not auto-reload when sessionStorage is unavailable', async () => {
    const { reload } = setupEnv();
    const brokenStorage: Storage = {
      length: 0, clear: () => {}, key: () => null, getItem: () => null, removeItem: () => {},
      setItem: () => { throw new Error('SecurityError'); },
    };
    vi.stubGlobal('sessionStorage', brokenStorage);
    const Broken = lazyView(() => Promise.reject(new Error('missing chunk')));
    render(<LazyBoundary content="analytics"><Broken /></LazyBoundary>);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    await new Promise((r) => setTimeout(r, 50));
    expect(reload).not.toHaveBeenCalled();
  });

  it('keeps the notice when the board is away and retries once it answers (loads same build, or reloads on new build)', async () => {
    vi.useFakeTimers();
    let boardDown = true;
    const { reload } = setupEnv({
      health: () => (boardDown ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(new Response('{"ok":true}', { status: 200 }))),
    });

    // Case A: board comes back with the same build -> view loads without reloading
    let failChunk = true;
    const View = lazyView(() => (failChunk ? Promise.reject(new Error('network')) : Promise.resolve({ default: () => <div>Recovered view</div> })));
    const first = render(<LazyBoundary content="analytics"><View /></LazyBoundary>);

    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    expect(reload).not.toHaveBeenCalled();

    // Still down after 30 s: never reloads into an empty page
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeInTheDocument();

    // Board answers again with the same build -> retries and shows the view
    boardDown = false;
    failChunk = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByText('Recovered view')).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
    first.unmount();

    // Case B: board comes back with a NEW build (old chunk 404s) -> retries, sees board up, reloads once
    boardDown = true;
    const MissingAfterRestart = lazyView(() => Promise.reject(new Error('404')));
    render(<LazyBoundary content="analytics" wsFilter="alpha"><MissingAfterRestart /></LazyBoundary>);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(reload).not.toHaveBeenCalled();

    boardDown = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem('af_view_reload')!)).toEqual({ view: 'analytics', wsFilter: 'alpha' });
  });

  it('gives one reload when the same missing file is asked twice quickly, and ends in the view clicked last when switching meanwhile', async () => {
    const resolvers: Array<() => void> = [];
    const { reload } = setupEnv({
      health: () => new Promise<Response>((resolve) => {
        resolvers.push(() => resolve(new Response('{"ok":true}', { status: 200 })));
      }),
    });

    // 1. Same missing file asked twice quickly (Analytics -> Board -> Analytics before /health answers)
    const app1 = render(<App />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Analytics' })[0]!);
    await waitFor(() => expect(resolvers.length).toBe(1));
    fireEvent.click(screen.getAllByRole('button', { name: 'Board' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: 'Analytics' })[0]!);
    await waitFor(() => expect(resolvers.length).toBe(2));

    // Resolve both /health probes -> only ONE reload happens
    await act(async () => { resolvers.splice(0).forEach((r) => r()); await Promise.resolve(); });
    expect(reload).toHaveBeenCalledTimes(1);
    app1.unmount();

    // 2. Person clicks Analytics, then clicks Live while /health is still in flight -> reloads into Live (clicked last)
    reload.mockClear();
    sessionStorage.clear();
    const app2 = render(<App />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Analytics' })[0]!);
    await waitFor(() => expect(resolvers.length).toBe(1));
    fireEvent.click(screen.getAllByRole('button', { name: 'Live' })[0]!);
    await waitFor(() => expect(resolvers.length).toBe(2));

    await act(async () => { resolvers.splice(0).forEach((r) => r()); await Promise.resolve(); });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem('af_view_reload')!)).toEqual({ view: 'live', wsFilter: 'all' });
    app2.unmount();
  });

  it('does not reload during an in-place build when /health is 200 but / is 404 or non-HTML, and retries once / serves HTML', async () => {
    vi.useFakeTimers();
    let pageStatus = 404;
    let pageType = 'text/plain';
    const { reload } = setupEnv({
      page: () => Promise.resolve(new Response(pageStatus === 200 ? '<!doctype html>' : 'Not Found', {
        status: pageStatus,
        headers: { 'content-type': pageType },
      })),
    });

    const Broken = lazyView(() => Promise.reject(new Error('404')));
    render(<LazyBoundary content="analytics" wsFilter="beta"><Broken /></LazyBoundary>);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    expect(reload).not.toHaveBeenCalled();

    // Still 200 non-HTML -> still must not reload
    pageStatus = 200;
    pageType = 'text/plain';
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(reload).not.toHaveBeenCalled();

    // Once / serves 200 text/html again, recovery retries and reloads once
    pageType = 'text/html; charset=utf-8';
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('keeps showing the restored workspace filter name when /api/workspaces fails after reload', async () => {
    setupEnv({ workspacesFail: true });
    sessionStorage.setItem('af_view_reload', JSON.stringify({ view: 'list', wsFilter: 'beta' }));
    viewState.list = 'ok';
    render(<App />);
    expect(await screen.findByText('List ready · AF-2:beta')).toBeInTheDocument();
    const btn = screen.getByLabelText('Workspace filter');
    expect(btn).toHaveTextContent('beta');
    expect(btn).not.toHaveTextContent('All workspaces');
  });

  it('keeps plain text and the board intact with no reload when opening a task whose Markdown chunk is missing after an update', async () => {
    const { reload } = setupEnv();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByText('Alpha task'));
    expect(await screen.findByRole('dialog', { name: /AF-1: Alpha task/ })).toBeInTheDocument();
    expect(await screen.findByText(/Keep this readable after an update/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByRole('heading', { name: /AgentFactory/ })).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });
});
