import type { DB } from '../db.js';
import type { TaskDetail } from '../types.js';
import { transaction } from '../transaction.js';
import { findRowByKey, toDetail, touch } from '../repo/tasks.js';
import { appendActivity, latestRestartMarkerActor } from '../repo/activity.js';
import { buildRestartComment } from '../failure.js';
import { NotFoundError, InvalidTransitionError, ValidationError } from '../errors.js';
import { nowIso } from '../time.js';
import { resetRetryBudget as resetRetryBudgetRow, deliveryExhaustionReported, budgetByTask } from '../repo/retry.js';

/** Who restarts: a human, or an agent that must say why. */
export type RestartBy = { actor: 'human' } | { actor: 'agent'; reason: string };

/**
 * "Restart" for a stuck (skip-listed) task: post a `restart/v1` marker that supersedes
 * the task's latest failure note. That both clears the board's skip-list chip and — because the
 * owning supervisor follows the derived failure state — makes it forget the task's burned attempts
 * and retry with a fresh budget, so no supervisor bounce is needed.
 *
 * Dispatcher failures remain `queued`; reviewer failures remain `in_review` (or `delivering` for
 * feedback evaluation); a spent delivery repair budget remains `queued` or `delivering`. Restart is status-preserving and only accepts a current skip-listed state.
 *
 * An agent may restart too, with a reason, but only once: when the task's latest restart marker is
 * an agent's, the next restart has to be a human's (which gives the agent its one restart back).
 * That keeps the attempt budget a real stop instead of something an agent can reset forever.
 */
export function restartTask(
  db: DB,
  key: string,
  actorUserId: number | null = null,
  now: () => string = nowIso,
  by: RestartBy = { actor: 'human' },
  actorDelegate: string | null = null,
): TaskDetail {
  const agentReason = by.actor === 'agent' ? by.reason.trim().replace(/\s+/g, ' ') : null;
  if (by.actor === 'agent' && !agentReason) throw new ValidationError('an agent restarting a task must give a reason');
  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    const current = toDetail(db, row);
    const failure = current.failure;
    // Legacy failure/v1 comments may omit source; queued skip-listed work historically belonged to
    // the dispatcher, so retain that compatibility while distinguishing durable watcher failures.
    const dispatcherRetry = row.status === 'queued' && failure?.skipListed === true &&
      (failure.source === 'dispatcher' || failure.source === null);
    // A spent delivery repair budget skip-lists from Queued (the final bounce) or from Delivering
    // (a later failure with no repair left: the `repair_exhausted` note). The Delivering case is
    // the durable budget-generation outcome, so a newer supervisor note cannot hide it.
    const exhaustedDelivery = row.status === 'delivering' && deliveryExhaustionReported(db, row.id);
    const deliveryRetry = exhaustedDelivery ||
      (failure?.source === 'watcher' && failure.skipListed && row.status === 'queued');
    const reviewerRetry = failure?.source === 'reviewer' && failure.skipListed &&
      (row.status === 'in_review' || row.status === 'delivering');
    if (!dispatcherRetry && !reviewerRetry && !deliveryRetry) {
      throw new InvalidTransitionError(
        `restart requires a current skip-listed supervisor failure in queued, in_review, or delivering (got ${row.status})`,
      );
    }
    if (agentReason !== null && latestRestartMarkerActor(db, row.id) === 'agent') {
      throw new InvalidTransitionError(`an agent already restarted ${key} — only a human can restart it again`);
    }
    const ts = now();
    const resetReason = agentReason !== null ? 'agent restart' : 'operator restart';
    appendActivity(db, {
      taskId: row.id,
      type: 'comment',
      actor: by.actor,
      body: buildRestartComment(agentReason !== null
        ? `agent restarted: ${agentReason}; attempt budget reset; the supervisor will retry`
        : 'operator restarted — attempt budget reset; the supervisor will retry'),
      createdAt: ts,
      actorUserId: agentReason !== null ? null : actorUserId,
      actorDelegate: agentReason !== null ? null : actorDelegate,
    });
    if (exhaustedDelivery) {
      resetRetryBudgetRow(db, row.id, 'delivery', budgetByTask(db, row.id, 'delivery')?.baseMaxAttempts ?? 2, ts, resetReason);
    }
    // The restart marker supersedes the latest failure note, so its owner's budget resets too.
    const operation = dispatcherRetry
      ? `dispatcher:${row.stage}`
      : reviewerRetry
        ? (row.status === 'delivering' ? 'reviewer:feedback-eval' : `reviewer:${row.stage}`)
        : exhaustedDelivery ? null : 'delivery';
    if (operation) resetRetryBudgetRow(db, row.id, operation, budgetByTask(db, row.id, operation)?.baseMaxAttempts ?? failure!.maxAttempts ?? 2, ts, resetReason);
    touch(db, row.id, ts); // bump updated_at so getVersion() moves and clients/dispatcher refetch
    return toDetail(db, findRowByKey(db, key)!);
  });
}
