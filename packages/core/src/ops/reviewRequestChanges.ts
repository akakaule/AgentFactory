import type { DB } from '../db.js';
import type { ExpectedRevision, TaskDetail } from '../types.js';
import { transaction } from '../transaction.js';
import { feedbackSchema, parse } from '../validate.js';
import { findRowByKey, toDetail, setStatus, submissionFor } from '../repo/tasks.js';
import { assertNamedSubmission, assertShownCards } from './approval.js';
import { appendActivity } from '../repo/activity.js';
import { NotFoundError, ReviewRefusedError, ValidationError } from '../errors.js';
import { nowIso } from '../time.js';
import { advanceRetryBudget } from '../repo/retry.js';
import { currentExecution, operationPhase, settleExecution } from '../repo/execution.js';

export interface RequestChangesInput {
  feedback: string; actorUserId?: number | null; actorDelegate?: string | null;
  /** The submission the human looked at, and the ids of the cards they saw. Unnamed = whatever is current. */
  expected?: ExpectedRevision | null; shown?: readonly string[] | null;
}

export function reviewRequestChanges(db: DB, key: string, input: RequestChangesInput, now: () => string = nowIso): TaskDetail {
  const { feedback } = parse(feedbackSchema, { feedback: input.feedback });
  const actorUserId = input.actorUserId ?? null;
  const actorDelegate = input.actorDelegate ?? null;
  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    if (row.status !== 'in_review') throw new ReviewRefusedError(`request changes requires in_review (got ${row.status})`, 'not_in_review');
    // A pr-review task is reviewed, never implemented — it must never reach the worker queue. This path
    // calls setStatus('queued') directly (bypassing updateStatus's guard), so the kind check lives here too.
    if (row.kind === 'pr-review')
      throw new ValidationError('a pr-review task has no implementation to send back — there is no "request changes" for a PR review');
    // a moved branch is no obstacle here: sending the task back is what helps
    if (input.expected) assertNamedSubmission(row, submissionFor(db, row), input.expected, 'the request');
    if (input.shown) assertShownCards(db, row, { ids: input.shown, areas: null }, input.expected ?? null);
    const ts = now();
    advanceRetryBudget(db, row.id, `dispatcher:${row.stage}`, ts, 'requested changes');
    setStatus(db, row.id, 'queued', ts);
    const live = currentExecution(db, row.id);
    if (live && operationPhase(live.operation) === 'queued') settleExecution(db, live.id, 'cancelled', ts, 'task re-queued');
    appendActivity(db, { taskId: row.id, type: 'feedback', actor: 'human', body: feedback, createdAt: ts, actorUserId, actorDelegate });
    appendActivity(db, { taskId: row.id, type: 'status_change', actor: 'human', fromStatus: 'in_review', toStatus: 'queued', createdAt: ts, actorUserId, actorDelegate });
    return toDetail(db, findRowByKey(db, key)!);
  });
}
