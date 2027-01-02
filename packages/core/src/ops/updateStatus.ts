import type { DB } from '../db.js';
import type { TaskDetail, Status, Actor, ExpectedRevision } from '../types.js';
import { transaction } from '../transaction.js';
import { assertTransition } from '../transitions.js';
import { findRowByKey, failureFor, intakeForTask, toDetail, setStatus, type TaskRow } from '../repo/tasks.js';
import { buildRestartComment } from '../failure.js';
import { intakeQueueGate } from '../intake.js';
import { getIntakeSettings } from './intakeSettings.js';
import { appendActivity } from '../repo/activity.js';
import { endSession, liveSessionId } from '../repo/agentSessions.js';
import { NotFoundError, InvalidTransitionError, ValidationError } from '../errors.js';
import { nowIso } from '../time.js';
import { assertExecutionOwnership, currentExecution, hasTaskBegun, liveExecutions, operationPhase, settleExecution } from '../repo/execution.js';
import { reconcileMergedDelivery } from './delivery.js';
import { deliveryRowFor, spentPrsFor, upsertDelivery } from '../repo/delivery.js';
import { latestPrLinkUrl } from '../repo/links.js';
import { advanceRetryBudget, settleRetry } from '../repo/retry.js';
import { approvalNeedsReason, assertApprovableRevision, auditUnknownFreshness } from './approval.js';

export function updateStatus(db: DB, key: string, status: Status, actor: Actor, now: () => string = nowIso, actorUserId: number | null = null, note?: string, executionId?: string, expected: ExpectedRevision | null = null, actorDelegate: string | null = null, agentSessionId: number | null = null): TaskDetail {
  const requestedFrom = findRowByKey(db, key)?.status;
  return transaction(db, () => updateStatusWithinTransaction(db, key, status, actor, now, actorUserId, note, requestedFrom, executionId, expected, actorDelegate, agentSessionId));
}

/**
 * The caller must hold a write transaction, so related audit writes commit atomically.
 * `requestedFrom` is the status the caller saw before opening the transaction (defaults to the
 * current one), letting a stale human retry detect a repair the watcher completed meanwhile.
 * `expected` names the submission (and head) a human closing a review by status looked at; a
 * replacement submission or another head is refused, exactly as on the approve action. It is
 * required whenever the review has a tracked submission (only historical tasks may omit it).
 * `agentSessionId` names the session a human reassigns: refused unless that session holds the task now.
 */
export function updateStatusWithinTransaction(db: DB, key: string, status: Status, actor: Actor, now: () => string = nowIso, actorUserId: number | null = null, note?: string, requestedFrom?: Status, executionId?: string, expected: ExpectedRevision | null = null, actorDelegate: string | null = null, agentSessionId: number | null = null): TaskDetail {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    if (agentSessionId !== null) assertSessionHoldsTask(db, row, agentSessionId);
    // An agent cancelling work that has not begun acts on a task it does not own, so no execution
    // fence applies (a worker's own fence names its claimed task); the task must be untouched instead.
    if (actor === 'agent' && status === 'cancelled') assertAgentCancellable(db, row, note);
    // Queueing a backlog task is the same kind of move: nobody has claimed it, so there is no
    // execution to prove. The queue gate and a stated reason stand in for the fence.
    else if (actor === 'agent' && status === 'queued' && row.status === 'backlog') assertAgentQueueable(db, row, note);
    else if (actor === 'agent') assertExecutionOwnership(db, row.id, key, executionId, { requireRunning: true });
    // archived tasks are immutable for state — without this, done → queued would reopen
    // a task the board no longer shows
    if (row.archived_at !== null)
      throw new InvalidTransitionError(`an archived task cannot change status — unarchive it first: ${key}`);
    // a doc-stage review closes via the approve action (which advances the stage and
    // re-queues) — a raw status move to done would skip the stage machine entirely
    if (row.status === 'in_review' && status === 'done' && row.stage !== 'implementation')
      throw new InvalidTransitionError(`a ${row.stage}-stage review is approved via the approve action, not a status move`);
    // Kind gating (the TRANSITIONS table has no kind axis): a 'pr-review' task is reviewed and never
    // implemented, so it must NEVER enter the worker queue — from backlog, a send-back, or a reopen.
    // (The dispatcher would otherwise claim it and spawn a worker to "implement" a teammate's PR.)
    if (status === 'queued' && row.kind === 'pr-review')
      throw new ValidationError('a pr-review task is reviewed, not implemented — it cannot be queued (move it to in_review)');
    // The straight-into-review edges (born from backlog, rescued from a stray queue, reopened from
    // done) are pr-review-only — a 'code' task can never skip implementation by jumping to review.
    if (status === 'in_review' && row.kind !== 'pr-review' && (row.status === 'backlog' || row.status === 'queued' || row.status === 'done' || row.status === 'cancelled'))
      throw new ValidationError(`only a pr-review task moves straight to review (got kind '${row.kind}')`);
    // The agent in_review → queued edge exists solely for the doc-stage auto-approve
    // (ops/approval.ts) — as a raw status move it would let an agent dodge its own review.
    if (row.status === 'in_review' && status === 'queued' && actor === 'agent')
      throw new InvalidTransitionError('an agent cannot send a review back to the queue — reviews close via the approve/request-changes actions');
    // Likewise the agent in_review → delivering edge belongs to the auto-approve policy alone.
    if (row.status === 'in_review' && status === 'delivering' && actor === 'agent')
      throw new InvalidTransitionError('an agent cannot approve its own review — only the auto-approve policy routes a review to delivering');
    if (status === 'done' && actor === 'agent')
      throw new InvalidTransitionError('agent completion requires delivery reconciliation, not a raw status move');
    // A human closing a review by status is an approval: it can't skip the reason the approve action requires.
    if (row.status === 'in_review' && (status === 'done' || status === 'delivering') && actor === 'human' && approvalNeedsReason(db, row))
      throw new ValidationError('approving over must-fix issues or open decisions needs a reason — use the approve action');
    // ...nor the revision gate: a branch observed at a new head since submit is not approvable by any
    // route, and a named submission that was replaced meanwhile is refused rather than approved.
    const approved = row.status === 'in_review' && (status === 'done' || status === 'delivering') && actor === 'human'
      ? assertApprovableRevision(db, row, expected, true) : null;
    // A retry already in flight must not reopen a repair that the watcher just completed.
    if (status === 'queued' && actor === 'human' && (requestedFrom ?? row.status) !== 'done' && row.status === 'done'
      && deliveryRowFor(db, row.id)?.pr_state === 'merged') return toDetail(db, row);
    assertTransition(row.status, status, actor);
    if (row.status === 'queued' && status === 'backlog') assertDequeueable(db, row, actorDelegate);
    const ts = now();
    // Pulling an approved delivery back explicitly starts new work, as does reopening done or cancelled.
    if (status === 'queued' && actor === 'human' && (row.status === 'delivering' || row.status === 'done' || row.status === 'cancelled'))
      db.prepare('DELETE FROM task_delivery WHERE task_id = ?').run(row.id);
    if ((status === 'queued' || status === 'in_progress') && reconcileMergedDelivery(db, row, ts))
      return toDetail(db, findRowByKey(db, key)!);
    setStatus(db, row.id, status, ts);
    // A raw approval keeps the approve action's revision binding: a delivery row surviving an
    // earlier episode is re-seeded for this submission exactly as a re-approval does — a fresh
    // observation and an advanced fence, so a provider request started under the previous
    // approval cannot land on this one (beginDelivery binds a freshly seeded row). An unknown
    // freshness is audited, and the note names what was approved.
    const surviving = approved && status === 'delivering' ? deliveryRowFor(db, row.id) : undefined;
    if (approved && surviving)
      upsertDelivery(db, row.id, { provider: surviving.provider, branch: row.branch ?? surviving.branch, prUrl: latestPrLinkUrl(db, row.id, spentPrsFor(db, row.id, row.status)),
        submissionId: approved.id, approvedHeadSha: approved.headSha }, ts);
    auditUnknownFreshness(db, row, approved, ts, actorUserId, actorDelegate);
    const approvedNote = approved ? `approved submission #${approved.id} at ${approved.headSha ? approved.headSha.slice(0, 7) : 'an unknown revision'}` : '';
    const reassignedId = agentSessionId !== null ? currentExecution(db, row.id)?.id : undefined;
    const reassignNote = agentSessionId !== null ? `reassigned from Live view${reassignedId ? ` (run ${reassignedId})` : ''}` : '';
    // `note` rides in the status_change body — e.g. an agent's reason when moving to `blocked`.
    // The drawer surfaces it as the focused block reason; empty when omitted (legacy behavior).
    appendActivity(db, { taskId: row.id, type: 'status_change', actor, fromStatus: row.status, toStatus: status, body: [note?.trim() || '', approvedNote, reassignNote].filter(Boolean).join('; '), createdAt: ts, actorUserId, actorDelegate });
    // Releasing a stranded claim (in_progress → queued by a human) abandons the worker — end its
    // orphaned live session so it clears from the Live view immediately, even if the dispatcher
    // that would normally reap it is down. Idempotent (the dispatcher's reap also calls this).
    if (row.status === 'in_progress' && status === 'queued' && actor === 'human') endSession(db, row.id, ts);
    // Re-entering the queue ends whatever claim came before (a human release, an unblock): retire
    // that worker's fence too, so its late output is stale and it does not block the next claimant.
    if (status === 'queued') {
      const live = currentExecution(db, row.id);
      if (live && operationPhase(live.operation) === 'queued') settleExecution(db, live.id, 'cancelled', ts, 'task re-queued');
    }
    // Cancelling drops whatever is running on the task — a worker, a review, a visualization or a
    // feedback evaluation. Settling its execution fences its late writes, and settling its attempt
    // as cancelled refunds the retry it never finished; the supervisor kills the process next tick.
    if (status === 'cancelled') {
      endSession(db, row.id, ts);
      for (const live of liveExecutions(db, row.id))
        if (!(live.retry_id && settleRetry(db, live.retry_id, 'cancelled', ts, 'task cancelled')))
          settleExecution(db, live.id, 'cancelled', ts, 'task cancelled');
    }
    // A human unblocking or reopening a task hands the worker new work, not another retry of the
    // rounds that ended there — without a fresh budget the dispatcher silently skips it. (Releasing
    // a stranded claim above is still a retry and keeps counting.)
    if (status === 'queued' && actor === 'human' && (row.status === 'blocked' || row.status === 'done' || row.status === 'cancelled')) {
      advanceRetryBudget(db, row.id, `dispatcher:${row.stage}`, ts, 'human re-queue');
      const failure = failureFor(db, row.id);
      if (failure && (failure.source === 'dispatcher' || failure.source === null)) {
        appendActivity(db, {
          taskId: row.id, type: 'comment', actor: 'human',
          body: buildRestartComment('re-queued by a person — fresh attempt budget'),
          createdAt: ts, actorUserId, actorDelegate,
        });
      }
    }
    return toDetail(db, findRowByKey(db, key)!);
}

/**
 * A reassign releases the session the person saw, not whoever has the task by now. The claim counts
 * too: an answered block leaves the old session open while the next worker is starting.
 */
function assertSessionHoldsTask(db: DB, row: TaskRow, agentSessionId: number): void {
  if (row.status !== 'in_progress')
    throw new InvalidTransitionError(`${row.key} was not reassigned: it is no longer in progress (now ${row.status}).`);
  const live = liveSessionId(db, row.id);
  if (row.claimed_at === null || live !== agentSessionId)
    throw new InvalidTransitionError(`${row.key} was not reassigned: the session you chose is no longer current.${row.claimed_at !== null && live !== undefined ? ' Another session has the task now.' : ''}`);
}

/**
 * Moving a queued task back to Backlog is a person-only action ("not now"), allowed only while
 * nobody holds the task (no live execution, no live reservation) and no pull request delivery is
 * still open or waited for. Checked inside the move's transaction so a concurrent claim wins or
 * loses cleanly.
 */
function assertDequeueable(db: DB, row: TaskRow, actorDelegate: string | null): void {
  if (actorDelegate !== null)
    throw new InvalidTransitionError('Only a person can move a queued task back to Backlog.');
  const live = liveExecutions(db, row.id);
  if (live.some((e) => e.state === 'running'))
    throw new InvalidTransitionError(`${row.key} cannot move to Backlog while a live execution is running on it.`);
  if (live.length > 0)
    throw new InvalidTransitionError(`${row.key} cannot move to Backlog because a dispatcher has reserved it to start a worker.`);
  const d = deliveryRowFor(db, row.id);
  if (d && d.pr_state !== 'merged' && d.pr_state !== 'closed') {
    const pr = d.pr_state === 'not_found' ? null : d.pr_id ?? d.pr_url; // one kept there goes into another branch
    throw new InvalidTransitionError(pr
      ? `${row.key} cannot move to Backlog while pull request ${pr} is still open.`
      : `${row.key} cannot move to Backlog while its delivery on ${d.branch} is still waiting for a pull request.`);
  }
}

/**
 * An agent may cancel only a task no one has started: in backlog or queued, with no claim ever
 * recorded and no live reservation (a dispatcher about to spawn a worker). It must say why, since
 * the reason is all a human sees when deciding whether to reopen it.
 */
function assertAgentCancellable(db: DB, row: TaskRow, note: string | undefined): void {
  const begun = (row.status !== 'backlog' && row.status !== 'queued') || hasTaskBegun(db, row.id);
  if (begun) throw new InvalidTransitionError(`${row.key} has already begun (${row.status}) — only a human can cancel it`);
  if (!note?.trim()) throw new ValidationError('an agent cancelling a task must give a reason');
}

/**
 * An agent may queue a backlog task when Task Intelligence allows it outright. A flagged task is
 * refused in both gate modes: 'block' refuses everyone, and the 'acknowledge' override is a
 * human's call, so an agent cannot give it. The agent must say why it queues the task (typically
 * who asked), since that note is the only trace of the decision on the board.
 */
function assertAgentQueueable(db: DB, row: TaskRow, note: string | undefined): void {
  if (!note?.trim()) throw new ValidationError('an agent queueing a task must give a reason');
  if (row.kind !== 'code') return; // a pr-review task is refused below, like any attempt to queue one
  const gate = intakeQueueGate(intakeForTask(db, row), getIntakeSettings(db), row.workspace_name);
  if (gate.action === 'allow') return;
  const reasons = gate.reasons.map((r) => r.message).join('; ');
  throw new InvalidTransitionError(gate.action === 'block'
    ? `Task Intelligence blocks queueing: ${reasons}`
    : `queueing ${row.key} needs a human's acknowledgment: ${reasons}`);
}
