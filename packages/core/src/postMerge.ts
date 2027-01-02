import type { DeliveryCheck, DeliverySummary, PostMergeCheck, PostMergeOutcome, PostMergeReason, PostMergeRecord } from './types.js';

/** A complete read that began this long after the merge is final: by now every check of the merge commit had time to appear. */
export const POST_MERGE_SETTLE_MS = 60 * 60_000;
/** After this nothing is read any more: the record gets its outcome from what is known. */
export const POST_MERGE_GIVE_UP_MS = 6 * 60 * 60_000;

/** What the watcher saw on the merge commit. It only reports; applyPostMergeRead decides. */
export interface PostMergeRead {
  /** The number beginPostMergeRead gave out; absent on the read that finds the merge, which proves nothing. */
  attempt?: number | undefined;
  /** owner/name of the workspace's origin: the pull request must belong to it. */
  repo?: string | undefined;
  /** When the host says it was merged; null = the host gave no usable time. Absent = not read for this setting. */
  mergedAt?: string | null | undefined;
  /** The full merge commit, or null when the host named none. */
  sha?: string | null | undefined;
  /** Every check by name with the host's own word ('pending' while it runs). Absent = not read. */
  checks?: Array<{ name: string; result: string; url: string | null }> | undefined;
  /** Every check run and commit status was read. Names come only from these two lists, so the host's
   *  list of check suites, which names no check, has no part in it. */
  complete?: boolean | undefined;
  /** Why the host did not answer, or not to the end: what it said before that is in `checks`. */
  error?: string | undefined;
}

/**
 * The question is whether the check ran and passed on exactly this commit, so only `success` is
 * green. A skipped job did not run: the host lets it count as passed for the permission to merge,
 * which proves nothing here. But nothing failed either, so it asks for no repair; and a cancelled
 * run is often just a newer push. The pull-request rules stay as they are.
 */
const outcomeOf = (result: string): PostMergeOutcome =>
  result === 'success' ? 'success' : result === 'failure' || result === 'timed_out' ? 'red' : result === 'pending' ? 'pending' : 'no_verdict';
const WORST: PostMergeOutcome[] = ['red', 'pending', 'no_verdict', 'success'];

const judge = (required: string[], seen: NonNullable<PostMergeRead['checks']>): PostMergeCheck[] => required.map((name) => {
  const reports = seen.filter((c) => c.name === name).map((c) => ({ name, outcome: outcomeOf(c.result), url: c.url }));
  return reports.sort((a, b) => WORST.indexOf(a.outcome) - WORST.indexOf(b.outcome))[0] ?? { name, outcome: 'missing', url: null };
});

const ageOf = (rec: PostMergeRecord, ts: string): number => Date.parse(ts) - Date.parse(rec.mergedAt ?? '');
const postMergeDue = (rec: PostMergeRecord, ts: string): boolean => rec.settledAt === null && ageOf(rec, ts) >= POST_MERGE_GIVE_UP_MS;
const unknown = (rec: PostMergeRecord, reason: PostMergeReason, settledAt: string | null): PostMergeRecord => ({ ...rec, state: 'unknown', reason, settledAt });

/** The outcome when the time is up. An early green is never turned into a final one. */
const giveUp = (rec: PostMergeRecord, settledAt: string | null): PostMergeRecord => unknown(rec,
  rec.lastError !== null ? 'read_error' : rec.checks.some((c) => c.outcome === 'pending') ? 'not_finished' : 'not_read_in_time', settledAt);

/** What a record says at `ts`. One whose time is up reads as its outcome even when no watcher settled it. */
const postMergeAt = (rec: PostMergeRecord, ts: string): PostMergeRecord => postMergeDue(rec, ts) ? giveUp(rec, null) : rec;
export const settlePostMergeIfDue = (rec: PostMergeRecord, ts: string): PostMergeRecord => postMergeDue(rec, ts) ? giveUp(rec, ts) : rec;
/** For an open record only. */
export const switchOffPostMerge = (rec: PostMergeRecord, ts: string): PostMergeRecord =>
  postMergeDue(rec, ts) ? giveUp(rec, ts) : unknown(rec, 'switched_off', ts);

export const repoOf = (prUrl: string): string => /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/i.exec(prUrl)?.[1]?.toLowerCase() ?? '';
/** The record's end when one of the pull request's addresses names another repository than the one that was asked; else null. */
function ofAnotherRepo(rec: PostMergeRecord, repo: string | undefined, urls: Array<string | null>, ts: string): PostMergeRecord | null {
  const url = repo === undefined ? undefined : urls.find((u) => u !== null && repoOf(u) !== repo.toLowerCase());
  return url ? { ...unknown(rec, 'read_error', ts), lastAttemptAt: ts, lastError: `the pull request ${url} does not belong to ${repo}` } : null;
}

/** The record of a merge that was just found. `knownUrl` is the pull request the board had before this answer. */
export function newPostMergeRecord(required: string[], prUrl: string, read: PostMergeRead, knownUrl: string | null, ts: string): PostMergeRecord {
  const merged = Date.parse(read.mergedAt ?? '');
  const rec: PostMergeRecord = {
    required, prUrl, mergedAt: Number.isFinite(merged) && merged <= Date.parse(ts) ? new Date(merged).toISOString() : ts, sha: read.sha ?? null,
    state: 'watching', reason: null, checks: required.map((name) => ({ name, outcome: 'missing', url: null })),
    lastReadAt: null, lastAttemptAt: null, lastError: null, settledAt: null, attempt: 0, attemptStartedAt: null, followUp: null,
  };
  // Found by a read that was not made for this setting: the hours cannot be counted, so nothing is read later either.
  if (read.mergedAt === undefined)
    return { ...unknown(rec, 'read_error', ts), mergedAt: null, lastError: 'the merge was found without the time it happened' };
  return ofAnotherRepo(rec, read.repo, [knownUrl, prUrl], ts) ?? settlePostMergeIfDue(rec, ts);
}

/**
 * The one place that decides what an answer (or an error) about the merge commit means. Returns
 * the same object when the answer does not count. `ts` is the board's time.
 */
export function applyPostMergeRead(rec: PostMergeRecord, read: PostMergeRead, prUrl: string | null, ts: string): PostMergeRecord {
  if (rec.settledAt !== null) return rec;
  if (postMergeDue(rec, ts)) return giveUp(rec, ts);
  if (!read.attempt || read.attempt !== rec.attempt) return rec; // a read that started later owns the record
  const foreign = ofAnotherRepo(rec, read.repo, [rec.prUrl, prUrl], ts);
  if (foreign) return foreign;
  const sameUrl = prUrl === rec.prUrl;
  const base = { ...rec, sha: rec.sha ?? (sameUrl && read.sha || null) };
  const failed = (lastError: string): PostMergeRecord => ({ ...base, lastAttemptAt: ts, lastError });
  if (!sameUrl) return failed(prUrl === null && read.error ? read.error : `the answer was for another pull request (${prUrl})`);
  if (!read.sha || read.sha !== base.sha) return failed('the host named another merge commit than before, or none');

  const checks = judge(rec.required, read.checks ?? []);
  const has = (o: PostMergeOutcome): boolean => checks.some((c) => c.outcome === o);
  const seen = { ...base, checks, lastReadAt: ts, lastAttemptAt: ts, lastError: null };
  if (has('red')) return { ...seen, state: 'red', reason: null, settledAt: ts };
  if (!read.complete) { // a success proves nothing here, and anything else ends "green so far"
    const other = checks.filter((c) => c.outcome === 'pending' || c.outcome === 'no_verdict');
    return { ...failed(read.error ?? 'the host gave an incomplete list of checks'),
      ...(other.length > 0 ? { state: 'watching' as const, checks: rec.checks.map((c) => other.find((o) => o.name === c.name) ?? c) } : {}) };
  }
  // the hour counts from the start of the read: a check may have appeared while it was under way
  const late = rec.attemptStartedAt !== null && ageOf(rec, rec.attemptStartedAt) >= POST_MERGE_SETTLE_MS;
  if (has('pending')) return { ...seen, state: 'watching' };
  if (checks.every((c) => c.outcome === 'success')) return { ...seen, state: 'green', settledAt: late ? ts : null };
  if (!late) return { ...seen, state: 'watching' };
  return { ...seen, state: 'not_verified', reason: has('missing') ? 'check_missing' : 'no_verdict', settledAt: ts };
}

const AS_DELIVERY_CHECK: Record<PostMergeOutcome, DeliveryCheck['state']> = { success: 'passing', red: 'failing', pending: 'pending', no_verdict: 'pending', missing: 'pending' };

/** The delivery fields a record speaks for. */
export function postMergeSummary(stored: PostMergeRecord, ts: string): Partial<DeliverySummary> {
  const rec = postMergeAt(stored, ts);
  return {
    postMerge: rec,
    checksState: rec.state === 'red' ? 'failing' : rec.state === 'green' && rec.settledAt !== null ? 'passing' : rec.state === 'watching' || rec.state === 'green' ? 'pending' : 'unknown',
    failing: rec.checks.filter((c) => c.outcome === 'red').map(({ name, url }) => ({ name, url })),
    checks: rec.checks.filter((c) => c.outcome !== 'missing').map(({ name, url, outcome }) => ({ name, url, state: AS_DELIVERY_CHECK[outcome] })),
    checksTarget: 'merge_commit', ...(rec.sha !== null ? { mergeCommitSha: rec.sha } : {}),
  };
}
