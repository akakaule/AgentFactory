import type { DB } from '../db.js';
import type { SubmissionCheckItem, SubmissionChecksRecord, SubmissionChecksState } from '../submissionCi.js';
import { latestSubmissionFor, submissionById } from '../repo/submissions.js';
import { findRowByKey } from '../repo/tasks.js';
import { NotFoundError } from '../errors.js';
import { nowIso } from '../time.js';
import { transaction } from '../transaction.js';

/** Completed or stagnant (unchanged for 15m) drafts are re-checked at most every 10 minutes. */
export const COMPLETE_RECHECK_MS = 10 * 60_000;
export const UNCHANGED_SLOWDOWN_MS = 15 * 60_000;

export interface SubmissionCheckTicket { submissionId: number; ticket: number }
export interface RecordSubmissionChecksInput {
  submissionId: number; commitSha: string | null; state: SubmissionChecksState; suitesComplete: boolean;
  checks: readonly SubmissionCheckItem[]; error?: string | null | undefined; ticket: number;
}
interface ChecksRow {
  submission_id: number; commit_sha: string | null; state: SubmissionChecksState; suites_complete: number;
  checks: string; error: string | null; ticket_seq: number; last_recorded_ticket: number; checked_at: string | null; changed_at: string | null;
}

const rowFor = (db: DB, submissionId: number): ChecksRow | undefined =>
  db.prepare('SELECT * FROM submission_checks WHERE submission_id = ?').get(submissionId) as ChecksRow | undefined;
const earlyDraftOpen = (db: DB, taskId: number): boolean =>
  (db.prepare('SELECT state FROM task_early_pr WHERE task_id = ?').get(taskId) as { state: string } | undefined)?.state === 'open';
const parseChecks = (raw: string): SubmissionCheckItem[] => {
  try { const v: unknown = JSON.parse(raw); return Array.isArray(v) ? (v as SubmissionCheckItem[]) : []; } catch { return []; }
};
const canonicalChecks = (checks: readonly SubmissionCheckItem[]): string => JSON.stringify(
  checks.map((c) => ({ name: c.name, outcome: c.outcome }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.outcome.localeCompare(b.outcome))),
);

/** Stored CI record for a submission, only while the task's own early draft is still open. */
export function submissionChecksFor(db: DB, taskId: number, submissionId: number): SubmissionChecksRecord | null {
  if (!earlyDraftOpen(db, taskId)) return null;
  const r = rowFor(db, submissionId);
  if (!r?.checked_at) return null;
  return { submissionId: r.submission_id, commitSha: r.commit_sha, state: r.state, suitesComplete: r.suites_complete === 1, checks: parseChecks(r.checks), error: r.error, checkedAt: r.checked_at };
}

/** Due every poll while changing; slowed to every 10m once complete or unchanged for 15 minutes. */
export function isChecksRecheckDue(db: DB, submissionId: number, headSha: string, nowMs: number): boolean {
  const r = rowFor(db, submissionId);
  if (!r?.checked_at) return true;
  const checked = Date.parse(r.checked_at);
  if (!Number.isFinite(checked)) return true;
  const complete = r.suites_complete === 1 && r.state !== 'running' && r.state !== 'unreadable'
    && !!r.commit_sha && r.commit_sha.toLowerCase() === headSha.toLowerCase();
  const changed = r.changed_at ? Date.parse(r.changed_at) : NaN;
  const stagnant = Number.isFinite(changed) && nowMs - changed >= UNCHANGED_SLOWDOWN_MS;
  return complete || stagnant ? nowMs - checked >= COMPLETE_RECHECK_MS : true;
}

/** Take a ticket BEFORE asking the host. Own counter, independent of revision read tickets. */
export function issueSubmissionCheckTicket(db: DB, key: string, submissionId: number): SubmissionCheckTicket | null {
  return transaction(db, () => {
    const task = findRowByKey(db, key);
    if (!task) throw new NotFoundError(`task not found: ${key}`);
    if (task.archived_at || task.status !== 'in_review' || task.kind !== 'code' || task.stage !== 'implementation') return null;
    if (!earlyDraftOpen(db, task.id) || latestSubmissionFor(db, task.id, 'implementation')?.id !== submissionId) return null;
    db.prepare(`INSERT INTO submission_checks(submission_id, ticket_seq) VALUES (?, 1)
      ON CONFLICT(submission_id) DO UPDATE SET ticket_seq = ticket_seq + 1`).run(submissionId);
    return { submissionId, ticket: rowFor(db, submissionId)!.ticket_seq };
  });
}

/** Keep an answer only if its ticket is newer; advance changed_at only when visible facts change. */
export function recordSubmissionChecks(db: DB, key: string, input: RecordSubmissionChecksInput, now: () => string = nowIso): { recorded: boolean; changed: boolean } {
  return transaction(db, () => {
    const task = findRowByKey(db, key);
    if (!task) throw new NotFoundError(`task not found: ${key}`);
    const sub = submissionById(db, input.submissionId);
    const before = rowFor(db, input.submissionId);
    if (!sub || sub.task_id !== task.id || !before || input.ticket <= before.last_recorded_ticket || input.ticket > before.ticket_seq)
      return { recorded: false, changed: false };
    const checksJson = canonicalChecks(input.checks);
    const error = input.state === 'unreadable' ? (input.error?.replace(/\s+/g, ' ').trim().slice(0, 200) || 'CI could not be read.') : null;
    const suites = input.state === 'unreadable' ? 0 : (input.suitesComplete ? 1 : 0);
    const commitSha = input.commitSha ?? null;
    const noopFirst = !before.checked_at && input.state === 'not_run' && !suites && checksJson === '[]' && !error && (!commitSha || commitSha.toLowerCase() === sub.head_sha?.toLowerCase());
    const changed = !noopFirst && (!before.checked_at || before.commit_sha !== commitSha || before.state !== input.state || before.suites_complete !== suites || before.checks !== checksJson || before.error !== error);
    const ts = now();
    db.prepare('UPDATE submission_checks SET commit_sha=?, state=?, suites_complete=?, checks=?, error=?, last_recorded_ticket=?, checked_at=?, changed_at=? WHERE submission_id=?')
      .run(commitSha, input.state, suites, checksJson, error, input.ticket, ts, changed ? ts : before.changed_at, input.submissionId);
    return { recorded: true, changed };
  });
}
