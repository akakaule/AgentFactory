import type { DB } from '../db.js';
import type { AgentSessionView, AgentMilestone, Stage, Status } from '../types.js';
import type { AttributionSession } from '../activityAttribution.js';

// Rolling milestone feed cap — keeps the live row small and bounded.
const RECENT_CAP = 10;

/** Parse the stored milestone feed; a corrupt blob degrades to [] instead of throwing —
 *  one bad row must never take down the Live view (same posture as workspaces/delivery). */
function parseRecent(raw: string | null): AgentMilestone[] {
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? (v as AgentMilestone[]) : []; } catch { return []; }
}

/**
 * Repo primitives for the `agent_session` live table. These run INSIDE a caller's
 * transaction (claimNextTask/submitResult) or one opened by ops/agentSession.ts — they
 * never open their own. None touch task.updated_at, so getVersion() is unaffected.
 */

/** Start a live session for a task (on claim). Defensively ends any dangling live row first. */
export function startSession(
  db: DB,
  s: { taskId: number; label: string | null; workspace: string; stage: Stage; host?: string | null; executionId?: string | null; now: string },
): void {
  db.prepare('UPDATE agent_session SET ended_at = ? WHERE task_id = ? AND ended_at IS NULL').run(s.now, s.taskId);
  db.prepare(
    'INSERT INTO agent_session(task_id, label, workspace, stage, host, execution_id, started_at, heartbeat_at) VALUES (?,?,?,?,?,?,?,?)',
  ).run(s.taskId, s.label, s.workspace, s.stage, s.host ?? null, s.executionId ?? null, s.now, s.now);
}

/** End the live session for a task (submit / exit). Idempotent — no-op if none is live.
 *  When `executionId` is given, only a live session opened by that exact execution ends. */
export function endSession(db: DB, taskId: number, now: string, executionId?: string): void {
  if (executionId !== undefined) {
    db.prepare('UPDATE agent_session SET ended_at = ? WHERE task_id = ? AND ended_at IS NULL AND execution_id = ?').run(now, taskId, executionId);
    return;
  }
  db.prepare('UPDATE agent_session SET ended_at = ? WHERE task_id = ? AND ended_at IS NULL').run(now, taskId);
}

/** The id of the task's live session, if it has one. */
export function liveSessionId(db: DB, taskId: number): number | undefined {
  return (db.prepare('SELECT id FROM agent_session WHERE task_id = ? AND ended_at IS NULL').get(taskId) as { id: number } | undefined)?.id;
}

/** Liveness heartbeat (dispatcher tick) — bumps last-seen without changing the milestone. */
export function touchSession(db: DB, taskId: number, now: string): void {
  db.prepare('UPDATE agent_session SET heartbeat_at = ? WHERE task_id = ? AND ended_at IS NULL').run(now, taskId);
}

/** Record a run's engine and real session id once; never overwrites an existing id. Without an
 *  execution id, writes only to an open run of the task that has no id yet. */
export function recordSessionIdentity(
  db: DB,
  p: { taskId: number; executionId?: string | undefined; engine: string; sessionId: string },
): void {
  if (p.executionId !== undefined) {
    db.prepare('UPDATE agent_session SET engine = ?, session_id = ? WHERE task_id = ? AND execution_id = ? AND session_id IS NULL')
      .run(p.engine, p.sessionId, p.taskId, p.executionId);
    return;
  }
  db.prepare('UPDATE agent_session SET engine = ?, session_id = ? WHERE task_id = ? AND ended_at IS NULL AND session_id IS NULL')
    .run(p.engine, p.sessionId, p.taskId);
}

/** Record a milestone: set the current phase, append to the rolling feed, bump heartbeat,
 *  and merge any reported token counts. No-op if the task has no live session. */
export function updateProgress(
  db: DB,
  p: { taskId: number; message: string; tokensIn: number | null; tokensOut: number | null; now: string },
): void {
  const row = db.prepare('SELECT recent FROM agent_session WHERE task_id = ? AND ended_at IS NULL')
    .get(p.taskId) as { recent: string | null } | undefined;
  if (!row) return;
  const recent: AgentMilestone[] = parseRecent(row.recent);
  recent.push({ msg: p.message, at: p.now });
  db.prepare(
    `UPDATE agent_session
       SET phase = ?, phase_at = ?, recent = ?, heartbeat_at = ?,
           tokens_in = COALESCE(?, tokens_in), tokens_out = COALESCE(?, tokens_out)
     WHERE task_id = ? AND ended_at IS NULL`,
  ).run(p.message, p.now, JSON.stringify(recent.slice(-RECENT_CAP)), p.now, p.tokensIn, p.tokensOut, p.taskId);
}

interface LiveRow {
  id: number;
  label: string | null; host: string | null; workspace: string; stage: Stage; phase: string | null; phase_at: string | null;
  recent: string | null; tokens_in: number | null; tokens_out: number | null;
  metric_in: number | null; metric_out: number | null;
  started_at: string; heartbeat_at: string; key: string; title: string; status: Status;
}

/** Every worker session window for one task (oldest first), used for activity model attribution. */
export function sessionWindowsFor(db: DB, taskId: number): AttributionSession[] {
  const rows = db.prepare(
    'SELECT stage, started_at, ended_at FROM agent_session WHERE task_id = ? ORDER BY started_at ASC, id ASC',
  ).all(taskId) as Array<{ stage: Stage; started_at: string; ended_at: string | null }>;
  return rows.map((r) => ({ stage: r.stage, startedAt: r.started_at, endedAt: r.ended_at }));
}

/** Every currently-running agent (ended_at IS NULL), joined to its task, oldest first.
 *  Token counts prefer the task_metric rollup (where OTel + the dispatcher's stdout parse land,
 *  so they grow live) and fall back to the session's own report_progress-reported figures. */
export function listLiveSessions(db: DB): AgentSessionView[] {
  const rows = db.prepare(
    `SELECT s.id, s.label, s.host, s.workspace, s.stage, s.phase, s.phase_at, s.recent, s.tokens_in, s.tokens_out,
            m.ti AS metric_in, m.tout AS metric_out,
            s.started_at, s.heartbeat_at, t.key, t.title, t.status
       FROM agent_session s
       JOIN task t ON t.id = s.task_id
       LEFT JOIN (SELECT task_id, SUM(tokens_in) ti, SUM(tokens_out) tout FROM task_metric GROUP BY task_id) m
         ON m.task_id = s.task_id
      WHERE s.ended_at IS NULL
      ORDER BY s.started_at ASC`,
  ).all() as unknown as LiveRow[];
  return rows.map((r) => ({
    agentSessionId: r.id,
    key: r.key, title: r.title, status: r.status, workspace: r.workspace, stage: r.stage,
    label: r.label, host: r.host ?? null, phase: r.phase, phaseAt: r.phase_at,
    recent: parseRecent(r.recent),
    tokensIn: r.metric_in ?? r.tokens_in, tokensOut: r.metric_out ?? r.tokens_out,
    startedAt: r.started_at, heartbeatAt: r.heartbeat_at,
  }));
}
