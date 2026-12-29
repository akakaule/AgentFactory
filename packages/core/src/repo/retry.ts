import { randomUUID } from 'node:crypto';
import type { DB } from '../db.js';
import type { RetryAttemptState, RetryBudget, RetryOperation, RetryReservation } from '../types.js';
import { latestAiReviewComments, latestFailureComments, latestRestartMarkerIds, latestResultIds } from './activity.js';
import { parseFailureComment } from '../failure.js';

export const MAX_QUOTA_REFUNDS = 3;

interface BudgetRow {
  id: number; task_id: number; operation: string; generation: number; max_attempts: number;
  quota_refunds: number; attempts_used: number; created_at: string;
}

const effectiveMax = (r: Pick<BudgetRow, 'max_attempts' | 'quota_refunds'>): number => r.max_attempts + (r.quota_refunds ?? 0);

export interface AttemptRow {
  id: string; task_id: number; operation: string; generation: number; attempt: number;
  max_attempts: number; state: RetryAttemptState; reserved_at: string;
}

function reservationFromRow(row: AttemptRow, taskKey: string): RetryReservation {
  return {
    id: row.id, taskKey, operation: row.operation, generation: row.generation,
    attempt: row.attempt, maxAttempts: row.max_attempts, state: row.state, reservedAt: row.reserved_at,
  };
}

export function activeRetryAttempt(db: DB, taskId: number, operation: RetryOperation): AttemptRow | null {
  const row = db.prepare(
    `SELECT a.id, b.task_id, b.operation, b.generation, a.attempt, (b.max_attempts + b.quota_refunds) AS max_attempts, a.state, a.reserved_at
       FROM retry_attempt a JOIN retry_budget b ON b.id = a.budget_id
      WHERE b.task_id = ? AND b.operation = ? AND a.state IN ('reserved','running') ORDER BY a.attempt DESC LIMIT 1`,
  ).get(taskId, operation) as AttemptRow | undefined;
  return row ?? null;
}

export function markRetryRunning(db: DB, reservation: RetryReservation): RetryReservation {
  db.prepare(`UPDATE retry_attempt SET state = 'running' WHERE id = ? AND state = 'reserved'`).run(reservation.id);
  return { ...reservation, state: 'running' };
}

function nextAttempt(db: DB, budgetId: number): number {
  const row = db.prepare(
    `SELECT MAX(a.attempt) AS max_attempt, b.attempts_used AS attempts_used
       FROM retry_budget b
       LEFT JOIN retry_attempt a ON a.budget_id = b.id
      WHERE b.id = ?
      GROUP BY b.id`,
  ).get(budgetId) as unknown as { max_attempt: number | null; attempts_used: number };
  return row.max_attempt === null ? row.attempts_used : Math.max(row.max_attempt + 1, row.attempts_used);
}

function currentBudgetRow(db: DB, taskId: number, operation: RetryOperation): BudgetRow | undefined {
  return db.prepare(
    `SELECT * FROM retry_budget WHERE task_id = ? AND operation = ? ORDER BY generation DESC LIMIT 1`,
  ).get(taskId, operation) as BudgetRow | undefined;
}

/** Recover only attempt data that is explicitly present in a legacy failure marker. */
function legacyBudgetSeed(db: DB, taskId: number, operation: RetryOperation): { used: number; max: number } | null {
  const source = operation === 'delivery'
    ? 'watcher'
    : operation.startsWith('dispatcher:')
      ? 'dispatcher'
      : operation.startsWith('reviewer:')
        ? 'reviewer'
        : null;
  if (!source) return null;
  const comment = latestFailureComments(db, [taskId]).get(taskId);
  if (!comment) return null;
  const parsed = parseFailureComment(comment.body);
  if (!parsed || parsed.source !== source || parsed.attempt === null || parsed.maxAttempts === null) return null;
  const superseded = Math.max(
    latestResultIds(db, [taskId]).get(taskId) ?? 0,
    latestAiReviewComments(db, [taskId]).get(taskId)?.id ?? 0,
    latestRestartMarkerIds(db, [taskId]).get(taskId) ?? 0,
  ) > comment.id;
  if (superseded) return null;
  return { used: Math.max(0, Math.min(parsed.attempt, parsed.maxAttempts)), max: parsed.maxAttempts };
}

/** Must be called inside an already-open transaction. */
export function ensureRetryBudget(
  db: DB,
  taskId: number,
  operation: RetryOperation,
  maxAttempts: number,
  now: string,
  resetReason: string | null = null,
): BudgetRow {
  const current = currentBudgetRow(db, taskId, operation);
  if (current) return current;
  const legacy = legacyBudgetSeed(db, taskId, operation);
  const max = legacy?.max ?? maxAttempts;
  const used = legacy?.used ?? 0;
  db.prepare(
    `INSERT INTO retry_budget(task_id, operation, generation, max_attempts, attempts_used, created_at, reset_reason)
     VALUES (?, ?, 1, ?, ?, ?, ?)`,
  ).run(taskId, operation, max, used, now, resetReason);
  return currentBudgetRow(db, taskId, operation)!;
}

export function budgetByTask(db: DB, taskId: number, operation: RetryOperation): RetryBudget | null {
  const row = currentBudgetRow(db, taskId, operation);
  if (!row) return null;
  const max = effectiveMax(row);
  return {
    taskKey: String(taskId), operation: row.operation, generation: row.generation,
    maxAttempts: max, baseMaxAttempts: row.max_attempts, quotaRefunds: row.quota_refunds,
    attemptsUsed: row.attempts_used,
    remaining: Math.max(0, max - row.attempts_used),
    exhausted: row.attempts_used >= max,
  };
}

/** Reserve one slot atomically. The caller must already hold the core write transaction. */
export function reserveRetry(
  db: DB,
  taskId: number,
  taskKey: string,
  input: { operation: RetryOperation; maxAttempts: number },
  now: string,
): RetryReservation | null {
  const budget = ensureRetryBudget(db, taskId, input.operation, input.maxAttempts, now);
  const updated = db.prepare(
    `UPDATE retry_budget SET attempts_used = attempts_used + 1
     WHERE id = ? AND attempts_used < (max_attempts + quota_refunds)`,
  ).run(budget.id);
  if (updated.changes === 0) return null;
  const after = db.prepare('SELECT * FROM retry_budget WHERE id = ?').get(budget.id) as unknown as BudgetRow;
  const attempt = nextAttempt(db, budget.id);
  const id = randomUUID();
  db.prepare(
    `INSERT INTO retry_attempt(id, budget_id, attempt, state, reserved_at)
     VALUES (?, ?, ?, 'reserved', ?)`,
  ).run(id, budget.id, attempt, now);
  return {
    id, taskKey, operation: after.operation, generation: after.generation,
    attempt, maxAttempts: effectiveMax(after), state: 'reserved', reservedAt: now,
  };
}

/** Move an active reservation to the task and operation that the worker actually claimed. */
export function reconcileRetry(
  db: DB,
  id: string,
  taskId: number,
  taskKey: string,
  input: { operation: RetryOperation; maxAttempts: number },
  now: string,
): RetryReservation | null {
  const row = db.prepare(
    `SELECT a.id, b.task_id, b.operation, b.generation, a.attempt, (b.max_attempts + b.quota_refunds) AS max_attempts, a.state, a.reserved_at
       FROM retry_attempt a JOIN retry_budget b ON b.id = a.budget_id WHERE a.id = ?`,
  ).get(id) as AttemptRow | undefined;
  if (!row || (row.state !== 'reserved' && row.state !== 'running')) return null;

  if (row.task_id === taskId && row.operation === input.operation) return reservationFromRow(row, taskKey);

  // The worker claimed a different task than the supervisor predicted. Its execution fence is
  // tied to the predicted task, so retire that fence before moving the retry accounting; the
  // actual claim has (or will create) its own execution identity.
  db.prepare(
    `UPDATE task_execution SET state = 'cancelled', terminal_reason = 'claim reconciled to another task'
     WHERE retry_id = ? AND state IN ('reserved','running')`,
  ).run(id);

  const sourceBudget = db.prepare('SELECT id, attempts_used FROM retry_budget WHERE task_id = ? AND operation = ? AND generation = ?')
    .get(row.task_id, row.operation, row.generation) as { id: number; attempts_used: number } | undefined;
  if (!sourceBudget) return null;
  const targetBudget = ensureRetryBudget(db, taskId, input.operation, input.maxAttempts, now);
  const targetUpdated = db.prepare(
    `UPDATE retry_budget SET attempts_used = attempts_used + 1
     WHERE id = ? AND attempts_used < (max_attempts + quota_refunds)`,
  ).run(targetBudget.id);
  if (targetUpdated.changes === 0) {
    db.prepare('UPDATE retry_budget SET attempts_used = MAX(0, attempts_used - 1) WHERE id = ?').run(sourceBudget.id);
    db.prepare('DELETE FROM retry_attempt WHERE id = ?').run(id);
    return null;
  }
  const attempt = nextAttempt(db, targetBudget.id);
  db.prepare('UPDATE retry_budget SET attempts_used = MAX(0, attempts_used - 1) WHERE id = ?').run(sourceBudget.id);
  db.prepare('UPDATE retry_attempt SET budget_id = ?, attempt = ? WHERE id = ?').run(targetBudget.id, attempt, id);
  const moved = db.prepare(
    `SELECT a.id, b.task_id, b.operation, b.generation, a.attempt, (b.max_attempts + b.quota_refunds) AS max_attempts, a.state, a.reserved_at
       FROM retry_attempt a JOIN retry_budget b ON b.id = a.budget_id WHERE a.id = ?`,
  ).get(id) as unknown as AttemptRow;
  return reservationFromRow(moved, taskKey);
}

/** Refund reservations that never reached `running` and outlived the startup grace period. */
export function reconcileAbandonedRetryReservations(db: DB, cutoff: string): number {
  const rows = db.prepare(
    `SELECT a.id FROM retry_attempt a
      WHERE a.state = 'reserved' AND a.reserved_at <= ?
        AND NOT EXISTS (
          SELECT 1 FROM task_execution e
           WHERE e.retry_id = a.id AND e.state = 'running'
        )`,
  ).all(cutoff) as Array<{ id: string }>;
  let count = 0;
  for (const row of rows) {
    const changed = db.prepare(
      `UPDATE retry_budget SET attempts_used = MAX(0, attempts_used - 1)
       WHERE id = (SELECT budget_id FROM retry_attempt WHERE id = ?)`,
    ).run(row.id);
    db.prepare(`DELETE FROM retry_attempt WHERE id = ? AND state = 'reserved'`).run(row.id);
    if (changed.changes > 0) count += 1;
  }
  return count;
}

/** Record an already-running orphan by its supervisor label, without inventing duplicate work. */
export function recordRetryFailure(
  db: DB,
  taskId: number,
  input: { operation: RetryOperation; maxAttempts: number; attempt: number },
  now: string,
  reason: string,
): void {
  const budget = ensureRetryBudget(db, taskId, input.operation, input.maxAttempts, now);
  if (budget.attempts_used < input.attempt) {
    db.prepare('UPDATE retry_budget SET attempts_used = ? WHERE id = ?').run(input.attempt, budget.id);
  }
  const existing = db.prepare('SELECT id, state FROM retry_attempt WHERE budget_id = ? AND attempt = ?').get(budget.id, input.attempt) as { id: string; state: RetryAttemptState } | undefined;
  if (existing?.state === 'reserved' || existing?.state === 'running') {
    db.prepare(`UPDATE retry_attempt SET state = 'failed', settled_at = ?, terminal_reason = ? WHERE id = ?`).run(now, reason, existing.id);
  } else if (!existing && !legacyBudgetSeed(db, taskId, input.operation)) {
    db.prepare(
      `INSERT INTO retry_attempt(id, budget_id, attempt, state, reserved_at, settled_at, terminal_reason)
       VALUES (?, ?, ?, 'failed', ?, ?, ?)`,
    ).run(randomUUID(), budget.id, input.attempt, now, now, reason);
  }
}

export function settleRetry(db: DB, id: string, state: Extract<RetryAttemptState, 'running' | 'succeeded' | 'failed' | 'cancelled'>, now: string, reason?: string): boolean {
  const row = db.prepare(
    `SELECT a.id, b.task_id, b.operation, b.generation, a.attempt, (b.max_attempts + b.quota_refunds) AS max_attempts, a.state, a.reserved_at
       FROM retry_attempt a JOIN retry_budget b ON b.id = a.budget_id WHERE a.id = ?`,
  ).get(id) as AttemptRow | undefined;
  if (!row) return false;
  if (row.state === state) return true; // idempotent repeated settlement
  if (row.state !== 'reserved' && row.state !== 'running') return false;
  if (state === 'running') {
    db.prepare(`UPDATE retry_attempt SET state = 'running' WHERE id = ? AND state = 'reserved'`).run(id);
    db.prepare(`UPDATE task_execution SET state = 'running', started_at = COALESCE(started_at, ?), heartbeat_at = ? WHERE retry_id = ? AND state = 'reserved'`).run(now, now, id);
    return true;
  }
  db.prepare(
    `UPDATE retry_attempt SET state = ?, settled_at = ?, terminal_reason = ?
     WHERE id = ? AND state IN ('reserved','running')`,
  ).run(state, now, reason ?? null, id);
  db.prepare(`UPDATE task_execution SET state = ?, terminal_reason = ?, heartbeat_at = COALESCE(heartbeat_at, ?) WHERE retry_id = ? AND state IN ('reserved','running')`)
    .run(state, reason ?? null, now, id);
  if (state === 'cancelled') {
    db.prepare('UPDATE retry_budget SET attempts_used = MAX(0, attempts_used - 1) WHERE id = (SELECT budget_id FROM retry_attempt WHERE id = ?)').run(id);
    // A cancelled reservation never became an attempt. Remove it so the same numbered slot can
    // be reserved again after a transient pre-launch/post-delivery failure.
    db.prepare('DELETE FROM retry_attempt WHERE id = ?').run(id);
  }
  return true;
}

/** Start a fresh generation for exactly one operation, preserving prior history. */
export function resetRetryBudget(
  db: DB,
  taskId: number,
  operation: RetryOperation,
  maxAttempts: number,
  now: string,
  reason: string,
): void {
  const rows = db.prepare(
    `SELECT operation, MAX(generation) AS generation FROM retry_budget
     WHERE task_id = ? AND operation = ? GROUP BY operation`,
  ).all(taskId, operation) as Array<{ operation: string; generation: number }>;
  if (rows.length === 0) {
    db.prepare(
      `INSERT INTO retry_budget(task_id, operation, generation, max_attempts, attempts_used, created_at, reset_reason)
       VALUES (?, ?, 1, ?, 0, ?, ?)`,
    ).run(taskId, operation, maxAttempts, now, reason);
    return;
  }
  for (const row of rows) {
    db.prepare(
      `INSERT INTO retry_budget(task_id, operation, generation, max_attempts, attempts_used, created_at, reset_reason)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).run(taskId, row.operation, row.generation + 1, maxAttempts, now, reason);
  }
}

/** Begin a new work/review episode only when an existing budget is present. */
export function advanceRetryBudget(db: DB, taskId: number, operation: RetryOperation, now: string, reason: string): void {
  const row = currentBudgetRow(db, taskId, operation);
  if (!row) return;
  db.prepare(
    `INSERT INTO retry_budget(task_id, operation, generation, max_attempts, attempts_used, created_at, reset_reason)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
  ).run(taskId, row.operation, row.generation + 1, row.max_attempts, now, reason);
}

/**
 * The current delivery repair budget is spent AND its `repair_exhausted` note was already posted
 * for this generation (the note is newer than the generation's start). Derived from the budget
 * row + activity log, so a later supervisor failure note superseding Task.failure cannot make the
 * watcher report the same episode twice; Restart task starts a new generation and clears it.
 */
export function deliveryExhaustionReported(db: DB, taskId: number): boolean {
  return deliveryExhaustionReportedByTaskIds(db, [taskId]).has(taskId);
}

/**
 * Batched version of deliveryExhaustionReported across `taskIds` (at most 2 SQL queries total:
 * latest delivery budget per task, then failure/v1 notes only for tasks whose budget is spent).
 */
export function deliveryExhaustionReportedByTaskIds(db: DB, taskIds: number[]): Set<number> {
  const reported = new Set<number>();
  if (taskIds.length === 0) return reported;
  const unique = [...new Set(taskIds)];
  const placeholders = unique.map(() => '?').join(',');
  const spent = db.prepare(
    `SELECT b.task_id AS taskId, b.created_at AS createdAt
     FROM retry_budget b
     JOIN (
       SELECT task_id, MAX(generation) AS max_gen
       FROM retry_budget
       WHERE operation = 'delivery' AND task_id IN (${placeholders})
       GROUP BY task_id
     ) l ON l.task_id = b.task_id AND l.max_gen = b.generation
     WHERE b.operation = 'delivery' AND b.attempts_used >= (b.max_attempts + b.quota_refunds)`,
  ).all(...unique) as Array<{ taskId: number; createdAt: string }>;
  if (spent.length === 0) return reported;
  const sinceByTask = new Map(spent.map((r) => [r.taskId, r.createdAt]));
  const spentIds = spent.map((r) => r.taskId);
  const spentPlaceholders = spentIds.map(() => '?').join(',');
  const notes = db.prepare(
    `SELECT task_id AS taskId, body, created_at AS createdAt FROM activity
     WHERE task_id IN (${spentPlaceholders}) AND type = 'comment' AND lower(body) LIKE 'failure/v1%'`,
  ).all(...spentIds) as Array<{ taskId: number; body: string; createdAt: string }>;
  for (const n of notes) {
    if (reported.has(n.taskId)) continue;
    const since = sinceByTask.get(n.taskId);
    if (since === undefined || n.createdAt < since) continue;
    const parsed = parseFailureComment(n.body);
    if (parsed?.reason === 'repair_exhausted' && parsed.source === 'watcher') {
      reported.add(n.taskId);
    }
  }
  return reported;
}

export function deliveryBudgetExhausted(db: DB, taskId: number): boolean {
  const row = currentBudgetRow(db, taskId, 'delivery');
  return row !== undefined && row.attempts_used >= effectiveMax(row);
}
