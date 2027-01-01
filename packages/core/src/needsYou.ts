import type { FailureSummary, Task } from './types.js';

/** What a task needs from the human. Ordered by how directly the human unblocks work. */
export type NeedKind = 'question' | 'review' | 'attempts' | 'setup' | 'host' | 'delivery' | 'spec';

export interface Need {
  task: Task;
  kind: NeedKind;
  /** When the wait began (ISO): the block, the failure, the delivery state change, or the last update. */
  since: string;
}

const RANK: Record<NeedKind, number> = { question: 0, review: 1, attempts: 2, setup: 3, host: 4, delivery: 5, spec: 6 };
/** A review with no AI verdict after this long is waiting on a reviewer that is not coming (the notifier's default). */
export const REVIEW_WAIT_MS = 30 * 60000;
/** A delivery that has not changed state for this long is stuck (the notifier's default). */
export const DELIVERY_WAIT_MS = 60 * 60000;

/** A failure only a human can fix (credentials, permissions, a missing tool) — same rule as the notifier. */
export function needsSetup(task: { failure?: Pick<FailureSummary, 'reason' | 'detail'> | null | undefined }): boolean {
  const f = task.failure;
  return !!f && (f.reason === 'spawn_failed' ||
    /^could not start [a-z0-9_-]+: ENOENT\b/.test(f.detail ?? '') ||
    /credentials?|authentication|unauthorized|permission|not found|missing (?:cli|checkout|token)/i.test(f.detail ?? ''));
}

/** Whether an in-review task is ready for a human: pr-review immediately, implementation once the
 *  AI review has spoken, doc stages on findings/dispute, or any review after the wait time. */
export function isReviewReady(
  task: Pick<Task, 'status' | 'kind' | 'stage' | 'aiReview' | 'updatedAt'> & { archivedAt?: string | null },
  now: number = Date.now(),
  waitMs: number = REVIEW_WAIT_MS,
): boolean {
  if (task.archivedAt || task.status !== 'in_review') return false;
  const verdict = task.aiReview?.verdict;
  const waited = now - Date.parse(task.updatedAt) >= waitMs;
  return task.kind === 'pr-review' || waited || task.aiReview?.binding === 'unverified' || (task.stage === 'implementation'
    ? verdict !== undefined && verdict !== 'pending'
    : verdict === 'findings' || verdict === 'disputed');
}

function needOf(t: Task, now: number): Need | null {
  if (t.archivedAt || t.status === 'done' || t.status === 'cancelled') return null;
  if (t.status === 'blocked') return { task: t, kind: 'question', since: t.block?.at ?? t.updatedAt };
  if (t.status !== 'backlog' && t.failure && needsSetup(t)) return { task: t, kind: 'setup', since: t.failure.at };
  if (t.status !== 'backlog' && t.failure?.skipListed) return { task: t, kind: 'attempts', since: t.failure.at };
  // bound to a worker host where no healthy dispatcher serves its workspace: it waits for a person
  if (t.status === 'queued' && t.hostHold && !t.hostHold.ready) return { task: t, kind: 'host', since: t.updatedAt };
  if (t.status === 'delivering') {
    const d = t.delivery;
    if (d?.repairExhausted) return { task: t, kind: 'attempts', since: d.stateChangedAt };
    const since = d?.stateChangedAt ?? t.updatedAt;
    if (d?.checksState === 'failing' || now - Date.parse(since) >= DELIVERY_WAIT_MS) return { task: t, kind: 'delivery', since };
    return null;
  }
  if (t.status === 'in_review') {
    return isReviewReady(t, now) ? { task: t, kind: 'review', since: t.updatedAt } : null;
  }
  if (t.status === 'backlog' && !t.parked && t.queueGate?.action === 'block') return { task: t, kind: 'spec', since: t.updatedAt };
  return null;
}

/** Every task waiting on the human, derived from task state alone: a card leaves when the task moves on. */
export function needsYou(tasks: Task[], now: number = Date.now()): Need[] {
  return tasks.map((t) => needOf(t, now)).filter((n): n is Need => n !== null)
    .sort((a, b) => RANK[a.kind] - RANK[b.kind] || a.since.localeCompare(b.since));
}

/** An inline approve is offered only where there is nothing left to read: a clean, current AI review of an
 *  implementation with a known head, no open decisions and every criterion met. Anything else opens the review. */
export function canQuickApprove(t: Task): boolean {
  const brief = t.reviewBrief;
  return t.status === 'in_review' && t.kind === 'code' && t.stage === 'implementation'
    && t.aiReview?.verdict === 'clean' && t.aiReview.binding === 'current'
    && !!t.submission?.headSha && !!brief && brief.counts.must === 0 && brief.counts.call === 0
    && brief.criteria.every((c) => c.status === 'clear');
}
