import type { Task } from './types.js';
import { STATUS_LABELS } from './status.js';
import { queueBlockMessage } from './queueGate.js';

/** A selected task a bulk action leaves alone, and why. */
export interface Skipped { key: string; reason: string }

export interface QueuePlan {
  tasks: Task[];
  /** How many of `tasks` Task Intelligence flagged: queueing them acknowledges the flags. */
  flagged: number;
  skipped: Skipped[];
}

export interface CancelPlan {
  tasks: Task[];
  /** How many of `tasks` are past the queue, so cancelling stops live or finished work. */
  started: number;
  skipped: Skipped[];
}

/**
 * Why a task cannot be queued from a bulk action, or null when it can. Only work that has not
 * begun is queued this way (backlog, or reopening a cancelled task), as the board's Queue and
 * Reopen buttons do; sending back a review or releasing a claim stays a per-task decision.
 */
export function whyNotQueueable(t: Task): string | null {
  if (t.archivedAt) return 'archived';
  if (t.status !== 'backlog' && t.status !== 'cancelled') return `already ${STATUS_LABELS[t.status].toLowerCase()}`;
  if (t.kind === 'pr-review') return 'a PR review goes back to review, not the queue';
  const blocked = queueBlockMessage(t);
  if (blocked) return blocked;
  if (t.queueGate?.action === 'acknowledge' && !t.intake) return 'Task Intelligence wants an acknowledgment; queue it from the task';
  return null;
}

export function whyNotCancellable(t: Task): string | null {
  if (t.archivedAt) return 'archived';
  if (t.status === 'cancelled') return 'already cancelled';
  return null;
}

function split(selected: Task[], why: (t: Task) => string | null): { tasks: Task[]; skipped: Skipped[] } {
  const tasks: Task[] = [];
  const skipped: Skipped[] = [];
  for (const t of selected) {
    const reason = why(t);
    if (reason === null) tasks.push(t);
    else skipped.push({ key: t.key, reason });
  }
  return { tasks, skipped };
}

export function queuePlan(selected: Task[]): QueuePlan {
  const { tasks, skipped } = split(selected, whyNotQueueable);
  return { tasks, skipped, flagged: tasks.filter((t) => t.queueGate?.action === 'acknowledge').length };
}

export function cancelPlan(selected: Task[]): CancelPlan {
  const { tasks, skipped } = split(selected, whyNotCancellable);
  return { tasks, skipped, started: tasks.filter((t) => t.status !== 'backlog' && t.status !== 'queued').length };
}

/** The acknowledgment a flagged task's queue request carries: the assessment revision the human saw. */
export function queueAcknowledgment(t: Task): { expectedRevision: string } | undefined {
  return t.queueGate?.action === 'acknowledge' && t.intake ? { expectedRevision: t.intake.assessment.sourceRevision } : undefined;
}

export interface BulkOutcome { done: string[]; failed: Array<{ key: string; message: string }> }

/** One request at a time, in list order: each move is its own audited transition, and one
 *  refusal (a task that moved meanwhile) must not stop the rest. */
export async function runBulk(tasks: Task[], act: (t: Task) => Promise<unknown>): Promise<BulkOutcome> {
  const outcome: BulkOutcome = { done: [], failed: [] };
  for (const t of tasks) {
    try {
      await act(t);
      outcome.done.push(t.key);
    } catch (e) {
      outcome.failed.push({ key: t.key, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return outcome;
}

export const plural = (n: number, word = 'task'): string => `${n} ${word}${n === 1 ? '' : 's'}`;

export function outcomeMessage(verb: 'Queued' | 'Cancelled', o: BulkOutcome): string {
  const failed = o.failed.length === 0 ? '' : ` ${o.failed.length} failed: ${o.failed.map((f) => `${f.key}: ${f.message}`).join('; ')}`;
  return `${verb} ${plural(o.done.length)}.${failed}`;
}
