import type { DB } from '../db.js';
import type { PostMergeRecord, TaskDetail, DeliverySummary, DeliveryProvider, RevisionReadTicket, Status } from '../types.js';
import { transaction } from '../transaction.js';
import { assertTransition } from '../transitions.js';
import { findRowByKey, toDetail, setStatus, touch, type TaskRow } from '../repo/tasks.js';
import { appendActivity } from '../repo/activity.js';
import { endSession } from '../repo/agentSessions.js';
import { currentExecution, operationPhase, settleExecution } from '../repo/execution.js';
import { latestPrLinkUrl } from '../repo/links.js';
import { deliveryRowFor, formatEarlierPrBody, formatMergedCompletionBody, isSpentPr, isEarlierRoundPr, spentPrsFor, updateDeliveryObservation, upsertDelivery, toDeliverySummary, postMergeOf, savePostMerge, type DeliveryObservation, type DeliveryRow } from '../repo/delivery.js';
import { applyPostMergeRead, newPostMergeRecord, repoOf, POST_MERGE_GIVE_UP_MS, settlePostMergeIfDue, type PostMergeRead } from '../postMerge.js';
import { findWorkspaceByName } from '../repo/workspaces.js';
import { parseRequiredChecks } from '../workspaceProfile.js';
import { insertDependency } from '../repo/taskDependencies.js';
import { createTaskWithinTransaction } from './createTask.js';
import { buildFailureComment } from '../failure.js';
import { NotFoundError, ValidationError, InvalidTransitionError } from '../errors.js';
import { nowIso } from '../time.js';
import { observeRevisionInTx } from './observeRevision.js';
import { latestSubmissionFor, submissionById, ticketIsCurrent } from '../repo/submissions.js';
import { reserveRetry as reserveRetryRow, settleRetry as settleRetryRow, advanceRetryBudget, budgetByTask, deliveryExhaustionReported } from '../repo/retry.js';

const DEFAULT_DELIVERY_REPAIR_ATTEMPTS = 2;

/**
 * How long after the last observed delivery change (normally the merge) a merged PR without a red
 * or pending verdict ('none'/'unknown'/'passing') stays observed: CI often publishes post-merge
 * checks only after the first poll, or after a fast check already passed. Pending checks stay
 * observed until they settle.
 */
export const POST_MERGE_CHECK_PUBLICATION_MS = 60 * 60_000;

/**
 * A merged delivery whose post-merge checks have no final verdict yet — pending, or none/unknown/
 * passing within the publication window (another check may still be published) — so a later red
 * verdict still gets its follow-up task.
 * Shared by core's acceptance guard and the watcher's selection so the two agree.
 */
export function awaitingPostMergeChecks(
  d: Pick<DeliverySummary, 'prState' | 'checksState' | 'stateChangedAt'>,
  nowMs: number,
): boolean {
  if (d.prState !== 'merged') return false;
  if (d.checksState === 'pending') return true;
  if (d.checksState === 'failing') return false;
  const since = Date.parse(d.stateChangedAt);
  return Number.isFinite(since) && nowMs - since < POST_MERGE_CHECK_PUBLICATION_MS;
}

/** The names whose checks must pass on the merge commit, or null while the workspace does not ask for that or cannot. */
function verifyMergeNames(db: DB, row: TaskRow, d: DeliveryRow): string[] | null {
  const ws = d.provider === 'github' ? findWorkspaceByName(db, row.workspace_name) : undefined;
  return ws?.verify_merge === 1 ? parseRequiredChecks(ws.required_checks) : null;
}

/** A page shows when the last attempt was: how far that may move before the task is refreshed for it. */
const READ_REFRESH_MS = 10 * 60_000;

const isTracked = (row: TaskRow, rec: PostMergeRecord | null): rec is PostMergeRecord =>
  rec !== null && rec.settledAt === null && row.status === 'done' && !row.archived_at;

/** Store a record's next state; a red one gets its follow-up here. Touches the task only when something visible changed, or the last attempt moved on. */
function storePostMerge(db: DB, row: TaskRow, d: DeliveryRow, rec: PostMergeRecord, next: PostMergeRecord, ts: string): boolean {
  savePostMerge(db, row.id, next);
  if (next.state === 'red' && rec.state !== 'red') {
    const followUp = ensurePostMergeFollowUp(db, row, ts);
    if (followUp) noteFollowUp(db, row, d, followUp, ts);
  }
  const visible = (r: PostMergeRecord): string => JSON.stringify({ ...r, lastReadAt: r.lastReadAt !== null, lastAttemptAt: null, attempt: 0, attemptStartedAt: null });
  const changed = visible(rec) !== visible(next) ||
    (next.lastAttemptAt !== rec.lastAttemptAt && Date.parse(ts) - Date.parse(row.updated_at) >= READ_REFRESH_MS);
  if (changed) touch(db, row.id, ts);
  return changed;
}

const noteFollowUp = (db: DB, row: TaskRow, d: DeliveryRow, followUp: string, ts: string): void => {
  appendActivity(db, { taskId: row.id, type: 'comment', actor: 'agent', createdAt: ts,
    body: `Post-merge checks failed on PR ${d.pr_id ?? d.pr_url}; follow-up ${followUp} tracks the repair.` });
};

/**
 * The watcher calls this right before it asks the host about an open merge-commit record: it gives
 * out the next number and keeps the time. Only the answer to the newest number counts, so the read
 * that started last wins. A record whose time is up is settled instead and gets no number; the
 * watcher also calls it for those at the start of a tick, before anything can keep it from reading.
 */
export function beginPostMergeRead(db: DB, key: string, now: () => string = nowIso): { attempt: number | null } {
  return transaction(db, () => {
    const row = requireRow(db, key);
    const d = deliveryRowFor(db, row.id);
    const rec = d ? postMergeOf(d) : null;
    if (!d || !isTracked(row, rec)) return { attempt: null };
    const ts = now();
    const settled = settlePostMergeIfDue(rec, ts);
    if (settled !== rec) { storePostMerge(db, row, d, rec, settled, ts); return { attempt: null }; }
    savePostMerge(db, row.id, { ...rec, attempt: rec.attempt + 1, attemptStartedAt: ts });
    return { attempt: rec.attempt + 1 };
  });
}

/** The board's own server calls this for its open pages: they learn the outcome also when no watcher runs. */
export function settleDuePostMerges(db: DB, now: () => string = nowIso): void {
  const due = db.prepare(`SELECT t.key FROM task_delivery d JOIN task t ON t.id = d.task_id WHERE t.status = 'done' AND t.archived_at IS NULL
    AND d.post_merge IS NOT NULL AND json_extract(d.post_merge, '$.settledAt') IS NULL AND json_extract(d.post_merge, '$.mergedAt') <= ?`)
    .all(new Date(Date.parse(now()) - POST_MERGE_GIVE_UP_MS).toISOString()) as unknown as Array<{ key: string }>;
  for (const { key } of due) beginPostMergeRead(db, key, now);
}

/** The watcher's reasons for bouncing a delivering task back to the queue. */
export type DeliveryFailureReason = 'ci_failed' | 'pr_closed' | 'merge_conflict';

// The watcher (its own process) races the web server's human overrides on these rows, so unlike
// the single-process ops the status read happens INSIDE the BEGIN IMMEDIATE transaction.
function requireRow(db: DB, key: string) {
  const row = findRowByKey(db, key);
  if (!row) throw new NotFoundError(`task not found: ${key}`);
  return row;
}

/** The delivery state for one task (or null) — rides TaskDetail; exposed for the watcher too. */
export function getDelivery(db: DB, key: string): DeliverySummary | null {
  const row = requireRow(db, key);
  const d = deliveryRowFor(db, row.id);
  if (!d) return null;
  const spentPrs = spentPrsFor(db, row.id, row.status);
  return { ...toDeliverySummary(d), ...(spentPrs.length > 0 ? { spentPrs } : {}) };
}

/**
 * Seed a delivery row for a task already in 'delivering' that has none — the watcher's self-heal
 * for a raw in_review → delivering drag (approve seeds it in-transaction; a drag bypasses that).
 */
export function beginDelivery(db: DB, key: string, seed: { provider: DeliveryProvider; branch: string; prUrl?: string | null }, now: () => string = nowIso): DeliverySummary {
  return transaction(db, () => {
    const row = requireRow(db, key);
    if (row.status !== 'delivering') throw new ValidationError(`beginDelivery requires status 'delivering' (got ${row.status})`);
    // The drag passed the revision gate on the current implementation submission (nothing can
    // resubmit while delivering): bind it, so a later PR head is compared with what was approved.
    const sub = row.stage === 'implementation' ? latestSubmissionFor(db, row.id, 'implementation') : undefined;
    const spentPrs = spentPrsFor(db, row.id, row.status);
    const prUrl = seed.prUrl && !isSpentPr(spentPrs, { url: seed.prUrl }) ? seed.prUrl : null;
    upsertDelivery(db, row.id, { provider: seed.provider, branch: seed.branch, prUrl,
      submissionId: sub?.id ?? null, approvedHeadSha: sub?.head_sha ?? null }, now());
    return { ...toDeliverySummary(deliveryRowFor(db, row.id)!), ...(spentPrs.length > 0 ? { spentPrs } : {}) };
  });
}

/**
 * Record one watcher poll. Always refreshes checked_at; bumps the task (→ getVersion → UI refetch)
 * only when the observed PR/checks state actually changed. A confirmed merge also completes
 * the current delivery in this transaction, including during repair. Terminal/archived tasks and stale
 * observations are ignored so a slow provider response cannot overwrite a newer delivery.
 */
export function recordDeliveryCheck(db: DB, key: string, obs: DeliveryObservation, now: () => string = nowIso): { changed: boolean; skipped?: boolean; accepted: boolean; stateChangedAt: string | null; postMerge?: PostMergeRecord['state'] } {
  return transaction(db, () => {
    const row = requireRow(db, key);
    const d = deliveryRowFor(db, row.id);
    if (!d) return { changed: false, skipped: true, accepted: false, stateChangedAt: null }; // nothing seeded
    // A completed delivery stays observed while its merged PR's post-merge checks have no final
    // verdict, so a later red verdict still gets its follow-up task; nothing else about a done
    // task is observed, and only merge-commit check evidence counts as post-merge.
    const ts = now();
    const postMergeEvidence = obs.prState === 'merged' && obs.checksTarget === 'merge_commit';
    const rec = postMergeOf(d);
    const tracked = isTracked(row, rec) && obs.prState === 'merged' && obs.postMerge?.attempt !== undefined;
    const awaitingPostMerge = row.status === 'done' && rec === null && postMergeEvidence &&
      awaitingPostMergeChecks(toDeliverySummary(d), Date.parse(ts));
    if (row.archived_at || !(tracked || awaitingPostMerge || ['delivering', 'queued', 'in_progress', 'blocked', 'in_review'].includes(row.status))) return { changed: false, skipped: true, accepted: false, stateChangedAt: null };
    const expected = obs.expected;
    if (expected && (expected.status !== row.status || expected.branch !== d.branch ||
        expected.prUrl !== d.pr_url || expected.stateChangedAt !== d.state_changed_at)) return { changed: false, skipped: true, accepted: false, stateChangedAt: null };
    if (rec && tracked) {
      const next = applyPostMergeRead(rec, obs.postMerge!, obs.prUrl ?? null, ts);
      if (next === rec) return { changed: false, skipped: true, accepted: false, stateChangedAt: null };
      return { changed: storePostMerge(db, row, d, rec, next, ts), accepted: true, stateChangedAt: d.state_changed_at, postMerge: next.state };
    }
    // This delivery gets a record at the merge, and only numbered reads are evidence for that. A task
    // that was done before the setting came on has none and stays on the older path.
    const found: PostMergeRead = { ...obs.postMerge, sha: obs.postMerge?.sha ?? obs.mergeCommitSha };
    if (row.status !== 'done' && verifyMergeNames(db, row, d)) {
      if (obs.prState === 'merged') obs = { ...obs, checksState: 'unknown', checksTarget: undefined, failing: undefined, checks: undefined };
      // the workspace points at another repository now: keep the address, so that the merge shows it
      else if (obs.prUrl && d.pr_url && repoOf(obs.prUrl) !== repoOf(d.pr_url)) obs = { ...obs, prUrl: d.pr_url };
    }
    const pr = { id: obs.prId !== undefined ? obs.prId : obs.prUrl !== undefined ? null : d.pr_id, url: obs.prUrl !== undefined ? obs.prUrl : d.pr_url };
    if (obs.prState === 'merged' && isSpentPr(spentPrsFor(db, row.id, row.status), pr)) return { changed: false, skipped: true, accepted: false, stateChangedAt: null };
    // A spent PR stays spent, also when its head is the approved commit: that exception is only for the rule below.
    // An earlier round's merge that a person completed by hand left no note: write one, so the PR is
    // spent from here on, and start the delivery's observation anew: the address is dropped, so the next
    // poll looks for this round's own PR, and a slower poll that saw this one open is refused.
    const prRef = pr.id ?? pr.url;
    const current = obs.expectedStateChangedAt === undefined || obs.expectedStateChangedAt === d.state_changed_at;
    if (prRef && current && row.status !== 'done' && isEarlierRoundPr(db, d, obs)) {
      if ((!d.pr_id && !d.pr_url) || isSpentPr([prRef], { id: d.pr_id, url: d.pr_url }))
        upsertDelivery(db, row.id, { provider: d.provider, branch: d.branch, prUrl: null, submissionId: d.submission_id, approvedHeadSha: d.approved_head_sha }, ts);
      appendActivity(db, { taskId: row.id, type: 'comment', actor: 'agent', body: formatEarlierPrBody(prRef), createdAt: ts });
      touch(db, row.id, ts);
      return { changed: false, skipped: true, accepted: false, stateChangedAt: null };
    }
    // An answer whose read ticket lost to a read that started later reports an outdated head: keep
    // the rest of it (PR/checks state) but not the head, here or on the submission below.
    const lateHead = d.submission_id !== null && !ticketCounts(db, d.submission_id, obs.readTicket);
    const { changed, accepted } = updateDeliveryObservation(db, d, lateHead ? { ...obs, headSha: undefined } : obs, ts);
    if (!accepted) return { changed: false, skipped: true, accepted: false, stateChangedAt: null };
    // The provider's PR head is a revision observation too: a head that is not the approved one
    // means the branch moved after approval, and the approved submission reads stale.
    // A check that learned no head still proves the provider is reachable again: it clears an
    // earlier provider failure (the known head is kept, so a proven mismatch stays stale).
    // Observations are ordered by the board-issued read ticket the watcher took before its request:
    // a late answer can't restore an older head over a read that started after it.
    if (d.submission_id !== null && !lateHead && (obs.headSha || providerErrorPending(db, d.submission_id)))
      observeRevisionInTx(db, row.id, { submissionId: d.submission_id, headSha: obs.headSha ?? null, source: 'provider',
        readTicket: obs.readTicket?.ticket, readStartedAt: obs.readStartedAt }, ts);
    const stateChangedAt = changed ? ts : d.state_changed_at;
    if (awaitingPostMerge) {
      const followUp = ensurePostMergeFollowUp(db, row, ts);
      if (followUp) noteFollowUp(db, row, d, followUp, ts);
      if (changed) touch(db, row.id, ts);
      return { changed, accepted, stateChangedAt };
    }
    if (reconcileMergedDelivery(db, row, ts, undefined, postMergeEvidence, found, d.pr_url)) return { changed: true, accepted, stateChangedAt };
    if (changed) touch(db, row.id, ts);
    return { changed, accepted, stateChangedAt };
  });
}

/** May an answer read under `ticket` still be recorded for the bound submission? A ticket for
 *  another submission never counts; no ticket (an older watcher) counts and takes the next one. */
function ticketCounts(db: DB, submissionId: number, ticket: RevisionReadTicket | undefined): boolean {
  if (ticket === undefined) return true;
  const s = submissionById(db, submissionId);
  return ticket.submissionId === submissionId && s !== undefined && ticketIsCurrent(s, ticket.ticket);
}

function providerErrorPending(db: DB, submissionId: number): boolean {
  const s = submissionById(db, submissionId);
  return s?.last_observation_source === 'provider' && s.last_observation_error !== null;
}

export interface DeliveryCheckFailureInput {
  error: string;
  /** The delivery episode the failed poll was started for (same fence as recordDeliveryCheck). */
  expected?: { status: Status; branch: string; prUrl: string | null; stateChangedAt: string } | undefined;
  /** The approved submission that episode was bound to. */
  submissionId?: number | null | undefined;
  /** When the failed poll started, on the watcher's clock: display only. */
  readStartedAt?: string | undefined;
  /** The read ticket taken before the poll (see DeliveryObservation): a read that started later wins. */
  readTicket?: RevisionReadTicket | undefined;
  /** The number of a failed read of a merge-commit record (beginPostMergeRead). */
  postMergeAttempt?: number | undefined;
}

/**
 * The watcher could not reach the provider for this delivery: record a failed revision
 * observation for the approved submission, so the board shows unknown freshness during the
 * outage instead of the last good answer. The known head is kept (a proven mismatch stays
 * stale). No-op for unbound (historical) deliveries, tasks the watcher no longer owns, and a poll
 * fenced to a delivery episode or submission that is no longer current.
 */
export function recordDeliveryCheckFailure(db: DB, key: string, input: DeliveryCheckFailureInput, now: () => string = nowIso): { recorded: boolean } {
  return transaction(db, () => {
    const row = requireRow(db, key);
    const d = deliveryRowFor(db, row.id);
    const rec = d ? postMergeOf(d) : null;
    if (d && input.postMergeAttempt !== undefined) {
      const ts = now();
      const e = input.expected;
      const current = !e || (e.status === row.status && e.prUrl === d.pr_url && e.stateChangedAt === d.state_changed_at);
      const next = current && isTracked(row, rec) ? applyPostMergeRead(rec, { attempt: input.postMergeAttempt, error: input.error.slice(0, 500) }, null, ts) : rec;
      if (!rec || !next || next === rec) return { recorded: false };
      storePostMerge(db, row, d, rec, next, ts);
      return { recorded: true };
    }
    if (row.archived_at || !['delivering', 'queued', 'in_progress', 'blocked', 'in_review'].includes(row.status)) return { recorded: false };
    if (!d || d.submission_id === null) return { recorded: false };
    // The poll that failed was started for one delivery episode: once that episode changed (a bounce,
    // a re-approval of another submission), its failure says nothing about the current one.
    const expected = input.expected;
    if (expected && (expected.status !== row.status || expected.branch !== d.branch ||
        expected.prUrl !== d.pr_url || expected.stateChangedAt !== d.state_changed_at)) return { recorded: false };
    if (input.submissionId !== undefined && input.submissionId !== d.submission_id) return { recorded: false };
    const error = input.error.trim().slice(0, 500) || 'provider check failed';
    if (!ticketCounts(db, d.submission_id, input.readTicket)) return { recorded: false };
    return { recorded: observeRevisionInTx(db, row.id, { submissionId: d.submission_id, headSha: null, source: 'provider', error,
      readTicket: input.readTicket?.ticket, readStartedAt: input.readStartedAt }, now()) !== null };
  });
}

/**
 * Finish a previously observed merged delivery. The stored facts, not a caller's note, authorize
 * completion. Used to recover legacy queued deliveries before dispatching another worker.
 */
export function completeDelivery(db: DB, key: string, note: string, expectedStateChangedAt?: string, now: () => string = nowIso): TaskDetail {
  return transaction(db, () => {
    const row = requireRow(db, key);
    if (expectedStateChangedAt !== undefined && deliveryRowFor(db, row.id)?.state_changed_at !== expectedStateChangedAt)
      throw new InvalidTransitionError(`stale delivery observation for ${key}`);
    if (!reconcileMergedDelivery(db, row, now(), note))
      throw new InvalidTransitionError(`completion requires a current merged delivery: ${key}`);
    return toDetail(db, findRowByKey(db, key)!);
  });
}

/** Runs inside the caller's transaction (observation, retry, or claim); never nests a transaction. */
export function reconcileMergedDelivery(db: DB, row: TaskRow, ts: string, note?: string, postMergeEvidence = false, found?: PostMergeRead, knownUrl: string | null = null): boolean {
  if (row.archived_at || row.kind !== 'code' || row.stage !== 'implementation' ||
      !['delivering', 'queued', 'in_progress', 'blocked', 'in_review'].includes(row.status)) return false;
  const d = deliveryRowFor(db, row.id);
  if (!d || d.pr_state !== 'merged' || !d.pr_url || !d.checked_at || d.branch !== row.branch) return false;
  const spent = spentPrsFor(db, row.id, row.status);
  if (isSpentPr(spent, { id: d.pr_id, url: d.pr_url })) return false;
  // A repair may already have submitted a replacement PR, pending its own approval.
  const latestPr = latestPrLinkUrl(db, row.id, spent);
  if (latestPr && latestPr !== d.pr_url) return false;
  assertTransition(row.status, 'done', 'agent');
  setStatus(db, row.id, 'done', ts);
  endSession(db, row.id, ts);
  // A repair worker still running has nothing left to own: retire its fence with its session, so
  // its late output is stale and a reopened task is free for a new claimant.
  const live = currentExecution(db, row.id);
  if (live && operationPhase(live.operation) === 'queued') settleExecution(db, live.id, 'cancelled', ts, 'delivery already merged');
  const names = verifyMergeNames(db, row, d);
  if (names) savePostMerge(db, row.id, newPostMergeRecord(names, d.pr_url, found ?? { sha: toDeliverySummary(d).mergeCommitSha }, knownUrl, ts));
  // Failing PR-head checks on a merged PR are history, not post-merge evidence: no follow-up.
  const followUp = postMergeEvidence ? ensurePostMergeFollowUp(db, row, ts) : null;
  const body = formatMergedCompletionBody(d.pr_id ?? d.pr_url, names ? toDeliverySummary(deliveryRowFor(db, row.id)!, ts).checksState : d.checks_state, followUp);
  appendActivity(db, { taskId: row.id, type: 'status_change', actor: 'agent', fromStatus: row.status,
    toStatus: 'done', body: note ? `${body}\n${note}` : body, createdAt: ts });
  return true;
}

/**
 * Failing post-merge (merge-commit) checks on a merged delivery become one linked backlog task in the same
 * workspace: it references the PR as a plain 'url' link (a 'pr' link would seed the follow-up's
 * own delivery with the already-merged PR on approval), depends on the original task, and lists
 * the red checks. Idempotent per PR (an existing dependent linking that PR counts). Returns the new task's key,
 * or null when nothing was created. Runs inside the caller's transaction.
 */
function ensurePostMergeFollowUp(db: DB, row: TaskRow, ts: string): string | null {
  const d = deliveryRowFor(db, row.id);
  // for a delivery with a merge-commit record the summary speaks with that record's verdict
  const summary = d ? toDeliverySummary(d, ts) : null;
  if (!d || !summary || d.pr_state !== 'merged' || summary.checksState !== 'failing' || !d.pr_url) return null;
  const linkFollowUp = (followUp: string): void => { if (summary.postMerge) savePostMerge(db, row.id, { ...summary.postMerge, followUp }); };
  const existing = db.prepare(
    `SELECT t.key FROM task t JOIN task_dependency dep ON dep.task_id = t.id JOIN link l ON l.task_id = t.id
      WHERE dep.depends_on_task_id = ? AND l.kind IN ('url', 'pr') AND l.url = ? LIMIT 1`,
  ).get(row.id, d.pr_url) as { key: string } | undefined;
  if (existing) { linkFollowUp(existing.key); return null; }
  const pr = d.pr_id ?? d.pr_url;
  const failing = summary.failing.map((f) => `- ${f.name}${f.url ? ` — ${f.url}` : ''}`).join('\n') || '- (no check names reported)';
  const task = createTaskWithinTransaction(db, {
    title: `Fix post-merge checks for ${row.key} (PR ${pr})`,
    spec: `${row.key} "${row.title}" was merged in ${d.pr_url}, but the checks on the merge commit failed:\n${failing}\n\nThe original delivery is complete; this task repairs the post-merge failures on the default branch.`,
    acceptanceCriteria: '1. The failing post-merge checks listed in the spec pass on the default branch.',
    stage: 'description',
    workspace: row.workspace_name,
    links: [{ kind: 'url', label: `PR ${pr}`, url: d.pr_url }],
    actor: 'agent',
  }, () => ts);
  insertDependency(db, task.id, row.id, ts);
  linkFollowUp(task.key);
  return task.key;
}

/**
 * The watcher's bounce: CI failed, the PR was closed unmerged, or the PR cannot merge cleanly
 * ⇒ one transaction posting a `failure/v1` comment (reason ci_failed | pr_closed |
 * merge_conflict — rendered by the existing failure chip, carried into the next claim payload so
 * the fixing session reads why) AND re-queuing the task.
 * Comment + requeue must not tear: a requeue without the why (or the why without the requeue)
 * would strand the next agent/human without context.
 * With the delivery repair budget spent there is no bounce: the returned task is still
 * `delivering` and its failure is `repair_exhausted` (posted once, until Restart task).
 */
export function failDelivery(
  db: DB,
  key: string,
  input: { reason: DeliveryFailureReason; detail: string; body?: string | undefined; expectedStateChangedAt?: string | undefined },
  now: () => string = nowIso,
): TaskDetail {
  return transaction(db, () => {
    const row = requireRow(db, key);
    if (row.status !== 'delivering') throw new InvalidTransitionError(`delivery failure requires delivering (got ${row.status})`);
    assertTransition(row.status, 'queued', 'agent');
    if (input.expectedStateChangedAt !== undefined && deliveryRowFor(db, row.id)?.state_changed_at !== input.expectedStateChangedAt)
      throw new InvalidTransitionError(`stale delivery observation for ${key}`);
    const ts = now();
    const repair = reserveRetryRow(db, row.id, key, { operation: 'delivery', maxAttempts: DEFAULT_DELIVERY_REPAIR_ATTEMPTS }, ts);
    if (!repair) {
      // Out of repairs: no bounce. The task stays in Delivering with one skip-listed
      // `repair_exhausted` note per budget generation (not per Task.failure, which a later
      // supervisor note can supersede), so the board and the notifier ask a human to Restart
      // task — which starts a new delivery budget generation and supersedes this note.
      if (!deliveryExhaustionReported(db, row.id)) {
        const max = budgetByTask(db, row.id, 'delivery')?.maxAttempts ?? DEFAULT_DELIVERY_REPAIR_ATTEMPTS;
        appendActivity(db, { taskId: row.id, type: 'comment', actor: 'agent', createdAt: ts, body: buildFailureComment({
          reason: 'repair_exhausted', source: 'watcher', attempt: max, maxAttempts: max,
          detail: `delivery repair budget exhausted — ${input.detail}`,
          body: `${input.body ? `${input.body}\n\n` : ''}All ${max} automatic delivery repairs are spent, so the task stays in Delivering. A human must Restart task to allow another repair, or fix and merge the PR by hand.`,
        }) });
        touch(db, row.id, ts);
      }
      return toDetail(db, findRowByKey(db, key)!);
    }
    const comment = buildFailureComment({
      reason: input.reason, detail: input.detail, source: 'watcher', attempt: repair.attempt, maxAttempts: repair.maxAttempts,
      ...(input.body !== undefined ? { body: input.body } : {}),
    });
    appendActivity(db, { taskId: row.id, type: 'comment', actor: 'agent', body: comment, createdAt: ts });
    setStatus(db, row.id, 'queued', ts); // clears the claimant like every path into 'queued'
    appendActivity(db, { taskId: row.id, type: 'status_change', actor: 'agent', fromStatus: row.status, toStatus: 'queued', body: input.detail, createdAt: ts });
    settleRetryRow(db, repair.id, 'failed', ts, input.detail);
    // The repair is new work (merge main, fix CI), not a retry of the earlier implementation
    // rounds — without a fresh worker budget the dispatcher silently skips it. The delivery
    // budget above bounds how often this can happen; its final bounce is left for a human.
    if (repair.attempt < repair.maxAttempts) advanceRetryBudget(db, row.id, `dispatcher:${row.stage}`, ts, 'delivery repair');
    return toDetail(db, findRowByKey(db, key)!);
  });
}
