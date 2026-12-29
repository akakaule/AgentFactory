import type { DB } from '../db.js';
import type { AgentEngine } from '../engineSettings.js';
import type { ModelProfile } from '../agentModels.js';
import type { ExecutionProfile } from '../types.js';
import { transaction } from '../transaction.js';
import { findRowByKey, setStatus, touch, workerHostOf } from '../repo/tasks.js';
import { currentExecution, executionById, operationPhase } from '../repo/execution.js';
import { MAX_QUOTA_REFUNDS } from '../repo/retry.js';
import { appendActivity } from '../repo/activity.js';
import { endSession } from '../repo/agentSessions.js';
import { recordQuotaHold, type QuotaEntry } from '../quota.js';
import { formatModelProfile, quotaOutFor } from '../quotaChoice.js';
import { agyError } from '../antigravity.js';
import { listSupervisors } from './supervisorHeartbeat.js';
import { buildFailureComment } from '../failure.js';
import { sanitizeHost } from '../host.js';
import { NotFoundError } from '../errors.js';
import { nowIso } from '../time.js';

const DEFAULT_HOLD_MS = 60 * 60_000;
const NON_PROVIDER_QUOTA_RE = /\b(?:disk|filesystem|file system|storage|inode|mailbox|user)\s+quota\b|\bEDQUOT\b/i;
const QUOTA_MSG_RE = /\binsufficient[_ ]quota\b|\bquota (?:has been )?(?:exceeded|exhausted)\b|\bmodel quota exhausted\b|exceeded your current quota|credit balance is too low|\b(?:5-hour|five-hour|session|weekly|daily|usage)\s+limit\s+reached\b|\bout of credits\b|\byou(?:'ve| have) (?:hit|reached) your (?:[\w-]+ )?limit\b/i;

const asObj = (s: string): Record<string, unknown> | null => {
  try { const v = JSON.parse(s); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
};

/** Claude `type:'result'` envelope (whole stdout or last whole line that is a `type:'result'` object). */
export function parseClaudeResult(stdout: string): { isError: boolean; text: string } | null {
  const s = stdout.trim();
  if (!s) return null;
  const whole = asObj(s);
  const obj = whole?.['type'] === 'result' ? whole : s.split(/\r?\n/).reverse().map((l) => l.trim())
    .filter((l) => l.startsWith('{') && l.endsWith('}')).map(asObj).find((o) => o?.['type'] === 'result') ?? null;
  return obj ? { isError: obj['is_error'] === true, text: typeof obj['result'] === 'string' ? obj['result'] : '' } : null;
}

/** Claude `type:'result'` envelope with `is_error:true`. */
export function parseClaudeResultError(stdout: string): string | null {
  const r = parseClaudeResult(stdout);
  return r?.isError ? (r.text.trim() || 'Claude returned an error result') : null;
}

function parseCodexError(stdout: string): string | null {
  for (const line of stdout.split('\n').reverse()) {
    const e = asObj(line);
    if (e?.['type'] === 'turn.completed') return null;
    const msg = e?.['type'] === 'turn.failed' ? (e['error'] as Record<string, unknown> | undefined)?.['message'] : e?.['type'] === 'error' ? e['message'] : undefined;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  }
  return null;
}

export interface DetectQuotaStopInput { engine: AgentEngine; stdout: string; timedOut: boolean; permissionDenials?: readonly string[] | undefined; profile?: ModelProfile | null | undefined; entries?: readonly QuotaEntry[] | undefined; host?: string | null | undefined; now?: number | undefined }

/** Classify a quota stop strictly from this run's structured error result (never free log text). */
export function detectQuotaStop(input: DetectQuotaStopInput): { detail: string; pool: string | null; resetsAt: string | null } | null {
  if (input.timedOut || (input.permissionDenials?.length ?? 0) > 0) return null;
  const text = input.engine === 'claude' ? parseClaudeResultError(input.stdout) : input.engine === 'codex' ? parseCodexError(input.stdout) : agyError(input.stdout);
  if (!text || NON_PROVIDER_QUOTA_RE.test(text) || !QUOTA_MSG_RE.test(text)) return null;
  const m = input.engine === 'claude' ? /\b(opus|sonnet|haiku|fable)\s+limit\b/i.exec(text) : null;
  const pool = m ? m[1]![0]!.toUpperCase() + m[1]!.slice(1).toLowerCase() : input.engine === 'claude' && /\b(?:5-hour|five-hour|session|weekly)\s+limit\b/i.test(text) ? 'all models' : null;
  const reading = input.profile && input.entries ? quotaOutFor(input.profile, input.entries, input.host ?? null, input.now ?? Date.now()) : null;
  return { detail: text.slice(0, 300), pool, resetsAt: reading?.resetsAt ?? null };
}

export interface QuotaStopInput { executionId: string; host?: string | null | undefined; engine?: AgentEngine | undefined; model?: string | null | undefined; pool?: string | null | undefined; resetsAt?: string | null | undefined; detail: string }
export interface QuotaStopResult { applied: boolean; refunded: boolean; attempt: number; maxAttempts: number; skipListed: boolean }
const noop = (attempt = 0, maxAttempts = 0): QuotaStopResult => ({ applied: false, refunded: false, attempt, maxAttempts, skipListed: false });

/** Atomically settle a quota-stopped run, record its hold, grant at most 3 credits per budget generation, release claimed work, and post the note. */
export function recordQuotaStop(db: DB, key: string, input: QuotaStopInput, now: () => string = nowIso): QuotaStopResult {
  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    const exec = executionById(db, input.executionId), current = currentExecution(db, row.id);
    if (!exec || exec.task_id !== row.id || current?.id !== exec.id || (exec.state !== 'reserved' && exec.state !== 'running') || !exec.retry_id) return noop(exec?.attempt, exec?.max_attempts);
    const phase = operationPhase(exec.operation);
    const claimed = phase === 'queued' && row.status === 'in_progress';
    const validStatus = phase === 'queued' ? (row.status === 'in_progress' || row.status === 'queued') : (phase !== undefined && row.status === phase);
    if (!validStatus || db.prepare('SELECT 1 FROM task_submission WHERE execution_id = ? LIMIT 1').get(exec.id)) return noop(exec.attempt, exec.max_attempts);
    const r = db.prepare(`SELECT a.state AS s, a.attempt, b.id AS bid, b.task_id, b.operation, b.generation, b.max_attempts, b.quota_refunds, b.attempts_used FROM retry_attempt a JOIN retry_budget b ON b.id = a.budget_id WHERE a.id = ?`).get(exec.retry_id) as { s: string; attempt: number; bid: number; task_id: number; operation: string; generation: number; max_attempts: number; quota_refunds: number; attempts_used: number } | undefined;
    const latestGen = (db.prepare('SELECT MAX(generation) AS g FROM retry_budget WHERE task_id = ? AND operation = ?').get(row.id, exec.operation) as { g: number | null }).g;
    if (!r || r.task_id !== row.id || r.operation !== exec.operation || r.generation !== exec.generation || r.generation !== latestGen || r.attempt !== exec.attempt || (r.s !== 'reserved' && r.s !== 'running')) return noop(exec.attempt, exec.max_attempts);

    const session = claimed ? db.prepare('SELECT host FROM agent_session WHERE task_id = ? AND execution_id = ? ORDER BY id DESC LIMIT 1').get(row.id, exec.id) as { host: string | null } | undefined : undefined;
    const host = session?.host ?? sanitizeHost(input.host), ts = now(), reason = `quota stop: ${input.detail}`.slice(0, 200);
    if (db.prepare(`UPDATE retry_attempt SET state = 'failed', settled_at = ?, terminal_reason = ? WHERE id = ? AND state IN ('reserved','running')`).run(ts, reason, exec.retry_id).changes !== 1
        || db.prepare(`UPDATE task_execution SET state = 'failed', terminal_reason = ?, heartbeat_at = COALESCE(heartbeat_at, ?) WHERE id = ? AND state IN ('reserved','running')`).run(reason, ts, exec.id).changes !== 1)
      return noop(exec.attempt, exec.max_attempts);

    let profile: { engine: AgentEngine; model?: string | null | undefined } | null = input.engine ? { engine: input.engine, model: input.model ?? null } : null;
    if (!profile) { try { if (exec.model_profile) profile = JSON.parse(exec.model_profile) as ExecutionProfile; } catch { /* ignore */ } }
    const until = input.resetsAt && Date.parse(input.resetsAt) > Date.parse(ts) ? input.resetsAt : new Date(Date.parse(ts) + DEFAULT_HOLD_MS).toISOString();
    if (profile) recordQuotaHold(db, { host, engine: profile.engine, model: profile.model ?? null, pool: input.pool ?? null, until, recordedAt: ts });

    const isReview = exec.operation.startsWith('reviewer:');
    const otherHost = phase === 'queued' && workerHostOf(row) === null && listSupervisors(db, () => ts).some((s) =>
      s.kind === 'dispatcher' && s.healthy && (s.workspaces.length === 0 || s.workspaces.includes(row.workspace_name)) && (s.host?.toLowerCase() ?? '') !== (host?.toLowerCase() ?? ''));
    const refunded = !otherHost && db.prepare('UPDATE retry_budget SET quota_refunds = quota_refunds + 1 WHERE id = ? AND quota_refunds < ?').run(r.bid, MAX_QUOTA_REFUNDS).changes === 1;
    const effectiveMax = r.max_attempts + r.quota_refunds + (refunded ? 1 : 0), skipListed = !refunded && r.attempts_used >= effectiveMax;
    if (claimed) {
      setStatus(db, row.id, 'queued', ts);
      endSession(db, row.id, ts, exec.id);
      appendActivity(db, { taskId: row.id, type: 'status_change', actor: 'human', fromStatus: 'in_progress', toStatus: 'queued', createdAt: ts, body: `system-reap: stopped by quota (run ${exec.id})` });
    }
    const label = profile ? formatModelProfile({ engine: profile.engine, ...(profile.model ? { model: profile.model } : {}) }) : exec.operation;
    if (refunded) {
      appendActivity(db, { taskId: row.id, type: 'comment', actor: 'agent', createdAt: ts, body: `Quota stop (attempt ${exec.attempt}/${effectiveMax}, credit granted): ${label} — ${input.detail}; ${claimed ? 'work kept, ' : ''}hold until ${until}` });
    } else {
      const source = isReview ? 'reviewer' : 'dispatcher';
      const body = otherHost ? 'Attempt spent: another healthy dispatcher serves this workspace with no Worker host bound; set a Worker host to keep work on its computer.' : `Quota refund limit reached (${MAX_QUOTA_REFUNDS} per budget); attempt spent.`;
      appendActivity(db, { taskId: row.id, type: 'comment', actor: 'agent', createdAt: ts, body: buildFailureComment({ source, reason: isReview ? 'review_failed' : 'crashed', detail: `stopped by quota: ${input.detail}`, attempt: exec.attempt, maxAttempts: effectiveMax, body }) });
      if (skipListed) appendActivity(db, { taskId: row.id, type: 'comment', actor: 'agent', createdAt: ts, body: buildFailureComment({ source, reason: 'max_attempts', detail: `reached maxAttempts (${effectiveMax}) and is skip-listed`, attempt: exec.attempt, maxAttempts: effectiveMax, body: 'No further sessions will be spawned until a human intervenes.' }) });
    }
    touch(db, row.id, ts);
    return { applied: true, refunded, attempt: exec.attempt, maxAttempts: effectiveMax, skipListed };
  });
}
