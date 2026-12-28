import type { CiMode } from './types.js';

/** A stored passed/running CI answer older than this becomes stale (failures stay failures). */
export const CI_STALE_MS = 30 * 60_000;

export type SubmissionCheckOutcome = 'success' | 'failed' | 'running' | 'skipped' | 'neutral';
export interface SubmissionCheckItem { name: string; outcome: SubmissionCheckOutcome }
export type SubmissionChecksState = 'not_run' | 'running' | 'passed' | 'failed' | 'unreadable';
export interface SubmissionChecksRecord {
  submissionId: number; commitSha: string | null; state: SubmissionChecksState;
  suitesComplete: boolean; checks: readonly SubmissionCheckItem[]; error: string | null;
  checkedAt?: string | null | undefined;
}
export interface SubmissionCiInput {
  submission: { id: number; headSha: string | null } | null | undefined;
  record: SubmissionChecksRecord | null | undefined;
  ciMode: CiMode | null | undefined;
  requiredChecks: readonly string[] | null | undefined;
  nowMs?: number | undefined;
}
export type SubmissionCiVerdict =
  | { state: 'passed'; countsAsTests: boolean; checks: string[] }
  | { state: 'failed'; countsAsTests: false; checks: string[] }
  | { state: 'running'; countsAsTests: false; checks: string[] }
  | { state: 'stale'; countsAsTests: false; checkedAt: string }
  | { state: 'unreadable'; countsAsTests: false; error: string }
  | { state: 'not_run'; countsAsTests: false; checks: string[]; reason: 'none' | 'head_mismatch' | 'incomplete_required' | 'only_non_passing'; recordedCommitSha?: string };

const RANK: Record<SubmissionCheckOutcome, number> = { success: 0, neutral: 1, skipped: 2, running: 3, failed: 4 };
const sameSha = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();
const NONE: SubmissionCiVerdict = { state: 'not_run', countsAsTests: false, checks: [], reason: 'none' };

/** Pure strict pass rule for pre-approval CI: exact submission + commit + completed suites only. */
export function evaluateSubmissionCi({ submission, record, ciMode, requiredChecks, nowMs }: SubmissionCiInput): SubmissionCiVerdict {
  if (ciMode === 'none' || !submission?.headSha || !record || record.submissionId !== submission.id) return NONE;
  if (record.commitSha && !sameSha(record.commitSha, submission.headSha))
    return { state: 'not_run', countsAsTests: false, checks: [], reason: 'head_mismatch', recordedCommitSha: record.commitSha };
  if (record.state === 'unreadable')
    return sameSha(record.commitSha, submission.headSha) ? { state: 'unreadable', countsAsTests: false, error: record.error || 'CI could not be read.' } : NONE;
  if (!record.commitSha) return NONE;

  const checkedMs = record.checkedAt ? Date.parse(record.checkedAt) : NaN;
  const stale = Number.isFinite(checkedMs) && (nowMs ?? Date.now()) - checkedMs > CI_STALE_MS;
  const freshOrStale = (v: SubmissionCiVerdict): SubmissionCiVerdict =>
    stale && (v.state === 'passed' || v.state === 'running') ? { state: 'stale', countsAsTests: false, checkedAt: record.checkedAt! } : v;

  const worst = new Map<string, SubmissionCheckOutcome>();
  for (const c of record.checks) {
    const prev = worst.get(c.name);
    if (prev === undefined || RANK[c.outcome] > RANK[prev]) worst.set(c.name, c.outcome);
  }
  const by = (want: readonly SubmissionCheckOutcome[]) =>
    [...worst.entries()].filter(([, o]) => want.includes(o)).map(([n]) => n).sort();

  const failed = by(['failed']);
  if (failed.length) return { state: 'failed', countsAsTests: false, checks: failed };
  const running = by(['running']);
  if (running.length || record.state === 'running' || (!record.suitesComplete && record.checks.length > 0))
    return freshOrStale({ state: 'running', countsAsTests: false, checks: running });
  if (!record.suitesComplete) return record.state === 'not_run' ? NONE : freshOrStale({ state: 'running', countsAsTests: false, checks: running });

  const listed = [...new Set((requiredChecks ?? []).map((s) => s.trim()).filter(Boolean))];
  if (listed.length) {
    const unmet = listed.filter((n) => worst.get(n) !== 'success');
    return unmet.length
      ? { state: 'not_run', countsAsTests: false, checks: unmet.map((n) => `${n} (${worst.get(n) ?? 'missing'})`), reason: 'incomplete_required' }
      : freshOrStale({ state: 'passed', countsAsTests: true, checks: listed });
  }
  const succeeded = by(['success']);
  if (succeeded.length) return freshOrStale({ state: 'passed', countsAsTests: false, checks: succeeded });
  const nonPassing = by(['skipped', 'neutral']);
  return { state: 'not_run', countsAsTests: false, checks: nonPassing, reason: nonPassing.length ? 'only_non_passing' : 'none' };
}
