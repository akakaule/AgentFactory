import { afterEach, describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { act, configure, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../client/src/App.js';
// The task panel loads this on demand; loaded with the file, no test pays for it within its time limit.
import '../../client/src/components/Markdown.js';

const storedToken = vi.hoisted(() => ({ value: null as string | null }));
const refused = vi.hoisted(() => ({ handler: () => {} }));

// Mock must be at module level, hoisted by vitest
vi.mock('../../client/src/api.js', () => ({
  api: {
    getQuota: vi.fn().mockResolvedValue({ engines: [], alertAt: [80, 95], entries: [] }),
    listTasks: vi.fn().mockResolvedValue([]),
    getTask: vi.fn().mockResolvedValue({
      id: 1, key: 'AF-1', title: 'Test task', status: 'backlog', stage: 'implementation',
      kind: 'code', branch: null, plan: null,
      spec: 'spec', acceptanceCriteria: 'ac', resultSummary: null,
      seq: 1, workspace: 'default', repoPath: '.',
      unmetDependencyCount: 0, claimedBy: null, claimedAt: null, archivedAt: null,
      aiReview: null, failure: null, delivery: null,
      originalSpec: null, originalAcceptanceCriteria: null, policy: null, verifyCommand: null,
      hasVisualization: false, visualizationGeneratedAt: null,
      createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
      activity: [], links: [], attachments: [], dependencies: [], dependents: [],
      metrics: {
        queueMin: 0, workMin: 0, reviewMin: 0, blockedMin: 0, deliveringMin: 0, rounds: 0,
        reopened: false, claimCount: 0, doneAt: null, model: null,
        tokensIn: null, tokensOut: null, costUsd: null,
      },
    }),
    getTranscript: vi.fn().mockResolvedValue({ state: 'none', engine: null, attempt: null, bytes: null, blocks: [] }),
    createTask: vi.fn().mockResolvedValue({}),
    updateTask: vi.fn().mockResolvedValue({}),
    addTaskDependency: vi.fn().mockResolvedValue({}),
    removeTaskDependency: vi.fn().mockResolvedValue({}),
    reassign: vi.fn().mockResolvedValue({}),
    approve: vi.fn().mockResolvedValue({}),
    requestChanges: vi.fn().mockResolvedValue({}),
    getLook: vi.fn(),
    addComment: vi.fn().mockResolvedValue({}),
    listWorkspaces: vi.fn(),
    createWorkspace: vi.fn().mockResolvedValue({}),
    updateWorkspace: vi.fn().mockResolvedValue({}),
    getAgentModels: vi.fn().mockResolvedValue({ settings: { global: {}, workspaces: {} }, defaults: {}, catalog: [] }),
    getIntakeSettings: vi.fn().mockRejectedValue(new Error('not needed here')),
    getDisplayCurrency: vi.fn().mockResolvedValue({ currency: 'USD', usdToDkk: null }),
    getAnalytics: vi.fn().mockResolvedValue({ tasks: [], stranded: [] }),
    getSpend: vi.fn().mockResolvedValue({ month: '2026-10', dataUpTo: null, rows: [] }),
    getCredentialHealth: vi.fn().mockResolvedValue([]),
    checkCredential: vi.fn().mockResolvedValue({ credential: null }),
    whoami: vi.fn().mockResolvedValue({ kind: 'user', userId: 1 }),
    listAgents: vi.fn().mockResolvedValue([]), listSupervisors: vi.fn().mockResolvedValue([]),
    getAttention: vi.fn().mockResolvedValue({ occurrences: [], outbox: [] }),
    getBuild: vi.fn().mockResolvedValue({ version: '0.3.0-2-gabc1234' }),
  },
  eventsUrl: () => '/events',
  setUnauthorizedHandler: (handler: () => void) => { refused.handler = handler; },
  getToken: () => storedToken.value,
  setToken: (t: string | null) => { storedToken.value = t; },
}));

import { api } from '../../client/src/api.js';

const ws = (id: number, name: string, repoPath: string) =>
  ({
    id, name, repoPath, policy: null, verifyCommand: null, hasPat: false, promptOverrides: {},
    createdAt: '2024-01-01T00:00:00Z',
  });

// The first findBy* for a view also waits for vitest to compile that view's module, which takes seconds on a busy
// machine. It is waiting time only: the lazy import really runs.
vi.setConfig({ testTimeout: 20_000 });
beforeAll(() => { configure({ asyncUtilTimeout: 10_000 }); });
afterAll(() => { configure({ asyncUtilTimeout: 1000 }); });

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  vi.mocked(api.listTasks).mockResolvedValue([]);
  vi.mocked(api.listWorkspaces).mockResolvedValue([ws(1, 'default', '.')]);
  vi.mocked(api.getSpend).mockResolvedValue({ month: '2026-10', dataUpTo: null, rows: [] });
  vi.mocked(api.getCredentialHealth).mockResolvedValue([]);
  // Set up no-op EventSource for App (uses useTasks → useEventStream)
  globalThis.EventSource = vi.fn().mockImplementation(() => ({
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    close: vi.fn(),
    get onerror() { return null; },
    set onerror(_fn: unknown) {},
  })) as unknown as typeof EventSource;
});

describe('App', () => {
  describe('keeps the focus in the dialog on top', { timeout: 15_000 }, () => {
    let base: Awaited<ReturnType<typeof api.getTask>>;
    let load!: () => void; // AF-1 loads until it is told to answer
    beforeEach(async () => {
      base = await api.getTask('AF-1');
      const now = new Date().toISOString();
      vi.mocked(api.reassign).mockClear();
      vi.mocked(api.listAgents).mockResolvedValue([{
        agentSessionId: 12, key: 'AF-12', title: 'Build the thing', status: 'in_progress', workspace: 'default', stage: 'implementation',
        label: 'worker-1', host: null, phase: 'running build', phaseAt: now, recent: [], tokensIn: null, tokensOut: null, startedAt: now, heartbeatAt: now,
      }] as unknown as Awaited<ReturnType<typeof api.listAgents>>);
      vi.mocked(api.getTask).mockImplementation((key: string) => key === 'AF-12'
        ? Promise.resolve({ ...base, key, title: 'Build the thing', dependencies: [{ key: 'AF-1', title: 'First things first', status: 'queued', workspace: 'default' }] } as unknown as typeof base)
        : new Promise((resolve) => { load = () => resolve({ ...base, title: 'First things first' }); }));
    });
    afterEach(() => {
      vi.mocked(api.getTask).mockReset().mockResolvedValue(base);
      vi.mocked(api.listAgents).mockReset().mockResolvedValue([]);
    });

    const station = () => screen.findByRole('button', { name: /AF-12, Build the thing/ });
    const line = () => screen.queryByRole('dialog', { name: 'Assembly line' });
    const openLine = async (user: ReturnType<typeof userEvent.setup>) => {
      render(<App />);
      await user.click(screen.getAllByRole('button', { name: 'Live' })[0]!);
      await user.click(await screen.findByRole('button', { name: 'Assembly line' }));
      await station();
    };
    /** From the open AF-12 to AF-1, by keyboard: the button goes away while AF-1 loads. */
    const followDependency = async (user: ReturnType<typeof userEvent.setup>) => {
      (await screen.findByRole('button', { name: /First things first/ })).focus();
      await user.keyboard('{Enter}');
      expect(document.body).toHaveFocus();
      await act(async () => load());
      return screen.getByRole('dialog', { name: /AF-1: First things first/ });
    };
    /** Once around the dialog with Tab, and back over its start with Shift+Tab. */
    const tabStaysIn = async (user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) => {
      const around = dialog.querySelectorAll('a[href], button, input, select, textarea').length + 2;
      for (let i = 0; i < around + 4; i++) {
        await user.tab({ shift: i >= around });
        expect(dialog, `step ${i}`).toContainElement(document.activeElement as HTMLElement);
      }
    };

    it('when a task opened from the board loses its focused control', async () => {
      vi.mocked(api.listTasks).mockResolvedValue([{ ...base, key: 'AF-12', title: 'Build the thing' }] as unknown as Awaited<ReturnType<typeof api.listTasks>>);
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByText('Build the thing'));
      await tabStaysIn(user, await followDependency(user));
    });

    it('when a task is opened from the expanded assembly line, which it leaves', async () => {
      const user = userEvent.setup();
      await openLine(user);
      await user.click(screen.getByRole('button', { name: 'Expand view' }));
      expect(line()).toBeVisible();
      (await station()).focus();
      await user.keyboard('{Enter}');
      expect(line()).toBeNull();
      await tabStaysIn(user, await followDependency(user));
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(await station()).toHaveFocus();
    });

    it('when a link opens a task over the expanded assembly line with an armed reassign', async () => {
      const user = userEvent.setup();
      await openLine(user);
      await user.click(screen.getByRole('button', { name: 'Expand view' }));
      await user.click(screen.getByRole('button', { name: 'Reassign AF-12' }));
      act(() => { window.location.hash = '#task=AF-12'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
      await screen.findByRole('dialog', { name: /AF-12: Build the thing/ });
      const task = await followDependency(user);
      expect(line()).toBeInTheDocument();
      await tabStaysIn(user, task);
      screen.getByRole('button', { name: 'Confirm reassign? AF-12' }).focus();
      await user.keyboard('{Enter} ');
      expect(api.reassign).not.toHaveBeenCalled();
      expect(task).toContainElement(document.activeElement as HTMLElement);
    });

    it('when the board asks to sign in over the expanded assembly line', async () => {
      const user = userEvent.setup();
      await openLine(user);
      await user.click(screen.getByRole('button', { name: 'Expand view' }));
      act(() => refused.handler());
      const gate = screen.getByRole('dialog', { name: 'Sign in' });
      expect(gate).toContainElement(document.activeElement as HTMLElement);
      (document.activeElement as HTMLElement).blur();
      await tabStaysIn(user, gate);
    });

    it('when a task is open over the assembly line, whose Expand button cannot be reached', async () => {
      const user = userEvent.setup();
      await openLine(user);
      await user.click(await station());
      await screen.findByRole('dialog', { name: /AF-12: Build the thing/ });
      const task = await followDependency(user);
      await tabStaysIn(user, task);
      screen.getByRole('button', { name: 'Expand view' }).focus();
      await user.keyboard('{Enter}');
      expect(line()).toBeNull();
      expect(task).toContainElement(document.activeElement as HTMLElement);
    });
  });

  it('sends a browser holding a service token back to sign-in, saying why', async () => {
    storedToken.value = 'svc';
    vi.mocked(api.whoami).mockResolvedValueOnce({ kind: 'service', label: 'otel-local' });
    render(<App />);
    expect(await screen.findByText(/signed in with the service token 'otel-local'/)).toBeInTheDocument();
    expect(storedToken.value).toBeNull();
    storedToken.value = null;
  });

  it('leaves a user token alone', async () => {
    storedToken.value = 'user';
    render(<App />);
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByText(/service token/)).toBeNull();
    expect(storedToken.value).toBe('user');
    storedToken.value = null;
  });

  it('shows the version of the running build at the foot of the page', async () => {
    render(<App />);
    const version = await screen.findByText('AgentFactory 0.3.0-2-gabc1234');
    expect(version.closest('footer')).not.toBeNull();
    expect(api.getBuild).toHaveBeenCalled();
  });

  it('renders the header and the three-view toggle by default', () => {
    render(<App />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('AgentFactory');
    // scope to the header — the mobile bottom tab bar mirrors these same view buttons
    const header = within(screen.getByRole('banner'));
    expect(header.getByRole('button', { name: 'Board' })).toBeInTheDocument();
    expect(header.getByRole('button', { name: 'List' })).toBeInTheDocument();
    expect(header.getByRole('button', { name: 'Analytics' })).toBeInTheDocument();
  });

  it('switches to analytics and hides task chrome', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(within(screen.getByRole('banner')).getByRole('button', { name: 'Analytics' }));

    expect(await screen.findByText('No completed tasks')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New task' })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Search tasks…')).not.toBeInTheDocument();
  });

  it('shows the create task form when "New task" is clicked', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'New task' }));

    expect(screen.getByText('New Task')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Task title')).toBeInTheDocument();
  });

  it('hides the create form when Cancel is clicked', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'New task' }));
    expect(screen.getByText('New Task')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('New Task')).not.toBeInTheDocument();
  });

  it('gives the New task modal dialog semantics and closes it on Escape or backdrop click', async () => {
    const user = userEvent.setup();
    const { container } = render(<App />);

    await user.click(screen.getByRole('button', { name: 'New task' }));
    const dialog = screen.getByRole('dialog', { name: 'New task' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'New task' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New task' }));
    expect(screen.getByRole('dialog', { name: 'New task' })).toBeInTheDocument();
    await user.click(container.querySelector('.af-overlay')!);
    expect(screen.queryByRole('dialog', { name: 'New task' })).not.toBeInTheDocument();
  });

  it('switches to board view when Board button is clicked', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(within(screen.getByRole('banner')).getByRole('button', { name: 'Board' }));

    // BoardView renders StatusBadge columns for all 6 statuses
    expect(screen.getAllByText('Backlog').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('In Progress').length).toBeGreaterThanOrEqual(1);
  });

  it('switches back to list view from board view', async () => {
    const user = userEvent.setup();
    render(<App />);

    const header = within(screen.getByRole('banner'));
    await user.click(header.getByRole('button', { name: 'Board' }));
    await user.click(header.getByRole('button', { name: 'List' }));

    // Back in list view — no board columns (h3 headers for groups only appear in list)
    expect(screen.queryByText('In Progress')).not.toBeInTheDocument();
    expect(header.getByRole('button', { name: 'List' })).toBeInTheDocument();
  });

  it('always shows the workspace switcher, defaulting to All workspaces', async () => {
    render(<App />);
    const switcher = await screen.findByLabelText('Workspace filter');
    expect(switcher).toHaveTextContent('All workspaces');
  });

  it('filters the board to the selected workspace', async () => {
    vi.mocked(api.listWorkspaces).mockResolvedValue([ws(1, 'default', '.'), ws(2, 'repo-a', '/a')]);
    const mkTask = (key: string, title: string, workspace: string) => ({
      id: Math.random(), key, title, status: 'backlog' as const, stage: 'implementation' as const, kind: 'code' as const, spec: 's', acceptanceCriteria: 'a',
      resultSummary: null, seq: 1, workspace, claimedBy: null, claimedAt: null, archivedAt: null, aiReview: null, failure: null,
      delivery: null, unmetDependencyCount: 0,
      createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
    });
    vi.mocked(api.listTasks).mockResolvedValue([mkTask('AF-1', 'Default task', 'default'), mkTask('AF-2', 'Repo-a task', 'repo-a')]);
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText('Default task')).toBeInTheDocument();
    expect(screen.getByText('Repo-a task')).toBeInTheDocument();

    await user.click(screen.getByLabelText('Workspace filter'));
    await user.click(within(screen.getByRole('menu')).getByRole('button', { name: 'repo-a' }));

    expect(screen.queryByText('Default task')).not.toBeInTheDocument();
    expect(screen.getByText('Repo-a task')).toBeInTheDocument();
  });

  it('creates a workspace from the switcher’s "New workspace" entry', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByLabelText('Workspace filter'));
    await user.click(screen.getByRole('button', { name: /New workspace/ }));
    await user.type(await screen.findByPlaceholderText('workspace-slug'), 'repo-b');
    await user.type(screen.getByPlaceholderText('Absolute repo path'), 'C:/Git/RepoB');
    await user.click(screen.getByRole('button', { name: 'Create workspace' }));

    expect(api.createWorkspace).toHaveBeenCalledWith({ name: 'repo-b', repoPath: 'C:/Git/RepoB' });
  });

  it('opens the workspace settings page from a row’s Settings button, ready to edit that workspace', async () => {
    vi.mocked(api.listWorkspaces).mockResolvedValue([ws(1, 'default', '.'), ws(2, 'repo-a', '/a')]);
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByLabelText('Workspace filter')); // open the switcher dropdown
    await user.click(screen.getByRole('button', { name: 'Settings for repo-a' }));

    expect(await screen.findByRole('heading', { level: 2, name: 'repo-a' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('/a')).toBeInTheDocument();
    expect(window.location.hash).toBe('#workspace=repo-a');
    await user.click(screen.getByRole('button', { name: '← Back to board' }));
    expect(screen.queryByRole('heading', { level: 2, name: 'repo-a' })).not.toBeInTheDocument();
    expect(window.location.hash).toBe('');
  });

  it('#workspace=NAME opens that workspace’s settings on load', async () => {
    vi.mocked(api.listWorkspaces).mockResolvedValue([ws(1, 'default', '.'), ws(2, 'repo-a', '/a')]);
    window.history.replaceState(null, '', '/#workspace=repo-a');
    render(<App />);
    expect(await screen.findByRole('heading', { level: 2, name: 'repo-a' })).toBeInTheDocument();
  });

  it('keeps the #workspace=NAME link when the shown workspace is opened again', async () => {
    vi.mocked(api.listWorkspaces).mockResolvedValue([ws(1, 'default', '.'), ws(2, 'repo-a', '/a')]);
    window.history.replaceState(null, '', '/#workspace=repo-a');
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('heading', { level: 2, name: 'repo-a' });
    await user.click(within(screen.getByRole('navigation', { name: 'Workspaces' })).getByRole('button', { name: 'repo-a' }));
    expect(window.location.hash).toBe('#workspace=repo-a');
  });

  it('refetches tasks after workspace settings are saved (intake settings are outside the change signal)', async () => {
    vi.mocked(api.listWorkspaces).mockResolvedValue([ws(1, 'default', '.'), ws(2, 'repo-a', '/a')]);
    window.history.replaceState(null, '', '/#workspace=repo-a');
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('heading', { level: 2, name: 'repo-a' });
    await user.type(screen.getByLabelText('Verify command'), 'npm test');
    const before = vi.mocked(api.listTasks).mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(vi.mocked(api.listTasks).mock.calls.length).toBeGreaterThan(before));
  });

  it('follows a #workspace=NAME hash change while the board is open', async () => {
    vi.mocked(api.listWorkspaces).mockResolvedValue([ws(1, 'default', '.'), ws(2, 'repo-a', '/a')]);
    render(<App />);
    await screen.findByLabelText('Workspace filter');
    act(() => {
      window.history.replaceState(null, '', '/#workspace=repo-a');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByRole('heading', { level: 2, name: 'repo-a' })).toBeInTheDocument();
  });

  it('keeps unsaved workspace edits: switching or leaving is refused until Save or Discard', async () => {
    vi.mocked(api.listWorkspaces).mockResolvedValue([ws(1, 'default', '.'), ws(2, 'repo-a', '/a')]);
    window.history.replaceState(null, '', '/#workspace=repo-a');
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('heading', { level: 2, name: 'repo-a' });
    await user.type(screen.getByLabelText('Verify command'), 'npm test');

    await user.click(within(screen.getByRole('navigation', { name: 'Workspaces' })).getByRole('button', { name: 'default' }));
    expect(screen.getByRole('heading', { level: 2, name: 'repo-a' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Unsaved changes' }).textContent).toMatch(/Save or discard/);
    await user.click(screen.getByRole('button', { name: '← Back to board' }));
    expect(screen.getByRole('heading', { level: 2, name: 'repo-a' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Discard' }));
    await user.click(within(screen.getByRole('navigation', { name: 'Workspaces' })).getByRole('button', { name: 'default' }));
    expect(screen.getByRole('heading', { level: 2, name: 'default' })).toBeInTheDocument();
  });

  it('Update PAT on a credential alert opens that workspace’s settings', async () => {
    vi.mocked(api.listWorkspaces).mockResolvedValue([ws(1, 'default', '.'), ws(2, 'repo-a', '/a')]);
    vi.mocked(api.getCredentialHealth).mockResolvedValue([{
      workspace: 'repo-a', state: 'failing', status: 'failing', checkedAt: '2026-10-30T13:50:00.000Z',
      failingSince: '2026-10-30T13:50:00.000Z', error: 'fatal', expiresAt: null, expiresInDays: null,
    }]);
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Update PAT' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'repo-a' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#workspace=repo-a');
  });

  it('offers dependency candidates outside the current workspace filter', async () => {
    vi.mocked(api.listWorkspaces).mockResolvedValue([ws(1, 'default', '.'), ws(2, 'repo-a', '/a')]);
    const mkTask = (key: string, title: string, workspace: string) => ({
      id: Number(key.slice(3)), key, title, status: 'backlog' as const, stage: 'implementation' as const,
      kind: 'code' as const, spec: 's', acceptanceCriteria: 'a', resultSummary: null, seq: Number(key.slice(3)),
      workspace, unmetDependencyCount: 0, claimedBy: null, claimedAt: null, archivedAt: null,
      aiReview: null, failure: null, delivery: null,
      createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
    });
    vi.mocked(api.listTasks).mockResolvedValue([
      mkTask('AF-1', 'Default task', 'default'),
      mkTask('AF-2', 'Repo-a task', 'repo-a'),
    ]);
    vi.mocked(api.getTask).mockResolvedValue({
      id: 2, key: 'AF-2', title: 'Repo-a task', status: 'backlog', stage: 'implementation', kind: 'code',
      spec: 's', acceptanceCriteria: 'a', resultSummary: null, seq: 2, workspace: 'repo-a', repoPath: '/a',
      unmetDependencyCount: 0, claimedBy: null, claimedAt: null, archivedAt: null, aiReview: null,
      failure: null, delivery: null, branch: null, plan: null, originalSpec: null,
      originalAcceptanceCriteria: null, policy: null, verifyCommand: null, hasVisualization: false,
      visualizationGeneratedAt: null, attachments: [], activity: [], links: [], dependencies: [], dependents: [],
      metrics: {
        queueMin: 0, workMin: 0, reviewMin: 0, blockedMin: 0, deliveringMin: 0, rounds: 0, reopened: false,
        claimCount: 0, doneAt: null, model: null, tokensIn: null, tokensOut: null, costUsd: null,
      },
      createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
    });
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText('Repo-a task')).toBeInTheDocument();
    await user.click(screen.getByLabelText('Workspace filter'));
    await user.click(within(screen.getByRole('menu')).getByRole('button', { name: 'repo-a' }));
    expect(screen.queryByText('Default task')).not.toBeInTheDocument();

    await user.click(screen.getByText('Repo-a task'));
    await user.click(await screen.findByRole('button', { name: 'Add dependency' }));
    await user.click(screen.getByLabelText('Search tasks to depend on'));
    await user.paste('Default task'); // one change; typing renders the whole app once per letter

    expect(screen.getByRole('button', { name: /Add AF-1.*Default task/i })).toBeInTheDocument();
  });

  describe('#task=KEY deep link', () => {
    const detail = (key: string) => ({
      id: Number(key.slice(3)), key, title: `Task ${key}`, status: 'backlog' as const, stage: 'implementation' as const, kind: 'code' as const,
      spec: 's', acceptanceCriteria: 'a', resultSummary: null, seq: Number(key.slice(3)), workspace: 'default', repoPath: '.',
      unmetDependencyCount: 0, claimedBy: null, claimedAt: null, archivedAt: null, aiReview: null,
      failure: null, delivery: null, branch: null, plan: null, originalSpec: null,
      originalAcceptanceCriteria: null, policy: null, verifyCommand: null, hasVisualization: false,
      visualizationGeneratedAt: null, attachments: [], activity: [], links: [], dependencies: [], dependents: [],
      metrics: {
        queueMin: 0, workMin: 0, reviewMin: 0, blockedMin: 0, deliveringMin: 0, rounds: 0, reopened: false,
        claimCount: 0, doneAt: null, model: null, tokensIn: null, tokensOut: null, costUsd: null,
      },
      createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
    });
    const drawerKey = () => document.querySelector('.af-drawer-head .af-key')?.textContent ?? null;

    beforeEach(() => {
      vi.mocked(api.getTask).mockImplementation(async (key: string) => {
        if (key === 'AF-999') throw Object.assign(new Error('task AF-999 not found'), { status: 404 });
        return detail(key) as Awaited<ReturnType<typeof api.getTask>>;
      });
    });

    it('opens the drawer for the task named in the hash at load', async () => {
      window.history.replaceState(null, '', '/#task=AF-12');
      render(<App />);
      expect(await screen.findByText('Task AF-12')).toBeInTheDocument();
      expect(drawerKey()).toBe('AF-12');
    });

    describe('on a phone', () => {
      let base: Awaited<ReturnType<typeof api.getTask>>;
      const width = (px: number) => vi.stubGlobal('matchMedia', (q: string) => ({ matches: px <= Number(/max-width: (\d+)px/.exec(q)?.[1] ?? 0), addEventListener: () => {}, removeEventListener: () => {} }));
      const inReview = (over: object = {}) => vi.mocked(api.getTask).mockResolvedValue({ ...base, key: 'AF-12', title: 'Task AF-12', status: 'in_review', ...over } as typeof base);
      const link = () => { window.history.replaceState(null, '', '/#task=AF-12'); render(<App />); };
      const stack = () => screen.findByRole('dialog', { name: 'Decide on AF-12' });
      beforeEach(async () => {
        base = await api.getTask('AF-12');
        vi.mocked(api.getLook).mockResolvedValue({ key: 'AF-12', title: 'Task AF-12', cards: [{ kind: 'high_risk', id: '1'.repeat(16), title: 'High risk', detail: 'why' }], lines: [], submission: { id: 3, headSha: 'a'.repeat(40) }, changeText: null, reviewBrief: null, files: [], fileCount: 0 });
      });
      afterEach(() => { vi.unstubAllGlobals(); });

      it('the link opens the decision, "Open in full" the panel, and the link stays', async () => {
        width(768); inReview(); link();
        await stack();
        await screen.findByText('High risk');
        await userEvent.click(screen.getByRole('button', { name: 'Open in full' }));
        await waitFor(() => expect(drawerKey()).toBe('AF-12'));
        expect(screen.queryByRole('dialog', { name: 'Decide on AF-12' })).toBeNull();
        expect(window.location.hash).toBe('#task=AF-12');
      });

      it('goes back to the board and reads it again once decided', async () => {
        width(390); inReview(); link();
        await stack();
        await userEvent.click(await screen.findByRole('button', { name: 'Request changes' }));
        await userEvent.type(screen.getByRole('textbox', { name: 'What should change?' }), 'Again');
        const reads = vi.mocked(api.listTasks).mock.calls.length;
        await userEvent.click(screen.getByRole('button', { name: 'Send back' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(window.location.hash).toBe('');
        expect(vi.mocked(api.listTasks).mock.calls.length).toBeGreaterThan(reads);
      });

      it('a late answer to one task leaves the next one open', async () => {
        let answer!: () => void;
        vi.mocked(api.requestChanges).mockReturnValueOnce(new Promise((ok) => { answer = () => ok({} as never); }));
        width(390); inReview(); link();
        await stack();
        await userEvent.click(await screen.findByRole('button', { name: 'Request changes' }));
        await userEvent.type(screen.getByRole('textbox', { name: 'What should change?' }), 'Again');
        await userEvent.click(screen.getByRole('button', { name: 'Send back' }));
        await userEvent.click(screen.getByRole('button', { name: 'Back' }));
        inReview({ key: 'AF-13', title: 'Task AF-13', status: 'queued' });
        act(() => { window.location.hash = '#task=AF-13'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
        await waitFor(() => expect(drawerKey()).toBe('AF-13'));
        await act(async () => answer());
        expect(drawerKey()).toBe('AF-13');
      });

      it.each(['/?task=AF-12', '/#task=AF-12'])('a slow %s does not take the place of a task opened since', async (url) => {
        width(390);
        let late!: () => void;
        vi.mocked(api.getTask).mockImplementation((key) => key === 'AF-12' ? new Promise((ok) => { late = () => ok({ ...base, key, title: 'Task AF-12' }); }) : Promise.resolve({ ...base, key, title: `Task ${key}` }));
        vi.mocked(api.listTasks).mockResolvedValue([{ ...base, key: 'AF-13', title: 'Another task' }] as unknown as Awaited<ReturnType<typeof api.listTasks>>);
        window.history.replaceState(null, '', url);
        render(<App />);
        await userEvent.click(await screen.findByText('Another task'));
        await waitFor(() => expect(drawerKey()).toBe('AF-13'));
        await act(async () => late());
        expect(drawerKey()).toBe('AF-13');
      });

      it.each([['a spec', { stage: 'description' }, false], ['an implementation in review', {}, true]])('?task= with %s opens what fits', async (_what, over, decide) => {
        width(390); inReview(over); vi.mocked(api.getLook).mockClear();
        window.history.replaceState(null, '', '/?task=AF-12');
        render(<App />);
        if (decide) {
          await stack();
          await waitFor(() => expect(api.getLook).toHaveBeenCalledWith('AF-12'));
        } else {
          await waitFor(() => expect(drawerKey()).toBe('AF-12'));
          expect(api.getLook).not.toHaveBeenCalled();
        }
      });

      it.each([['a wide window', 769, {}], ['a spec', 390, { stage: 'description' }], ['a pull request of somebody else', 390, { kind: 'pr-review' }], ['a task that is not in review', 390, { status: 'queued' }]])(
        '%s opens the panel as before', async (_what, px, over) => {
          width(px); inReview(over); link();
          await waitFor(() => expect(drawerKey()).toBe('AF-12'));
          expect(screen.queryByRole('dialog', { name: 'Decide on AF-12' })).toBeNull();
        });
    });

    it('switches the drawer when the hash changes', async () => {
      window.history.replaceState(null, '', '/#task=AF-12');
      render(<App />);
      await screen.findByText('Task AF-12');
      act(() => {
        window.history.replaceState(null, '', '/#task=AF-13');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      expect(await screen.findByText('Task AF-13')).toBeInTheDocument();
      expect(drawerKey()).toBe('AF-13');
    });

    it('opens no drawer and shows no error for an unknown key', async () => {
      window.history.replaceState(null, '', '/#task=AF-999');
      render(<App />);
      await waitFor(() => expect(api.getTask).toHaveBeenCalledWith('AF-999'));
      await screen.findByRole('heading', { level: 1 });
      await new Promise((r) => setTimeout(r, 20));
      expect(drawerKey()).toBeNull();
      expect(screen.queryByText(/not found/)).toBeNull();
    });

    it('closes an open drawer when the hash changes to an unknown key', async () => {
      window.history.replaceState(null, '', '/#task=AF-12');
      render(<App />);
      await screen.findByText('Task AF-12');
      act(() => {
        window.history.replaceState(null, '', '/#task=AF-999');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await waitFor(() => expect(drawerKey()).toBeNull());
      expect(window.location.hash).toBe('');
      expect(screen.queryByText(/not found/)).toBeNull();
    });

    it('keeps the hash when the lookup needs sign-in, so the post-sign-in reload opens the task', async () => {
      vi.mocked(api.getTask).mockRejectedValue(Object.assign(new Error('401'), { status: 401 }));
      window.history.replaceState(null, '', '/#task=AF-12');
      render(<App />);
      await waitFor(() => expect(api.getTask).toHaveBeenCalledWith('AF-12'));
      await new Promise((r) => setTimeout(r, 20));
      expect(window.location.hash).toBe('#task=AF-12');
      expect(drawerKey()).toBeNull();
    });

    it('keeps the hash on a transient failure', async () => {
      vi.mocked(api.getTask).mockRejectedValue(new Error('Request timed out'));
      window.history.replaceState(null, '', '/#task=AF-12');
      render(<App />);
      await waitFor(() => expect(api.getTask).toHaveBeenCalledWith('AF-12'));
      await new Promise((r) => setTimeout(r, 20));
      expect(window.location.hash).toBe('#task=AF-12');
    });

    it('writes the hash when a task is opened from the board and clears it on close', async () => {
      const row = { ...detail('AF-12'), repoPath: undefined };
      vi.mocked(api.listTasks).mockResolvedValue([row] as unknown as Awaited<ReturnType<typeof api.listTasks>>);
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByText('Task AF-12'));
      await waitFor(() => expect(drawerKey()).toBe('AF-12'));
      expect(window.location.hash).toBe('#task=AF-12');
      await user.click(screen.getByRole('button', { name: 'Close' }));
      expect(drawerKey()).toBeNull();
      expect(window.location.hash).toBe('');
    });
  });
});
