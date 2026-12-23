import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import html from '../../client/index.html?raw';
import { App } from '../../client/src/App.js';
import { useEventQuery } from '../../client/src/useQuery.js';
import { api } from '../../client/src/api.js';

const EARLY = '/api/tasks?summary=true';
// every answer and every handshake names the same board version: the version must not decide whether to fetch
const answer = (rows: unknown[]) => new Response(JSON.stringify(rows), { status: 200, headers: { 'x-board-version': 'v1' } });
const listTasks = () => api.listTasks({ summary: true }); // as useTasks asks for it
const boot = globalThis as { __afBootstrap?: Record<string, unknown> };

let handshake: () => void;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  const listeners: Array<(e: Event) => void> = [];
  handshake = () => act(() => { for (const fn of listeners) fn(new MessageEvent('version', { data: 'v1' })); });
  globalThis.EventSource = vi.fn().mockImplementation(() => ({
    addEventListener: (type: string, fn: (e: Event) => void) => { if (type === 'version') listeners.push(fn); },
    close: vi.fn(),
  })) as unknown as typeof EventSource;
  fetchMock = vi.fn(async () => answer([{ title: 'One' }, { title: 'Two' }])); // what the database holds now
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => { delete boot.__afBootstrap; window.history.replaceState(null, '', '/'); vi.restoreAllMocks(); vi.useRealTimers(); });

/** The board as it starts: `early` is the request index.html sent before the bundle ran. */
const start = (early: Promise<Response>) => {
  early.catch(() => {});
  boot.__afBootstrap = { [EARLY]: { token: null, promise: early, controller: new AbortController() } };
  const { result } = renderHook(() => useEventQuery<unknown[]>(listTasks, []));
  return () => result.current.data;
};

describe('the early task list and the first event-stream message', () => {
  it('shows what changed since the early request, also when the board version stayed the same', async () => {
    const task = { title: 'Bound', status: 'queued' };
    // a dispatcher heartbeat and an intake setting are outside the board version
    const now = { ...task, hostHold: { host: 'ws1', ready: true }, intakeHold: { until: '2026-01-01T00:05:00Z' } };
    fetchMock.mockImplementation(async () => answer([now]));
    const tasks = start(Promise.resolve(answer([{ ...task, hostHold: { host: 'ws1', ready: false }, intakeHold: null }])));
    await waitFor(() => expect(tasks()).toHaveLength(1));
    handshake();
    await waitFor(() => expect(tasks()).toEqual([now]));
  });

  it('does not wait for an early answer that never completes', async () => {
    const tasks = start(Promise.resolve(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[')); } }))));
    await act(async () => {});
    handshake();
    await waitFor(() => expect(tasks()).toHaveLength(2));
  });

  it('recovers when the early request fails', async () => {
    const tasks = start(Promise.reject(new Error('connection reset')));
    handshake();
    await waitFor(() => expect(tasks()).toHaveLength(2));
  });
});

describe('a workspace answer that a newer request replaced', () => {
  it('is not shown, so the settings start from the newest answer', async () => {
    const ws = (repoPath: string) => ({
      id: 1, name: 'default', repoPath, policy: null, verifyCommand: null, hasPat: false, promptOverrides: {}, createdAt: '2026-01-01T00:00:00Z',
    });
    let land!: (r: Response) => void;
    const answers = [new Promise<Response>((r) => { land = r; }), Promise.resolve(answer([ws('/new')]))];
    fetchMock.mockImplementation((url: string) => (url === '/api/workspaces' && answers.shift()) || Promise.resolve(answer([])));
    window.history.replaceState(null, '', '/#workspace=default');
    render(<App />);
    handshake();
    await act(async () => land(answer([ws('/old')])));
    expect(await screen.findByLabelText('Repo path', {}, { timeout: 10_000 })).toHaveValue('/new');
  }, 20_000);
});

describe('the requests index.html sends', () => {
  const sendEarly = () => { new Function(/<script>([\s\S]*?)<\/script>/.exec(html)![1]!)(); };

  it('are aborted twenty seconds after they start, also when only the headers have arrived', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      const signal = init!.signal!;
      signals.push(signal);
      return new Response(new ReadableStream({ start(c) { signal.addEventListener('abort', () => c.error(signal.reason)); } }));
    });
    sendEarly();
    expect(signals).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(15_000); // the bundle takes its time
    const list = expect(api.listTasks({ summary: true })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5_000);
    await list;
    expect(signals.every((s) => s.aborted)).toBe(true);
    fetchMock.mockImplementation(async () => answer([{ title: 'One' }]));
    expect(await api.listTasks({ summary: true })).toHaveLength(1);
  });

  it('are sent again when the bundle comes after the deadline', async () => {
    vi.useFakeTimers();
    sendEarly();
    await vi.advanceTimersByTimeAsync(21_000);
    fetchMock.mockClear();
    expect(await api.listTasks({ summary: true })).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
