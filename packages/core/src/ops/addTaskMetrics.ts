import type { DB } from '../db.js';
import type { TaskDetail, AddTaskMetricsInput } from '../types.js';
import { findRowByKey, toDetail } from '../repo/tasks.js';
import { insertMetric, SELF_REPORTER_PREFIX, isSelfReporter, hasMeasuredWorkerMetrics, deleteSelfMetrics } from '../repo/metrics.js';
import { taskMetricsSchema, parse } from '../validate.js';
import { NotFoundError, InvalidTransitionError } from '../errors.js';
import { nowIso } from '../time.js';
import { assertExecutionOwnership, executionById, isLatestOfPhase, latestWorkerExecution, operationPhase } from '../repo/execution.js';
import { transaction } from '../transaction.js';
import { getModelPrices, priceUsage } from '../modelPrices.js';

/** Record a worker-reported usage report (best-effort at submit, or exact post-run). */
export function addTaskMetrics(db: DB, key: string, input: AddTaskMetricsInput, now: () => string = nowIso): TaskDetail {
  const m = parse(taskMetricsSchema, input);
  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    const own = m.executionId !== undefined ? executionById(db, m.executionId) : assertExecutionOwnership(db, row.id, key, undefined, { observability: true });
    if (m.executionId !== undefined && own?.task_id !== row.id) throw new InvalidTransitionError(`execution ${m.executionId} is not the current execution for ${key}`);
    const ts = now();
    const workerExec = own && operationPhase(own.operation) === 'queued' ? own : latestWorkerExecution(db, row.id, ts);
    let reportedBy = m.reportedBy ?? null;
    let model = m.model ?? null;
    if (m.role === 'worker' && isSelfReporter(m.reportedBy) && workerExec) {
      if (hasMeasuredWorkerMetrics(db, row.id, workerExec.reserved_at)) return toDetail(db, row);
      deleteSelfMetrics(db, row.id, workerExec.id);
      reportedBy = `${SELF_REPORTER_PREFIX}${workerExec.id}`;
    } else if (m.role === 'worker' && (m.tokensIn !== undefined || m.tokensOut !== undefined) && m.reportedBy !== undefined && workerExec && workerExec.state !== 'reserved' && workerExec.state !== 'running') {
      const prev = deleteSelfMetrics(db, row.id, workerExec.id);
      if (model === null) model = prev;
    }
    // A report that names its cached tokens (Antigravity) is priced from the board table; a reported
    // cost always wins, and callers that send no cached count keep their unpriced behaviour.
    const priced = m.costUsd === undefined && m.tokensCached !== undefined && m.model
      ? priceUsage(getModelPrices(db), m.model, { tokensIn: m.tokensIn ?? 0, tokensCached: m.tokensCached, tokensOut: m.tokensOut ?? 0 })
      : undefined;
    const ownTime = () => (db.prepare('SELECT started_at FROM agent_session WHERE task_id = ? AND execution_id = ? ORDER BY id DESC LIMIT 1').get(row.id, workerExec!.id) as { started_at: string } | undefined)?.started_at
      ?? workerExec!.heartbeat_at ?? workerExec!.started_at ?? workerExec!.reserved_at;
    const createdAt = m.role === 'worker' && m.reportedBy !== undefined && !isSelfReporter(m.reportedBy) && own !== undefined && own === workerExec && !isLatestOfPhase(db, workerExec) ? ownTime() : ts;
    insertMetric(db, {
      taskId: row.id,
      model,
      tokensIn: m.tokensIn ?? null,
      tokensOut: m.tokensOut ?? null,
      costUsd: m.costUsd ?? priced ?? null,
      reportedBy,
      role: m.role ?? null,
      createdAt,
    });
    return toDetail(db, findRowByKey(db, key)!);
  });
}
