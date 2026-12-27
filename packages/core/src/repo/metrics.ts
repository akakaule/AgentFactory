import type { DB } from '../db.js';
import { AGENT_ROLES, STAGE_ORDER, type AgentRole, type Stage, type TaskModelCost, type TaskRoleCost, type TaskTokenUsage } from '../types.js';
import type { AttributionMetric } from '../activityAttribution.js';
import { ANTIGRAVITY_REPORTER_PREFIX } from '../antigravity.js';

export interface TokenAggregate {
  model: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  costEstimated: boolean;
}

const NONE: TokenAggregate = { model: null, tokensIn: null, tokensOut: null, costUsd: null, costEstimated: false };

export interface TaskMetricRow {
  id: number;
  task_id: number;
  model: string | null;
  reported_by: string | null;
  role: AgentRole | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  cost_estimated: number;
  created_at: string;
}

export interface SessionStageRow {
  stage: Stage;
  started_at: string;
}

/** Bulk-load all task_metric rows grouped by task_id, ordered by (created_at, id). */
export function allTaskMetricsByTaskId(db: DB): Map<number, TaskMetricRow[]> {
  const out = new Map<number, TaskMetricRow[]>();
  const rows = db.prepare(
    `SELECT id, task_id, model, reported_by, role, tokens_in, tokens_out, cost_usd, cost_estimated, created_at
     FROM task_metric ORDER BY created_at, id`,
  ).all() as unknown as TaskMetricRow[];
  for (const r of rows) {
    let list = out.get(r.task_id);
    if (!list) { list = []; out.set(r.task_id, list); }
    list.push(r);
  }
  return out;
}

/** Bulk-load all agent_session (stage, started_at) rows grouped by task_id, ordered by (started_at, id). */
export function allSessionStagesByTaskId(db: DB): Map<number, SessionStageRow[]> {
  const out = new Map<number, SessionStageRow[]>();
  const rows = db.prepare(
    'SELECT task_id, stage, started_at FROM agent_session ORDER BY task_id, started_at, id',
  ).all() as unknown as Array<SessionStageRow & { task_id: number }>;
  for (const r of rows) {
    let list = out.get(r.task_id);
    if (!list) { list = []; out.set(r.task_id, list); }
    list.push({ stage: r.stage, started_at: r.started_at });
  }
  return out;
}

/** Pure equivalent of tokenAggregateFor over preloaded task_metric rows for one task. */
export function tokenAggregateFromRows(rows: readonly TaskMetricRow[]): TokenAggregate {
  if (rows.length === 0) return NONE;
  let tokensIn: number | null = null;
  let tokensOut: number | null = null;
  let costUsd: number | null = null;
  let costEstimated = false;
  let model: string | null = null;
  let latestModelId = -Infinity;
  for (const r of rows) {
    if (r.tokens_in !== null) tokensIn = (tokensIn ?? 0) + r.tokens_in;
    if (r.tokens_out !== null) tokensOut = (tokensOut ?? 0) + r.tokens_out;
    if (r.cost_usd !== null) costUsd = (costUsd ?? 0) + r.cost_usd;
    if (r.cost_estimated === 1) costEstimated = true;
    if (r.model !== null && r.id > latestModelId) {
      latestModelId = r.id;
      model = r.model;
    }
  }
  return { model, tokensIn, tokensOut, costUsd, costEstimated };
}

/** SUM tokens/cost across all reports for a task; latest non-null model wins. */
export function tokenAggregateFor(db: DB, taskId: number): TokenAggregate {
  const r = db.prepare(
    'SELECT COUNT(*) n, SUM(tokens_in) ti, SUM(tokens_out) tout, SUM(cost_usd) cost, MAX(cost_estimated) est FROM task_metric WHERE task_id = ?'
  ).get(taskId) as { n: number; ti: number | null; tout: number | null; cost: number | null; est: number | null };
  if (!r.n) return NONE;
  const m = db.prepare(
    'SELECT model FROM task_metric WHERE task_id = ? AND model IS NOT NULL ORDER BY id DESC LIMIT 1'
  ).get(taskId) as { model: string } | undefined;
  return { model: m?.model ?? null, tokensIn: r.ti, tokensOut: r.tout, costUsd: r.cost, costEstimated: r.est === 1 };
}

/** A task's priced cost per model (null model = reports that named none), most expensive first.
 *  Models whose reports carried no cost are left out — unpriced, never $0. */
export function costByModelFor(db: DB, taskId: number): TaskModelCost[] {
  const rows = db.prepare(
    `SELECT model, SUM(cost_usd) cost, MAX(cost_estimated) est FROM task_metric
     WHERE task_id = ? AND cost_usd IS NOT NULL GROUP BY model ORDER BY cost DESC, model`,
  ).all(taskId) as Array<{ model: string | null; cost: number; est: number }>;
  return rows.map((r) => ({ model: r.model, costUsd: r.cost, estimated: r.est === 1 }));
}

const roleOrder = (r: AgentRole | null): number => r === null ? AGENT_ROLES.length : AGENT_ROLES.indexOf(r);

/** A task's priced cost per session role, in AGENT_ROLES order with unattributed (null) last.
 *  Roles whose reports carried no cost are left out — unpriced, never $0. */
export function costByRoleFor(db: DB, taskId: number): TaskRoleCost[] {
  const rows = db.prepare(
    `SELECT role, SUM(cost_usd) cost, MAX(cost_estimated) est FROM task_metric
     WHERE task_id = ? AND cost_usd IS NOT NULL GROUP BY role`,
  ).all(taskId) as Array<{ role: AgentRole | null; cost: number; est: number }>;
  return rows
    .map((r) => ({ role: r.role, costUsd: r.cost, estimated: r.est === 1 }))
    .sort((a, b) => roleOrder(a.role) - roleOrder(b.role));
}

/** Summed reported cost per task; a task with no priced report is absent (unreported, never zero). */
export function costByTaskIds(db: DB, ids: number[]): Map<number, number> {
  if (ids.length === 0) return new Map();
  const rows = db.prepare(
    `SELECT task_id, SUM(cost_usd) AS cost FROM task_metric
     WHERE cost_usd IS NOT NULL AND task_id IN (${ids.map(() => '?').join(',')}) GROUP BY task_id`,
  ).all(...ids) as Array<{ task_id: number; cost: number }>;
  return new Map(rows.map((r) => [r.task_id, r.cost]));
}

/** Per-stage token totals (tokens_in+out) for a task; the 'unknown' bucket holds reports
 *  that predate any session (legacy / never claimed through the board). */
export type StageTokens = Record<string, number>;

/**
 * Attribute each usage report to the stage that was being worked when it landed, and sum
 * tokens per stage. A report belongs to the session with the greatest `started_at` at or
 * before its `created_at` — OTel reports land mid-session, and the submit-time report lands
 * just after `submitResult` ended the session, so both map to the right stage. Reports with
 * no preceding session fall into 'unknown'. Empty map when nothing is reported.
 */
export function stageTokensFromRows(
  metrics: ReadonlyArray<Omit<TaskMetricRow, 'id' | 'task_id'>>,
  sessions: readonly SessionStageRow[],
): StageTokens {
  const out: StageTokens = {};
  for (const row of tokenBreakdownFromRows(metrics, sessions)) {
    const stage = row.stage ?? 'unknown';
    out[stage] = (out[stage] ?? 0) + (row.tokensIn ?? 0) + (row.tokensOut ?? 0);
  }
  return out;
}

export function stageTokensFor(db: DB, taskId: number): StageTokens {
  const out: StageTokens = {};
  for (const row of tokenBreakdownFor(db, taskId)) {
    const stage = row.stage ?? 'unknown';
    out[stage] = (out[stage] ?? 0) + (row.tokensIn ?? 0) + (row.tokensOut ?? 0);
  }
  return out;
}

/** Pure equivalent of tokenBreakdownFor over preloaded metric + session rows (ordered by created_at/started_at, id). */
export function tokenBreakdownFromRows(
  metrics: ReadonlyArray<Omit<TaskMetricRow, 'id' | 'task_id'>>,
  sessions: readonly SessionStageRow[],
): TaskTokenUsage[] {
  const out = new Map<string, TaskTokenUsage>();
  let nextSession = 0;
  let stage: Stage | null = null;
  const sum = (a: number | null, b: number | null) => a === null && b === null ? null : (a ?? 0) + (b ?? 0);
  for (const m of metrics) {
    if (m.tokens_in === null && m.tokens_out === null) continue;
    while (nextSession < sessions.length && sessions[nextSession]!.started_at <= m.created_at) {
      stage = sessions[nextSession++]!.stage;
    }
    // the OTLP receiver records Claude Code as 'otel:claude-code'; 'otel:claude' is the older label
    // the dispatcher/reviewer record Antigravity usage from the ACP result as 'antigravity:<label>'
    const agent = m.reported_by === 'otel:codex' ? 'codex'
      : m.reported_by === 'otel:claude-code' || m.reported_by === 'otel:claude' ? 'claude'
      : m.reported_by?.startsWith(ANTIGRAVITY_REPORTER_PREFIX) ? 'antigravity' : null;
    const key = JSON.stringify([stage, m.role, agent, m.model]);
    const row = out.get(key) ?? { stage, role: m.role, agent, model: m.model, tokensIn: null, tokensOut: null, costUsd: null, costEstimated: false };
    row.tokensIn = sum(row.tokensIn, m.tokens_in);
    row.tokensOut = sum(row.tokensOut, m.tokens_out);
    row.costUsd = sum(row.costUsd, m.cost_usd);
    if (m.cost_usd !== null && m.cost_estimated === 1) row.costEstimated = true;
    out.set(key, row);
  }
  const order = (s: Stage | null) => s === null ? STAGE_ORDER.length : STAGE_ORDER.indexOf(s);
  return [...out.values()].sort((a, b) => order(a.stage) - order(b.stage)
    || roleOrder(a.role) - roleOrder(b.role)
    || (a.agent ?? 'unknown').localeCompare(b.agent ?? 'unknown')
    || (a.model ?? 'unknown').localeCompare(b.model ?? 'unknown'));
}

/** Preserve every reported token once, including reports without stage/engine/model metadata.
 * Stages use session timing, not the task's current stage (which changes after approval).
 * The reporter is the only engine evidence; model names alone do not identify a CLI. */
export function tokenBreakdownFor(db: DB, taskId: number): TaskTokenUsage[] {
  const metrics = db.prepare(
    `SELECT model, reported_by, role, tokens_in, tokens_out, cost_usd, cost_estimated, created_at FROM task_metric
     WHERE task_id = ? AND (tokens_in IS NOT NULL OR tokens_out IS NOT NULL)
     ORDER BY created_at, id`,
  ).all(taskId) as Array<Omit<TaskMetricRow, 'id' | 'task_id'>>;
  if (!metrics.length) return [];
  const sessions = db.prepare(
    'SELECT stage, started_at FROM agent_session WHERE task_id = ? ORDER BY started_at, id',
  ).all(taskId) as unknown as SessionStageRow[];
  return tokenBreakdownFromRows(metrics, sessions);
}

/** One OTel-reported usage row with its task key and workspace name. */
export interface RecentTokenMetric {
  taskKey: string; workspace: string | null; reportedBy: 'otel:claude-code' | 'otel:codex'; role: AgentRole | null; model: string | null;
  tokensIn: number | null; tokensOut: number | null; costUsd: number | null; createdAt: string;
}

/** The latest OTel-reported usage rows, newest first — what the live Telemetry feed restores on a
 *  board restart. Agent/self-reported rows are left out: they never reach the live feed either. */
export function recentTokenMetrics(db: DB, limit: number): RecentTokenMetric[] {
  return db.prepare(
    `SELECT t.key AS taskKey, w.name AS workspace, m.reported_by AS reportedBy, m.role, m.model, m.tokens_in AS tokensIn,
            m.tokens_out AS tokensOut, m.cost_usd AS costUsd, m.created_at AS createdAt
     FROM task_metric m JOIN task t ON t.id = m.task_id LEFT JOIN workspace w ON w.id = t.workspace_id
     WHERE m.reported_by IN ('otel:claude-code', 'otel:codex')
     ORDER BY m.id DESC LIMIT ?`,
  ).all(limit) as unknown as RecentTokenMetric[];
}

/** All metric rows for one task (oldest first), used for per-activity model/engine attribution. */
export function metricAttributionRowsFor(db: DB, taskId: number): AttributionMetric[] {
  const rows = db.prepare(
    `SELECT id, model, reported_by, role, tokens_in, tokens_out, created_at
     FROM task_metric WHERE task_id = ? ORDER BY created_at ASC, id ASC`,
  ).all(taskId) as Array<{
    id: number; model: string | null; reported_by: string | null; role: AgentRole | null;
    tokens_in: number | null; tokens_out: number | null; created_at: string;
  }>;
  return rows.map((r) => ({
    id: r.id, model: r.model, reportedBy: r.reported_by, role: r.role,
    tokensIn: r.tokens_in, tokensOut: r.tokens_out, createdAt: r.created_at,
  }));
}

export const SELF_REPORTER = 'self';
export const SELF_REPORTER_PREFIX = 'self:';
export const isSelfReporter = (r: string | null | undefined): boolean => r === SELF_REPORTER || Boolean(r?.startsWith(SELF_REPORTER_PREFIX));
export function hasMeasuredWorkerMetrics(db: DB, taskId: number, sinceIso: string): boolean {
  return db.prepare(`SELECT 1 FROM task_metric WHERE task_id = ? AND created_at >= ? AND role = 'worker' AND (tokens_in IS NOT NULL OR tokens_out IS NOT NULL) AND reported_by IS NOT NULL AND reported_by != ? AND reported_by NOT LIKE ? LIMIT 1`).get(taskId, sinceIso, SELF_REPORTER, `${SELF_REPORTER_PREFIX}%`) !== undefined;
}
export function deleteSelfMetrics(db: DB, taskId: number, executionId: string): string | null {
  return (db.prepare("DELETE FROM task_metric WHERE task_id = ? AND role = 'worker' AND reported_by = ? RETURNING model").get(taskId, `${SELF_REPORTER_PREFIX}${executionId}`) as { model: string | null } | undefined)?.model ?? null;
}

export interface MetricInsert {
  taskId: number; model: string | null; tokensIn: number | null; tokensOut: number | null;
  costUsd: number | null; reportedBy: string | null; role: AgentRole | null; createdAt: string;
}
export function insertMetric(db: DB, m: MetricInsert): void {
  db.prepare(
    'INSERT INTO task_metric(task_id, model, tokens_in, tokens_out, cost_usd, reported_by, role, created_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run(m.taskId, m.model, m.tokensIn, m.tokensOut, m.costUsd, m.reportedBy, m.role, m.createdAt);
}
