import { randomUUID } from 'node:crypto';
import type { DB } from '../db.js';
import type { AuthorModelsSummary, Execution, ExecutionProfile, ExecutionState, QuotaSwitchSummary, Stage, Status } from '../types.js';
import type { ModelProfile } from '../agentModels.js';
import { InvalidTransitionError } from '../errors.js';
import { settleRetry } from './retry.js';

/**
 * A live execution whose heartbeat is younger than this still owns its task, so a second
 * reservation or a foreign claim is refused instead of superseding it. Supervisors refresh their
 * executions every tick; only an owner that crashed (or stalled for minutes) ages past it.
 */
export const EXECUTION_LEASE_MS = 5 * 60_000;

/** The task status an operation acts on (its phase); undefined for an operation without a lifecycle rule. */
export function operationPhase(operation: string): Status | undefined {
  if (operation.startsWith('dispatcher:') || operation.startsWith('worker:')) return 'queued';
  if (operation === 'reviewer:feedback-eval') return 'delivering';
  if (operation.startsWith('reviewer:') || operation.startsWith('visualization:')) return 'in_review';
  return undefined;
}

/**
 * SQL over alias `task`: another claimant's live worker-phase execution, still inside its lease,
 * owns the task. Only the owner (or its `-aN` worker label) adopts an owned reservation; an
 * owner-less one is open to any claimant. Bind with `reservedByOtherParams`.
 */
export const RESERVED_BY_OTHER_SQL = `EXISTS (
  SELECT 1 FROM task_execution live
   WHERE live.task_id = task.id AND live.state IN ('reserved','running')
     AND (live.operation LIKE 'dispatcher:%' OR live.operation LIKE 'worker:%')
     AND COALESCE(live.heartbeat_at, live.reserved_at) > ?
     AND live.owner IS NOT NULL AND live.owner IS NOT ?
     AND (? IS NULL OR substr(?, 1, length(live.owner) + 2) != live.owner || '-a'))`;

export const reservedByOtherParams = (claimant: string | null, now: string): Array<string | null> =>
  [new Date(Date.parse(now) - EXECUTION_LEASE_MS).toISOString(), claimant, claimant, claimant];

interface ExecutionRow {
  id: string; task_id: number; stage: Stage; operation: string; generation: number; attempt: number; max_attempts: number;
  owner: string | null; state: ExecutionState; reserved_at: string; started_at: string | null;
  heartbeat_at: string | null; retry_after_at: string | null; terminal_reason: string | null;
  retry_id: string | null; model_profile?: string | null; task_key?: string;
}

function parseProfile(raw: string | null | undefined): ExecutionProfile | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as ExecutionProfile;
    return p && typeof p === 'object' && typeof p.engine === 'string' ? p : null;
  } catch { return null; }
}

function toExecution(row: ExecutionRow, taskKey: string): Execution {
  const profile = parseProfile(row.model_profile);
  return {
    id: row.id, taskKey, stage: row.stage, operation: row.operation, generation: row.generation,
    attempt: row.attempt, maxAttempts: row.max_attempts, owner: row.owner, state: row.state, reservedAt: row.reserved_at,
    startedAt: row.started_at, heartbeatAt: row.heartbeat_at, retryAfterAt: row.retry_after_at,
    terminalReason: row.terminal_reason, ...(profile ? { profile } : {}),
  };
}

export function createExecution(
  db: DB,
  input: { id?: string | undefined; taskId: number; taskKey: string; stage: Stage; operation: string; generation: number; attempt: number; maxAttempts: number; owner: string | null; retryId?: string | null; now: string; state?: ExecutionState; profile?: ExecutionProfile | null | undefined },
): Execution {
  const id = input.id ?? randomUUID();
  const state = input.state ?? 'running';
  const profileJson = input.profile ? JSON.stringify(input.profile) : null;
  db.prepare(
    `INSERT INTO task_execution(id, task_id, stage, operation, generation, attempt, max_attempts, owner, state,
       reserved_at, started_at, heartbeat_at, retry_id, model_profile)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, input.taskId, input.stage, input.operation, input.generation, input.attempt, input.maxAttempts, input.owner, state,
    input.now, state === 'running' ? input.now : null, state === 'running' ? input.now : null, input.retryId ?? null, profileJson);
  return {
    id, taskKey: input.taskKey, stage: input.stage, operation: input.operation,
    generation: input.generation, attempt: input.attempt, maxAttempts: input.maxAttempts, owner: input.owner, state,
    reservedAt: input.now, startedAt: state === 'running' ? input.now : null,
    heartbeatAt: state === 'running' ? input.now : null, retryAfterAt: null, terminalReason: null,
    ...(input.profile ? { profile: input.profile } : {}),
  };
}

export function executionById(db: DB, id: string): ExecutionRow | undefined {
  return db.prepare('SELECT * FROM task_execution WHERE id = ?').get(id) as ExecutionRow | undefined;
}

export function currentExecution(db: DB, taskId: number): ExecutionRow | undefined {
  return db.prepare(
    `SELECT * FROM task_execution
      WHERE task_id = ? AND state IN ('reserved','running')
        AND rowid = (
          SELECT rowid FROM task_execution
           WHERE task_id = ?
           ORDER BY reserved_at DESC, rowid DESC LIMIT 1
        )`,
  ).get(taskId, taskId) as ExecutionRow | undefined;
}

/** Every reserved/running execution of a task, whatever its phase (a cancel retires them all). */
export function liveExecutions(db: DB, taskId: number): ExecutionRow[] {
  return db.prepare("SELECT * FROM task_execution WHERE task_id = ? AND state IN ('reserved','running')").all(taskId) as unknown as ExecutionRow[];
}

/** True when a task has any live execution/reservation or was ever claimed into in_progress. */
export function hasTaskBegun(db: DB, taskId: number): boolean {
  return liveExecutions(db, taskId).length > 0
    || db.prepare("SELECT 1 FROM activity WHERE task_id = ? AND type = 'status_change' AND to_status = 'in_progress' LIMIT 1").get(taskId) !== undefined;
}

export function latestExecution(db: DB, taskId: number): ExecutionRow | undefined {
  return db.prepare(
    'SELECT * FROM task_execution WHERE task_id = ? ORDER BY reserved_at DESC, rowid DESC LIMIT 1',
  ).get(taskId) as ExecutionRow | undefined;
}

export function latestWorkerExecution(db: DB, taskId: number, atOrBefore?: string): ExecutionRow | undefined {
  return db.prepare(`SELECT * FROM task_execution WHERE task_id = ? AND (operation LIKE 'dispatcher:%' OR operation LIKE 'worker:%') AND (? IS NULL OR reserved_at <= ?) ORDER BY reserved_at DESC, rowid DESC LIMIT 1`).get(taskId, atOrBefore ?? null, atOrBefore ?? null) as ExecutionRow | undefined;
}

/** No newer execution of the task serves the same phase (a reviewer's run is not newer worker work). */
export function isLatestOfPhase(db: DB, row: ExecutionRow): boolean {
  const phase = operationPhase(row.operation) ?? row.operation;
  const newer = db.prepare(
    `SELECT operation FROM task_execution
      WHERE task_id = ? AND id != ?
        AND (reserved_at > ? OR (reserved_at = ? AND rowid > (SELECT rowid FROM task_execution WHERE id = ?)))`,
  ).all(row.task_id, row.id, row.reserved_at, row.reserved_at, row.id) as Array<{ operation: string }>;
  return newer.every((e) => (operationPhase(e.operation) ?? e.operation) !== phase);
}

/**
 * Validate a mutation's execution fence. Tasks created before migration 28 have no execution
 * history and retain the legacy direct-core behavior; every execution is fenced once it exists.
 * The check is intended to run inside the caller's write transaction.
 */
export function assertExecutionOwnership(
  db: DB,
  taskId: number,
  taskKey: string,
  executionId: string | undefined,
  opts: { allowSettledSuccess?: boolean; allowSettledFailure?: boolean; requireRunning?: boolean; observability?: boolean } = {},
): ExecutionRow | undefined {
  const latest = latestExecution(db, taskId);
  if (executionId === undefined) {
    // A live execution fences the task from its very first claim, whoever made it (a claim with
    // no worker label included): an unfenced caller is an old build or a superseded session. With
    // nothing live there is nothing to protect, so claim-less callers (an interactive review, a
    // producer note) still work.
    if (latest !== undefined && (latest.state === 'reserved' || latest.state === 'running'))
      throw new InvalidTransitionError(`execution identity is required for ${taskKey}; restart the worker and supervisor together`);
    return undefined;
  }
  const current = currentExecution(db, taskId);
  if (current?.id === executionId && (!opts.requireRunning || current.state === 'running')) return current;
  // A settled fence may still write while it cannot overwrite anything newer. A note (success or
  // failure, as the caller allows) while it is the task's latest execution. An observability write
  // (transcript, metrics) in any state while it is the latest of its own phase: a run's final
  // transcript and usage survive its release or a merged-elsewhere cancel, and cannot clobber the
  // review reserved after it.
  const own = executionById(db, executionId);
  if (own !== undefined && own.task_id === taskId) {
    if (opts.observability === true && isLatestOfPhase(db, own)) return own;
    if (latest?.id === own.id &&
        ((opts.allowSettledSuccess === true && own.state === 'succeeded') || (opts.allowSettledFailure === true && own.state === 'failed'))) return own;
  }
  throw new InvalidTransitionError(`execution ${executionId} is not the current execution for ${taskKey}`);
}

export function executionForTask(db: DB, taskId: number, taskKey: string): Execution | null {
  const row = currentExecution(db, taskId);
  return row ? toExecution(row, taskKey) : null;
}

export function executionForId(db: DB, id: string, taskKey: string): Execution | null {
  const row = executionById(db, id);
  return row ? toExecution(row, taskKey) : null;
}

export function startExecution(db: DB, id: string, now: string, owner?: string): void {
  db.prepare(
    `UPDATE task_execution SET state = 'running', owner = COALESCE(?, owner), started_at = COALESCE(started_at, ?), heartbeat_at = ?
     WHERE id = ? AND state = 'reserved'`,
  ).run(owner ?? null, now, now, id);
}

export function touchExecution(db: DB, id: string, now: string): boolean {
  return db.prepare(
    `UPDATE task_execution SET heartbeat_at = ? WHERE id = ? AND state = 'running'`,
  ).run(now, id).changes > 0;
}

/** Record a run's engine and real session id once on its execution row; never overwrites an existing id. */
export function recordExecutionSession(
  db: DB,
  p: { taskId: number; executionId: string; engine: string; sessionId: string },
): void {
  db.prepare('UPDATE task_execution SET engine = ?, session_id = ? WHERE id = ? AND task_id = ? AND session_id IS NULL')
    .run(p.engine, p.sessionId, p.executionId, p.taskId);
}

export function settleExecution(db: DB, id: string, state: Exclude<ExecutionState, 'reserved' | 'running'>, now: string, reason?: string): boolean {
  const changed = db.prepare(
    `UPDATE task_execution SET state = ?, terminal_reason = ?, heartbeat_at = COALESCE(heartbeat_at, ?)
     WHERE id = ? AND state IN ('reserved','running')`,
  ).run(state, reason ?? null, now, id).changes;
  return changed > 0;
}

/**
 * Retire a live execution whose owner outlived its lease. 'failed', not 'cancelled': the crashed
 * owner's attempt stays counted, so an owner that keeps dying is still bounded by maxAttempts.
 */
export function supersedeExecution(db: DB, row: ExecutionRow, now: string): void {
  const reason = 'execution superseded after its lease expired';
  if (row.retry_id) settleRetry(db, row.retry_id, 'failed', now, reason);
  settleExecution(db, row.id, 'failed', now, reason);
}

export function abandonedExecutionIds(db: DB, cutoff: string): string[] {
  return (db.prepare(
    `SELECT e.id
       FROM task_execution e
       JOIN task t ON t.id = e.task_id
      WHERE (e.state = 'reserved' AND e.reserved_at <= ?)
         OR (e.state = 'running' AND t.status = 'queued' AND (e.heartbeat_at IS NULL OR e.heartbeat_at <= ?))
      ORDER BY e.reserved_at ASC`,
  ).all(cutoff, cutoff) as Array<{ id: string }>).map((r) => r.id);
}

/** Worker models recorded on executions that actually claimed/submitted on the task (failed pre-claim launches excluded). */
export function authorModelsForTask(db: DB, taskId: number): AuthorModelsSummary {
  const rows = db.prepare(
    `SELECT e.model_profile FROM task_execution e
      WHERE e.task_id = ? AND (e.operation LIKE 'dispatcher:%' OR e.operation LIKE 'worker:%') AND e.state != 'cancelled'
        AND (e.model_profile IS NULL
             OR EXISTS (SELECT 1 FROM agent_session s WHERE s.execution_id = e.id)
             OR EXISTS (SELECT 1 FROM task_submission sub WHERE sub.execution_id = e.id))`,
  ).all(taskId) as Array<{ model_profile: string | null }>;
  const seen = new Set<string>();
  const models: ModelProfile[] = [];
  const switched: ModelProfile[] = [];
  let hasUnknown = rows.length === 0;
  for (const r of rows) {
    const p = parseProfile(r.model_profile);
    if (!p) { hasUnknown = true; continue; }
    const prof: ModelProfile = { engine: p.engine, ...(p.model ? { model: p.model } : {}) };
    if (p.switchedFrom) switched.push(prof);
    const key = `${p.engine}|${p.model ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(prof);
  }
  return { models, ...(switched.length > 0 ? { switched } : {}), hasUnknown };
}

/** Active quota-switch chip per task, from the latest started execution of the current submission (in review, falls back to the current submission's worker switch). */
export function quotaSwitchByTaskIds(db: DB, rows: ReadonlyArray<{ id: number; status: Status; stage?: Stage }>): Map<number, QuotaSwitchSummary> {
  const out = new Map<number, QuotaSwitchSummary>();
  const active = rows.filter((r) => r.status === 'in_progress' || r.status === 'in_review');
  if (active.length === 0) return out;
  const infoById = new Map(active.map((r) => [r.id, r] as const));
  const idsJson = JSON.stringify(active.map((r) => r.id));
  const subByTask = new Map<number, { execution_id: string | null; created_at: string; exec_rowid: number | null }>();
  for (const s of db.prepare(
    `SELECT s.task_id, s.stage, s.execution_id, s.created_at, e.rowid AS exec_rowid
       FROM task_submission s
       LEFT JOIN task_execution e ON e.id = s.execution_id
      WHERE s.task_id IN (SELECT value FROM json_each(?))
      ORDER BY s.id DESC`,
  ).all(idsJson) as Array<{ task_id: number; stage: Stage; execution_id: string | null; created_at: string; exec_rowid: number | null }>) {
    const row = infoById.get(s.task_id);
    if (row && (!row.stage || row.stage === s.stage) && !subByTask.has(s.task_id)) subByTask.set(s.task_id, s);
  }
  const execs = db.prepare(
    `SELECT rowid, id, task_id, stage, operation, state, reserved_at, model_profile FROM task_execution
      WHERE task_id IN (SELECT value FROM json_each(?)) AND state IN ('running','succeeded') AND started_at IS NOT NULL
      ORDER BY reserved_at DESC, rowid DESC`,
  ).all(idsJson) as Array<{ rowid: number; id: string; task_id: number; stage: Stage; operation: string; state: ExecutionState; reserved_at: string; model_profile: string | null }>;
  const seen = new Set<string>();
  for (const e of execs) {
    const row = infoById.get(e.task_id);
    if (!row || (row.stage && e.stage !== row.stage)) continue;
    const isWorker = e.operation.startsWith('dispatcher:') || e.operation.startsWith('worker:');
    const isReview = e.operation.startsWith('reviewer:') && e.operation !== 'reviewer:feedback-eval';
    if (row.status === 'in_progress' && (!isWorker || e.state !== 'running')) continue;
    if (row.status === 'in_review') {
      if (!isReview && !isWorker) continue;
      const sub = subByTask.get(e.task_id);
      if (isWorker && sub?.execution_id && e.id !== sub.execution_id) continue;
      if (isReview && sub && (e.reserved_at < sub.created_at || (sub.exec_rowid !== null && e.rowid <= sub.exec_rowid))) continue;
    }
    const role: 'worker' | 'review' = isReview ? 'review' : 'worker';
    const key = `${e.task_id}:${role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const p = parseProfile(e.model_profile);
    if (!p?.switchedFrom) continue;
    if (!out.has(e.task_id) || role === 'review') {
      out.set(e.task_id, {
        engine: p.engine, ...(p.model ? { model: p.model } : {}),
        fromEngine: p.switchedFrom.engine, ...(p.switchedFrom.model ? { fromModel: p.switchedFrom.model } : {}),
        role, resetsAt: p.resetsAt ?? null,
      });
    }
  }
  return out;
}
