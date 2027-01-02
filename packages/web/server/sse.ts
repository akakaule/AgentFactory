import { streamSSE, type SSEStreamingApi } from 'hono/streaming';
import type { Hono } from 'hono';
import type { Core } from './types.js';

interface Subscriber {
  stream: SSEStreamingApi;
  lastSent: string | null;
  send: (event: 'version' | 'ping', data: string) => void;
  close: () => void;
}

const DEFAULT_KEEPALIVE_MS = 15_000;
const SETTLE_EVERY_MS = 60_000;

export function registerSse(app: Hono, core: Core, intervalMs = 1000): void {
  const subscribers = new Set<Subscriber>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastVersion: string | null = null;
  let idleTicks = 0;
  let settledAt = 0;
  // Send a keepalive ping roughly every 15s in production (1000ms poll interval), and every idle
  // tick for fast test intervals (< 1000ms) so short stream-drain helpers exit cleanly.
  const pingEveryTicks = intervalMs >= 1000 ? Math.max(1, Math.round(DEFAULT_KEEPALIVE_MS / intervalMs)) : 1;

  const stopIfEmpty = (): void => {
    if (subscribers.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
      idleTicks = 0;
    }
  };

  const poll = (): void => {
    for (const sub of [...subscribers]) {
      if (sub.stream.closed || sub.stream.aborted) sub.close();
    }
    if (subscribers.size === 0) {
      stopIfEmpty();
      return;
    }

    let version: string;
    try {
      // time alone changes no row: settle the merge-commit records whose hours are over, so that it does
      if (Date.now() - settledAt >= SETTLE_EVERY_MS) { settledAt = Date.now(); core.settleDuePostMerges(); }
      version = String(core.getVersion());
    } catch {
      // Transient SQLITE_BUSY or DB contention must never kill connected SSE streams.
      return;
    }

    let broadcastedVersion = false;
    for (const sub of [...subscribers]) {
      if (sub.lastSent !== version) {
        sub.lastSent = version;
        sub.send('version', version);
        broadcastedVersion = true;
      }
    }

    if (version !== lastVersion || broadcastedVersion) {
      lastVersion = version;
      idleTicks = 0;
      return;
    }

    idleTicks += 1;
    if (idleTicks >= pingEveryTicks) {
      idleTicks = 0;
      for (const sub of [...subscribers]) sub.send('ping', '1');
    }
  };

  const ensurePolling = (): void => {
    if (timer !== null || subscribers.size === 0) return;
    timer = setInterval(poll, intervalMs);
    timer.unref?.();
  };

  app.get('/events', (c) =>
    streamSSE(c, async (stream) => {
      let initial: string | null = null;
      try {
        initial = String(core.getVersion());
        if (subscribers.size === 0) lastVersion = initial;
      } catch {
        // Fall back to the last known version if available; the shared poller will recover on the next tick.
        initial = lastVersion;
      }

      if (initial !== null) {
        await stream.writeSSE({ event: 'version', data: initial });
      }
      if (stream.closed || stream.aborted) return;

      await new Promise<void>((resolve) => {
        let closed = false;
        let chain: Promise<void> = Promise.resolve();
        const close = (): void => {
          if (closed) return;
          closed = true;
          subscribers.delete(sub);
          stopIfEmpty();
          resolve();
        };
        const sub: Subscriber = {
          stream,
          lastSent: initial,
          send: (event, data) => {
            if (closed || stream.closed || stream.aborted) {
              close();
              return;
            }
            chain = chain
              .then(() => stream.writeSSE({ event, data }))
              .catch(() => { close(); });
          },
          close,
        };
        stream.onAbort(close);
        subscribers.add(sub);
        ensurePolling();
      });
    }),
  );
}
