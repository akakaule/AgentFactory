import { useEffect, useRef } from 'react';
import { eventsUrl } from './api.js';

/**
 * ONE EventSource for the whole app, shared by every useEventStream() call site.
 * Each hook instance used to open its own /events socket — with the board, drawer,
 * archive and analytics views all subscribed, a single tab held 4-6 of the browser's
 * 6-per-host HTTP/1.1 slots and starved every other fetch (the 20s timeout in api.ts
 * treats that symptom; sharing the stream removes the cause).
 *
 * The connection opens with the first subscriber and closes with the last. While the
 * tab is hidden it is released entirely (freeing the pool slot) and reopened + bumped
 * on return. On stream errors the browser auto-reconnects; we poll all subscribers
 * every 3s until the stream recovers.
 */
type Sub = { current: () => void };
const subs = new Set<Sub>();
let es: EventSource | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let paused = false;

const bumpAll = () => { if (!paused) for (const s of subs) s.current(); };
const pollTick = () => {
  // A proxy 502 closes EventSource for good (readyState 2); reopen at most once per 3 s poll.
  if (!paused && es?.readyState === 2 && document.visibilityState !== 'hidden') { es.close(); es = null; open(); }
  bumpAll();
};
const startPolling = () => { if (!paused && !pollTimer) pollTimer = setInterval(pollTick, 3000); };
const stopPolling = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } };
const open = () => {
  if (paused || es) return;
  es = new EventSource(eventsUrl());
  es.addEventListener('version', () => { stopPolling(); bumpAll(); });
  es.addEventListener('open', () => stopPolling());
  es.onerror = () => { startPolling(); }; // browser auto-reconnects EventSource; poll meanwhile
};
const close = () => { es?.close(); es = null; stopPolling(); };
const onVisibility = () => {
  if (document.visibilityState === 'hidden') close();
  else if (!paused) { open(); bumpAll(); }
};

/** Pause SSE + fallback polling when unauthorized (token mode) so 401s never trigger a poll storm. */
export function setEventStreamPaused(next: boolean): void {
  if (paused === next) return;
  paused = next;
  if (paused) {
    close();
  } else if (subs.size > 0 && document.visibilityState !== 'hidden') {
    open();
    bumpAll();
  }
}

function subscribe(sub: Sub): () => void {
  subs.add(sub);
  if (subs.size === 1) {
    if (!paused && document.visibilityState !== 'hidden') open();
    document.addEventListener('visibilitychange', onVisibility);
  }
  return () => {
    subs.delete(sub);
    if (subs.size === 0) {
      document.removeEventListener('visibilitychange', onVisibility);
      close();
    }
  };
}

export function useEventStream(onBump: () => void): void {
  const cb = useRef(onBump);
  cb.current = onBump;
  useEffect(() => subscribe(cb), []);
}
