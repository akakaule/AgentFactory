import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import html from '../../client/index.html?raw';
import { App } from '../../client/src/App.js';
import { useTasks } from '../../client/src/useTasks.js';

const SLOW = { timeout: 10_000 }; // the first use of a view waits for vitest to compile it

const task = (over: object = {}) => ({
  id: 1, key: 'AF-1', title: 'Import', status: 'backlog', stage: 'implementation', kind: 'code', spec: 'needle', workspace: 'default',
  acceptanceCriteria: '', unmetDependencyCount: 0, updatedAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', ...over,
});
/** What the server holds; a test changes it between two requests. */
let server: { tasks: unknown[]; repoPath: string; rate: number };
const answers: Record<string, () => unknown> = {
  '/api/tasks': () => server.tasks,
  '/api/workspaces': () => [{ id: 1, name: 'default', repoPath: server.repoPath, policy: null, verifyCommand: null, hasPat: false, promptOverrides: {}, createdAt: '2026-01-01T00:00:00Z' }],
  '/api/display-currency': () => ({ currency: 'DKK', usdToDkk: server.rate }),
  '/api/build': () => ({ version: '1.0.0' }),
  '/api/agent-models': () => ({ settings: { global: {}, workspaces: {} }, defaults: {}, catalog: [] }),
  '/api/intake/settings': () => ({ mode: 'off', workspaces: [], autoApproveWorkspaces: [], queueGate: 'block', maxHoldMinutes: 10 }),
};
const respond = (url: string) => new Response(JSON.stringify(answers[url.split('?')[0]!]?.() ?? []), { status: 200 });

let handshake: () => void;
let fetchMock: ReturnType<typeof vi.fn>;
const requested = () => fetchMock.mock.calls.map(([url]) => url as string);
beforeEach(() => {
  server = { tasks: [task()], repoPath: '/old', rate: 6 };
  const listeners: Array<() => void> = [];
  handshake = () => act(() => { for (const fn of listeners) fn(); });
  globalThis.EventSource = vi.fn().mockImplementation(() => ({
    addEventListener: (type: string, fn: () => void) => { if (type === 'version') listeners.push(fn); },
    close: vi.fn(),
  })) as unknown as typeof EventSource;
  fetchMock = vi.fn(async (url: string) => respond(url));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => { window.history.replaceState(null, '', '/'); vi.restoreAllMocks(); vi.useRealTimers(); });

/** Runs the script in index.html, which asks for the task list before the bundle is there. */
const sendEarly = () => act(async () => { new Function(/<script>([\s\S]*?)<\/script>/.exec(html)![1]!)(); });
const board = () => { const { result } = renderHook(() => useTasks()); return () => result.current.tasks as unknown[]; };
const stalled = (signal?: AbortSignal | null) =>
  new Response(new ReadableStream({ start(c) { signal?.addEventListener('abort', () => c.error(signal.reason)); } }));

describe('the early request for the task list', () => {
  it('gives the board its first answer, and the event stream brings what changed since', async () => {
    const bound = { ...task({ status: 'queued' }), hostHold: { host: 'ws1', ready: false }, intakeHold: null };
    server.tasks = [bound];
    await sendEarly();
    // a dispatcher heartbeat and an intake setting: the board version does not cover them
    server.tasks = [{ ...bound, hostHold: { host: 'ws1', ready: true }, intakeHold: { until: '2026-01-01T00:05:00Z' } }];
    const tasks = board();
    await waitFor(() => expect(tasks()).toEqual([bound]));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    handshake();
    await waitFor(() => expect(tasks()).toEqual(server.tasks));
  });

  it('is replaced by a normal one when it failed', async () => {
    fetchMock.mockRejectedValueOnce(new Error('connection reset'));
    await sendEarly();
    const tasks = board();
    await waitFor(() => expect(tasks()).toHaveLength(1));
  });

  it('is aborted after twenty seconds, also when only its headers have arrived, and holds nothing up', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce(async (_url: string, init?: RequestInit) => { signal = init!.signal!; return stalled(signal); });
    await sendEarly();
    const tasks = board();
    handshake();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(tasks()).toHaveLength(1);
    expect(signal!.aborted).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(signal!.aborted).toBe(true);
    expect(tasks()).toHaveLength(1);
  });

  it('is sent again when the bundle comes after its deadline', async () => {
    vi.useFakeTimers();
    await sendEarly();
    await vi.advanceTimersByTimeAsync(21_000);
    const tasks = board();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(tasks()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('what changes while the bundle is on its way', () => {
  it('reaches the workspace settings, which copy the workspace once', async () => {
    window.history.replaceState(null, '', '/#workspace=default');
    await sendEarly();
    server.repoPath = '/new';
    render(<App />);
    expect(await screen.findByLabelText('Repo path', {}, SLOW)).toHaveValue('/new');
    await waitFor(() => expect(requested()).toEqual(expect.arrayContaining(['/api/agent-models', '/api/intake/settings'])));
    await act(async () => {});
    expect(screen.getByLabelText('Repo path')).toHaveValue('/new'); // still there once its own settings have arrived
  }, 20_000);

  it('reaches the costs, whose exchange rate is loaded once', async () => {
    server.tasks = [task({ costUsd: 100 })];
    await sendEarly();
    server.rate = 7;
    render(<App />);
    await userEvent.click(screen.getAllByRole('button', { name: 'List' })[0]!);
    expect(await screen.findByText(/700/, {}, SLOW)).toBeInTheDocument();
  }, 20_000);
});

describe('searching', () => {
  const column = (name: string) => within(screen.getByRole('region', { name }));

  it('leaves the newest tasks on the board when it is cleared', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('Import');
    await user.type(screen.getByPlaceholderText('Search tasks…'), 'needle');
    server.tasks = [task({ status: 'queued' })];
    fetchMock.mockImplementation(async (url: string) => (url.includes('summary') ? new Response('{}', { status: 503 }) : respond(url)));
    handshake();
    expect(await column('Queued').findByText('Import')).toBeInTheDocument();
    await user.clear(screen.getByPlaceholderText('Search tasks…'));
    expect(column('Queued').getByText('Import')).toBeInTheDocument();
  });

  it('asks before a flagged result is dragged to Queued', async () => {
    server.tasks = [task({ queueGate: { action: 'acknowledge', reasons: [] }, intake: { assessment: { sourceRevision: 'rev-1' } } })];
    fetchMock.mockImplementation((url: string) => (url.includes('summary') ? new Promise(() => {}) : Promise.resolve(respond(url))));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<App />);
    await userEvent.type(screen.getByPlaceholderText('Search tasks…'), 'needle');
    const card = (await screen.findByText('Import')).closest('[draggable]')!;
    const dataTransfer = { setData: vi.fn(), getData: () => 'AF-1', effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.drop(screen.getByRole('region', { name: 'Queued' }), { dataTransfer });
    expect(confirm).toHaveBeenCalled();
    const sent = fetchMock.mock.calls.find(([url]) => url === '/api/tasks/AF-1/status')!;
    expect(String((sent[1] as RequestInit).body)).toContain('rev-1');
  });
});

describe('Escape right after a dialog was opened', () => {
  it.each([
    ['the task drawer', () => screen.getByText('Import')],
    ['New task', () => screen.getByRole('button', { name: 'New task' })],
  ])('closes %s and keeps the selection in the list', async (_name, opener) => {
    render(<App />);
    fireEvent.click(screen.getAllByRole('button', { name: 'List' })[0]!);
    fireEvent.click(await screen.findByLabelText('Select AF-1', {}, SLOW));
    fireEvent.click(opener());
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await act(async () => { await new Promise((r) => setTimeout(r, 500)); }); // a dialog that was on its way would be here
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  }, 20_000);
});
