import { useCallback, useEffect, useRef, useState } from 'react';
import { useEventStream } from './useEventStream.js';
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
 * Pass a memoized `fetcher` (useCallback); changing `fetcher` triggers a fresh fetch.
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

  const refetch = useCallback(() => {
    const mine = ++gen.current;
    fetcher()
      .then((next) => {
        if (mine !== gen.current) return;
        setData(next);
        setError(null);
      })
      .catch((err: unknown) => {
        if (mine !== gen.current) return;
        if (onErrorRef.current) onErrorRef.current(err);
        else setError(errorMessage(err, 'Request failed.'));
      });
  }, [fetcher]);

  useEffect(() => {
    if (opts.resetOnChange) {
      setData(initialRef.current);
      setError(null);
    }
    refetch();
    return () => { gen.current += 1; };
  }, [refetch, opts.resetOnChange]);

  useEventStream(refetch);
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
  const sent = useRef(0);
  const shown = useRef(0);
  fetcherRef.current = fetcher;

  const refresh = useCallback(async () => {
    const mine = ++sent.current;
    try {
      const next = await fetcherRef.current();
      // Polls can overlap: an older answer never replaces a newer one.
      if (!aliveRef.current || mine < shown.current) return;
      shown.current = mine;
      setData(next);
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
