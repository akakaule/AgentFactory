import { useCallback, useEffect, useRef, useState } from 'react';
import { useEventStream } from './useEventStream.js';
import { dataVersionOf } from './dataVersion.js';
import type { Task } from './types.js';

/** Extract a human-readable message from an unknown rejection value. */
export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** Shared workspace + search filter used by Board, List, and Archive views. */
export function matchesTaskFilter(task: Pick<Task, 'workspace' | 'key' | 'title' | 'spec'>, wsFilter: string, query: string): boolean {
  if (wsFilter !== 'all' && task.workspace !== wsFilter) return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    task.key.toLowerCase().includes(q) ||
    task.title.toLowerCase().includes(q) ||
    task.spec.toLowerCase().includes(q)
  );
}

/**
 * Generation-guarded async fetch synchronized with the board's SSE event stream.
 * Pass a memoized `fetcher` (useCallback); changing `fetcher` triggers a fresh fetch. `refetch` is stable and
 * always uses the current fetcher, so a callback kept from before the change cannot bring old-style data back.
 *
 * A version from the stream is skipped only when the data was read at exactly that version. While an answer is
 * on its way the comparison waits for it, so the version sent on connect does not double the first fetch.
 */
export function useEventQuery<T>(
  fetcher: () => Promise<T>,
  initial: T,
  opts: { resetOnChange?: boolean; onError?: (err: unknown) => void } = {},
): { data: T; error: string | null; setError: (e: string | null) => void; refetch: () => void } {
  const [data, setData] = useState<T>(initial);
  const [error, setError] = useState<string | null>(null);
  const gen = useRef(0);
  const initialRef = useRef(initial);
  const onErrorRef = useRef(opts.onError);
  onErrorRef.current = opts.onError;
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const inFlight = useRef(false);
  const readAt = useRef<string | null>(null);
  const awaited = useRef<string | null>(null); // the version that arrived while a fetch was in flight

  const refetch = useCallback(function fetchNow(): void {
    const mine = ++gen.current;
    inFlight.current = true;
    awaited.current = null;
    const settle = () => {
      inFlight.current = false;
      if (awaited.current !== null && awaited.current !== readAt.current) fetchNow();
    };
    fetcherRef.current()
      .then((next) => {
        if (mine !== gen.current) return;
        setData(next);
        setError(null);
        readAt.current = dataVersionOf(next);
        settle();
      })
      .catch((err: unknown) => {
        if (mine !== gen.current) return;
        if (onErrorRef.current) onErrorRef.current(err);
        else setError(errorMessage(err, 'Request failed.'));
        settle();
      });
  }, []);

  useEffect(() => {
    if (opts.resetOnChange) setData(initialRef.current);
    setError(null); // an error of the previous fetcher says nothing about this one
    refetch();
    return () => { gen.current += 1; };
  }, [fetcher, refetch, opts.resetOnChange]);

  useEventStream((version) => {
    if (version !== undefined && inFlight.current) awaited.current = version;
    else if (version === undefined || version !== readAt.current) refetch();
  });
  return { data, error, setError, refetch };
}

/**
 * Periodic polling hook for ephemeral server state outside the SSE version signal
 * (live agents, supervisor heartbeats, telemetry feed, credential health).
 */
export function usePolledQuery<T>(
  fetcher: () => Promise<T>,
  initial: T,
  intervalMs: number,
  active = true,
): { data: T; refresh: () => Promise<void> } {
  const [data, setData] = useState<T>(initial);
  const aliveRef = useRef(true);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const refresh = useCallback(async () => {
    try {
      const next = await fetcherRef.current();
      if (aliveRef.current) setData(next);
    } catch {
      // Transient polling errors keep last known data
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    if (!active) return () => { aliveRef.current = false; };
    void refresh();
    const id = setInterval(() => void refresh(), intervalMs);
    return () => {
      aliveRef.current = false;
      clearInterval(id);
    };
  }, [active, intervalMs, refresh, fetcher]);

  return { data, refresh };
}
