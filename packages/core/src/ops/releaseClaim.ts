import type { DB } from '../db.js';
import type { TaskDetail } from '../types.js';
import { transaction } from '../transaction.js';
import { assertTransition } from '../transitions.js';
import { findRowByKey, toDetail, setStatus } from '../repo/tasks.js';
import { appendActivity } from '../repo/activity.js';
import { endSession } from '../repo/agentSessions.js';
import { NotFoundError, InvalidTransitionError } from '../errors.js';
import { nowIso } from '../time.js';
import { currentExecution, settleExecution } from '../repo/execution.js';
import { recordRetryFailure, settleRetry } from '../repo/retry.js';

export interface ReleaseClaimOpts { staleBefore?: string | undefined; agentSessionId?: number | undefined; attempt?: number | undefined; maxAttempts?: number | undefined }

/**
 * Release a stranded `in_progress` claim back to `queued` — the SYSTEM recovery action behind the
 * dispatcher's crash/timeout reaper and the stale-claim scan. Semantically this is the human
 * claim-recovery edge (`in_progress → queued, by 'human'`), but callers are supervisors, not
 * humans: centralizing it here means a service principal never has to assert `actor: 'human'`
 * over the network (the #45 actor-from-token rule), and the activity body carries the
 * `system-reap` stamp so a reaped release is distinguishable from a human's manual one.
 *
 * The row is read INSIDE the transaction (delivery.ts pattern): five processes share this DB, and
 * the release must never race a concurrent settle into logging a stale from_status.
 */
export function releaseClaim(db: DB, key: string, now: () => string = nowIso, executionId?: string, stale?: ReleaseClaimOpts): TaskDetail {
  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    if (row.status !== 'in_progress')
      throw new InvalidTransitionError(`release requires an in_progress claim (got ${row.status}): ${key}`);
    const current = currentExecution(db, row.id);
    if (executionId !== undefined ? current?.id !== executionId : current !== undefined)
      throw new InvalidTransitionError(`execution ${executionId} is not the current execution for ${key}`);
    if (stale?.staleBefore !== undefined) {
      const live = db.prepare('SELECT id, heartbeat_at FROM agent_session WHERE task_id = ? AND ended_at IS NULL').get(row.id) as { id: number; heartbeat_at: string } | undefined;
      if (stale.agentSessionId !== undefined && live?.id !== stale.agentSessionId) throw new InvalidTransitionError(`stale claim session changed for ${key}`);
      const seen = live?.heartbeat_at ?? row.claimed_at;
      if (!seen || Date.parse(seen) > Date.parse(stale.staleBefore)) throw new InvalidTransitionError(`claim is no longer stale for ${key}`);
    }
    assertTransition('in_progress', 'queued', 'human');
    const ts = now();
    setStatus(db, row.id, 'queued', ts);
    if (current) {
      settleExecution(db, current.id, 'failed', ts, 'claim released for retry');
      if (current.retry_id) settleRetry(db, current.retry_id, 'failed', ts, 'claim released for retry');
      else if (stale?.attempt !== undefined) recordRetryFailure(db, row.id, { operation: `dispatcher:${row.stage}`, maxAttempts: stale.maxAttempts ?? 2, attempt: stale.attempt }, ts, 'stale claim reclaimed');
    }
    appendActivity(db, {
      taskId: row.id, type: 'status_change', actor: 'human',
      fromStatus: 'in_progress', toStatus: 'queued', createdAt: ts,
      body: `system-reap: released a stranded claim${current ? ` (run ${current.id})` : ''}`,
    });
    // the abandoned worker's live session ends with the claim (same as the manual release path)
    endSession(db, row.id, ts);
    return toDetail(db, findRowByKey(db, key)!);
  });
}
