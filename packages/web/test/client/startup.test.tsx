import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import html from '../../client/index.html?raw';
import { useTasks } from '../../client/src/useTasks.js';
import { api } from '../../client/src/api.js';

const EARLY = '/api/tasks?summary=true';
const answer = (version: string, titles: string[]) =>
  new Response(JSON.stringify(titles.map((title) => ({ title }))), { status: 200, headers: { 'x-board-version': version } });
const boot = globalThis as { __afBootstrap?: Record<string, unknown> };

let handshake: (version: string) => void;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  globalThis.EventSource = vi.fn().mockImplementation(() => ({
    addEventListener: (type: string, fn: (e: Event) => void) => {
      if (type === 'version') handshake = (data) => act(() => fn(new MessageEvent('version', { data })));
    },
    close: vi.fn(),
  })) as unknown as typeof EventSource;
  fetchMock = vi.fn(async () => answer('v2', ['One', 'Two'])); // what the database holds now
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => { delete boot.__afBootstrap; vi.useRealTimers(); });

/** The board as it starts: `early` is the request index.html sent before the bundle ran. */
const start = (early: Promise<Response>) => {
  early.catch(() => {});
  boot.__afBootstrap = { [EARLY]: { token: null, promise: early, controller: new AbortController() } };
  const { result } = renderHook(() => useTasks(undefined, true));
  return () => result.current.tasks.map((t) => t.title);
};

describe('the early task list and the first event-stream version', () => {
  it('fetches again when the board changed after the early request', async () => {
    const titles = start(Promise.resolve(answer('v1', ['One'])));
    await waitFor(() => expect(titles()).toEqual(['One']));
    handshake('v2');
    await waitFor(() => expect(titles()).toEqual(['One', 'Two']));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not fetch again when nothing changed', async () => {
    const titles = start(Promise.resolve(answer('v1', ['One'])));
    await waitFor(() => expect(titles()).toEqual(['One']));
    handshake('v1');
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits for an early answer that is still on its way, then compares', async () => {
    let land!: (r: Response) => void;
    const titles = start(new Promise((resolve) => { land = resolve; }));
    handshake('v2');
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => land(answer('v1', ['One'])));
    await waitFor(() => expect(titles()).toEqual(['One', 'Two']));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('recovers when the early request fails', async () => {
    const titles = start(Promise.reject(new Error('connection reset')));
    handshake('v2');
    await waitFor(() => expect(titles()).toEqual(['One', 'Two']));
  });
});

describe('search and the trimmed list', () => {
  it('keeps the full texts when a change made before the search finishes during it', async () => {
    fetchMock.mockImplementation(async (url: string) => answer('v1', [url.includes('summary') ? 'trimmed' : 'full']));
    const { result, rerender } = renderHook(({ summary }) => useTasks(undefined, summary), { initialProps: { summary: true } });
    await waitFor(() => expect(result.current).toMatchObject({ trimmed: true, tasks: [{ title: 'trimmed' }] }));
    const refetchOfEarlierChange = result.current.refetch;
    rerender({ summary: false });
    await waitFor(() => expect(result.current).toMatchObject({ trimmed: false, tasks: [{ title: 'full' }] }));
    await act(async () => { refetchOfEarlierChange(); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current).toMatchObject({ trimmed: false, tasks: [{ title: 'full' }] });
  });
});

describe('the requests index.html sends', () => {
  it('are aborted twenty seconds after they start, and the caller hears about it', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      const signal = init!.signal!;
      signals.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason));
    }));
    new Function(/<script>([\s\S]*?)<\/script>/.exec(html)![1]!)();
    expect(signals).toHaveLength(4);
    vi.advanceTimersByTime(15_000); // the bundle takes its time
    const list = expect(api.listTasks({ summary: true })).rejects.toThrow('Request timed out');
    vi.advanceTimersByTime(5_000);
    await list;
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
