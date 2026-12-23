import { sameRecordedProcess } from './state.js';
import type { ManagedProcessState } from './types.js';

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
export const MAX_RAPID_RESTARTS = 10; // 1s..60s waits, ~5 min total
export const STABLE_MS = 60_000;
export const WAIT_POLL_MS = 250;

export interface RestartClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const REAL_CLOCK: RestartClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type RestartDecision =
  | { action: 'restart'; delayMs: number; attempt: number }
  | { action: 'give_up'; restarts: number };

export const sameRunningEntry = (cur: ManagedProcessState | undefined, exp: ManagedProcessState): boolean =>
  Boolean(cur) && sameRecordedProcess(cur, exp) && (cur!.status ?? 'running') === 'running';

export const sameWaitingEntry = (cur: ManagedProcessState | undefined, exp: ManagedProcessState): boolean =>
  cur?.status === 'restarting' && sameRecordedProcess(cur, exp) && cur.nextRestartAt === exp.nextRestartAt;

/** Tracks consecutive quick exits and total restarts for one managed part. */
export class PartRestartTracker {
  restarts = 0;
  private rapidFailures = 0;
  constructor(public startedAtMs: number) {}

  recordExit(nowMs: number): RestartDecision {
    if (nowMs - this.startedAtMs >= STABLE_MS) this.rapidFailures = 0;
    if (this.rapidFailures >= MAX_RAPID_RESTARTS) return { action: 'give_up', restarts: this.restarts };
    const delayMs = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** this.rapidFailures++);
    return { action: 'restart', delayMs, attempt: this.restarts + 1 };
  }

  recordStart(nowMs: number): void {
    this.startedAtMs = nowMs;
    this.restarts++;
  }
}
