import type { DB } from '../db.js';
import type { TaskDetail, AddTaskMetricsInput } from '../types.js';
import { findRowByKey, toDetail } from '../repo/tasks.js';
import { insertMetric } from '../repo/metrics.js';
import { taskMetricsSchema, parse } from '../validate.js';
import { NotFoundError } from '../errors.js';
import { nowIso } from '../time.js';
import { assertExecutionOwnership } from '../repo/execution.js';
import { transaction } from '../transaction.js';
import { getModelPrices, priceUsage } from '../modelPrices.js';

/** Record a worker-reported usage report (best-effort at submit, or exact post-run). */
export function addTaskMetrics(db: DB, key: string, input: AddTaskMetricsInput, now: () => string = nowIso): TaskDetail {
  const m = parse(taskMetricsSchema, input);
  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    assertExecutionOwnership(db, row.id, key, m.executionId, { observability: true });
    // A report that names its cached tokens (Antigravity) is priced from the board table; a reported
    // cost always wins, and callers that send no cached count keep their unpriced behaviour.
    const priced = m.costUsd === undefined && m.tokensCached !== undefined && m.model
      ? priceUsage(getModelPrices(db), m.model, { tokensIn: m.tokensIn ?? 0, tokensCached: m.tokensCached, tokensOut: m.tokensOut ?? 0 })
      : undefined;
    insertMetric(db, {
      taskId: row.id,
      model: m.model ?? null,
      tokensIn: m.tokensIn ?? null,
      tokensOut: m.tokensOut ?? null,
      costUsd: m.costUsd ?? priced ?? null,
      reportedBy: m.reportedBy ?? null,
      role: m.role ?? null,
      createdAt: now(),
    });
    return toDetail(db, findRowByKey(db, key)!);
  });
}
