import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useEventStream, setEventStreamPaused } from '../../client/src/useEventStream.js';

// ── Fake EventSource ──────────────────────────────────────────────────────────

type EventListener = (ev?: Event) => void;

interface FakeES {
  listeners: Record<string, EventListener[]>;
  onerror: (() => void) | null;
  closeSpy: ReturnType<typeof vi.fn>;
  /** Fire a named event to all registered listeners */
  emit(event: string, data?: string): void;
}

function makeFakeES(): FakeES {
  const es: FakeES = {
    listeners: {},
    onerror: null,
    closeSpy: vi.fn(),
    emit(event: string, data?: string) {
      const ev = data !== undefined ? new MessageEvent(event, { data }) : undefined;
      for (const fn of es.listeners[event] ?? []) fn(ev);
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

  it('ignores the initial version handshake and duplicate versions, bumping only on real version changes', () => {
    const onBump = vi.fn();
    renderHook(() => useEventStream(onBump));

    // Initial handshake on connect carries the current board version — do not duplicate initial fetches
    act(() => { lastES.emit('version', '2026-12-17T20:00:00.000Z#10'); });
    expect(onBump).not.toHaveBeenCalled();

    // Same version repeated (e.g., reconnect with no changes) — still no redundant bump
    act(() => { lastES.emit('version', '2026-12-17T20:00:00.000Z#10'); });
    expect(onBump).not.toHaveBeenCalled();

    // New version arrives after a mutation → bump once
    act(() => { lastES.emit('version', '2026-12-17T20:00:05.000Z#11'); });
    expect(onBump).toHaveBeenCalledTimes(1);
  });
});
