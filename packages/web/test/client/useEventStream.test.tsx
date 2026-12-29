import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useEventStream, setEventStreamPaused } from '../../client/src/useEventStream.js';
import { useEventQuery } from '../../client/src/useQuery.js';

// ── Fake EventSource ──────────────────────────────────────────────────────────

type EventListener = () => void;

interface FakeES {
  listeners: Record<string, EventListener[]>;
  onerror: (() => void) | null;
  readyState: number;
  closeSpy: ReturnType<typeof vi.fn>;
  /** Fire a named event to all registered listeners */
  emit(event: string): void;
}

function makeFakeES(): FakeES {
  const es: FakeES = {
    listeners: {},
    onerror: null,
    readyState: 1,
    closeSpy: vi.fn(),
    emit(event: string) {
      for (const fn of es.listeners[event] ?? []) fn();
    },
  };
  return es;
}

// We store the most-recently created fake so tests can drive it.
let lastES: FakeES;

beforeEach(() => {
  vi.useFakeTimers();

  // Replace the global EventSource with a spy factory
  globalThis.EventSource = vi.fn().mockImplementation(() => {
    lastES = makeFakeES();
    const proxy = {
      addEventListener(event: string, fn: EventListener) {
        if (!lastES.listeners[event]) lastES.listeners[event] = [];
        lastES.listeners[event]!.push(fn);
      },
      get onerror() { return lastES.onerror; },
      set onerror(fn) { lastES.onerror = fn; },
      get readyState() { return lastES.readyState; },
      close: lastES.closeSpy,
    };
    return proxy;
  }) as unknown as typeof EventSource;
});

afterEach(() => {
  setEventStreamPaused(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
  // Reset visibility so a test that backgrounds the tab doesn't leak into the next.
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('useEventStream', () => {
  it('fires onBump when a "version" event is received', () => {
    const onBump = vi.fn();
    renderHook(() => useEventStream(onBump));

    act(() => { lastES.emit('version'); });

    expect(onBump).toHaveBeenCalledTimes(1);
  });

  it('starts polling on onerror and invokes onBump every 3 s', () => {
    const onBump = vi.fn();
    renderHook(() => useEventStream(onBump));

    // Trigger the error path
    act(() => { lastES.onerror?.(); });

    // Advance by exactly 3 s — one tick of the poll interval
    act(() => { vi.advanceTimersByTime(3000); });
    expect(onBump).toHaveBeenCalledTimes(1);

    // Another 3 s → second tick
    act(() => { vi.advanceTimersByTime(3000); });
    expect(onBump).toHaveBeenCalledTimes(2);
  });

  it('stops polling when a "version" event arrives after an error', () => {
    const onBump = vi.fn();
    renderHook(() => useEventStream(onBump));

    // Start polling
    act(() => { lastES.onerror?.(); });

    // Version event should stop polling and call onBump once
    act(() => { lastES.emit('version'); });
    const callsAfterVersion = onBump.mock.calls.length;

    // Advance time — no further calls expected
    act(() => { vi.advanceTimersByTime(9000); });
    expect(onBump.mock.calls.length).toBe(callsAfterVersion);
  });

  it('stops polling when an "open" event arrives after an error', () => {
    const onBump = vi.fn();
    renderHook(() => useEventStream(onBump));

    act(() => { lastES.onerror?.(); });

    // "open" event should stop polling without calling onBump
    act(() => { lastES.emit('open'); });
    const callsAfterOpen = onBump.mock.calls.length;

    act(() => { vi.advanceTimersByTime(9000); });
    expect(onBump.mock.calls.length).toBe(callsAfterOpen);
  });

  it('calls es.close() on unmount', () => {
    const onBump = vi.fn();
    const { unmount } = renderHook(() => useEventStream(onBump));

    unmount();

    expect(lastES.closeSpy).toHaveBeenCalledTimes(1);
  });

  it('shares ONE connection across all subscribers (no per-hook socket)', () => {
    const ESMock = globalThis.EventSource as unknown as ReturnType<typeof vi.fn>;
    const bumpA = vi.fn();
    const bumpB = vi.fn();
    const a = renderHook(() => useEventStream(bumpA));
    const b = renderHook(() => useEventStream(bumpB));

    expect(ESMock).toHaveBeenCalledTimes(1); // one socket, two subscribers

    act(() => { lastES.emit('version'); });
    expect(bumpA).toHaveBeenCalledTimes(1); // both fan out from the shared stream
    expect(bumpB).toHaveBeenCalledTimes(1);

    a.unmount();
    expect(lastES.closeSpy).not.toHaveBeenCalled(); // still one subscriber left

    b.unmount();
    expect(lastES.closeSpy).toHaveBeenCalledTimes(1); // last one out closes the stream
  });

  it('releases the SSE connection while the tab is hidden and reopens on return', () => {
    const onBump = vi.fn();
    renderHook(() => useEventStream(onBump));
    const ESMock = globalThis.EventSource as unknown as ReturnType<typeof vi.fn>;
    expect(ESMock).toHaveBeenCalledTimes(1); // foreground on mount → one connection

    // Backgrounding the tab must free the connection slot.
    const firstClose = lastES.closeSpy;
    act(() => setVisibility('hidden'));
    expect(firstClose).toHaveBeenCalledTimes(1);

    // Returning to the foreground reopens a fresh stream and refetches to catch up.
    act(() => setVisibility('visible'));
    expect(ESMock).toHaveBeenCalledTimes(2);
    expect(onBump).toHaveBeenCalled();
  });

  it('pauses SSE and stops fallback polling when unauthorized until resumed', () => {
    const onBump = vi.fn();
    renderHook(() => useEventStream(onBump));
    const ESMock = globalThis.EventSource as unknown as ReturnType<typeof vi.fn>;
    expect(ESMock).toHaveBeenCalledTimes(1);

    // Simulate 401 triggering onerror → polling starts, then unauthorized pauses the stream
    act(() => { lastES.onerror?.(); });
    act(() => { setEventStreamPaused(true); });
    expect(lastES.closeSpy).toHaveBeenCalledTimes(1);

    act(() => { vi.advanceTimersByTime(15000); });
    expect(onBump).not.toHaveBeenCalled();
    // Tab visibility changes while paused must NOT reopen SSE
    act(() => setVisibility('hidden'));
    act(() => setVisibility('visible'));
    expect(ESMock).toHaveBeenCalledTimes(1);

    // Resuming after sign-in reopens SSE and bumps subscribers
    act(() => { setEventStreamPaused(false); });
    expect(ESMock).toHaveBeenCalledTimes(2);
    expect(onBump).toHaveBeenCalledTimes(1);
  });

  it('reopens a stream closed for good by a proxy 502 at most once per 3 s poll, never while paused or hidden', () => {
    const onBump = vi.fn();
    renderHook(() => useEventStream(onBump));
    const ESMock = globalThis.EventSource as unknown as ReturnType<typeof vi.fn>;
    expect(ESMock).toHaveBeenCalledTimes(1);

    // Proxy returns 502: EventSource transitions to CLOSED (2) and fires onerror
    act(() => { lastES.readyState = 2; lastES.onerror?.(); });
    expect(ESMock).toHaveBeenCalledTimes(1);

    // One 3 s poll reopens at most once
    act(() => { vi.advanceTimersByTime(3000); });
    expect(ESMock).toHaveBeenCalledTimes(2);

    // Still 502 on the new socket -> waits another full 3 s before trying again
    act(() => { lastES.readyState = 2; lastES.onerror?.(); });
    act(() => { vi.advanceTimersByTime(2999); });
    expect(ESMock).toHaveBeenCalledTimes(2);
    act(() => { vi.advanceTimersByTime(1); });
    expect(ESMock).toHaveBeenCalledTimes(3);

    // Hidden tab must not reopen
    act(() => { lastES.readyState = 2; lastES.onerror?.(); });
    act(() => setVisibility('hidden'));
    act(() => { vi.advanceTimersByTime(9000); });
    expect(ESMock).toHaveBeenCalledTimes(3);

    // Visible again opens fresh socket; paused (signed out) must not reopen either
    act(() => setVisibility('visible'));
    expect(ESMock).toHaveBeenCalledTimes(4);
    act(() => { lastES.readyState = 2; lastES.onerror?.(); });
    act(() => { setEventStreamPaused(true); });
    act(() => { vi.advanceTimersByTime(9000); });
    expect(ESMock).toHaveBeenCalledTimes(4);
  });
});

describe('useEventQuery recovery', () => {
  it('clears an error without Retry when the stream breaks and comes back', async () => {
    let fail = true;
    const fetcher = vi.fn(() => (fail ? Promise.reject(new Error('502 Bad Gateway')) : Promise.resolve(['ok'])));
    const { result } = renderHook(() => useEventQuery<string[]>(fetcher, []));

    await act(async () => { await Promise.resolve(); });
    expect(result.current.error).toBe('502 Bad Gateway');

    // Stream breaks, then recovers with a version event once the board is back
    act(() => { lastES.readyState = 0; lastES.onerror?.(); });
    fail = false;
    await act(async () => {
      lastES.emit('version');
      await Promise.resolve();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.data).toEqual(['ok']);
  });

  it('clears an error without Retry and restores the stream after a proxy 502 closes it for good', async () => {
    let fail = true;
    const fetcher = vi.fn(() => (fail ? Promise.reject(new Error('502 Bad Gateway')) : Promise.resolve(['recovered'])));
    const { result } = renderHook(() => useEventQuery<string[]>(fetcher, []));
    const ESMock = globalThis.EventSource as unknown as ReturnType<typeof vi.fn>;

    await act(async () => { await Promise.resolve(); });
    expect(result.current.error).toBe('502 Bad Gateway');

    // Proxy 502 closes the EventSource for good (readyState = CLOSED = 2)
    act(() => { lastES.readyState = 2; lastES.onerror?.(); });
    fail = false;

    await act(async () => {
      vi.advanceTimersByTime(3000);
      await Promise.resolve();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.data).toEqual(['recovered']);
    expect(ESMock).toHaveBeenCalledTimes(2);

    // Once the reopened stream delivers version, fallback polling stops
    const callsBefore = fetcher.mock.calls.length;
    await act(async () => {
      lastES.emit('version');
      await Promise.resolve();
    });
    expect(fetcher.mock.calls.length).toBe(callsBefore + 1);
    act(() => { vi.advanceTimersByTime(9000); });
    expect(fetcher.mock.calls.length).toBe(callsBefore + 1);
  });
});
