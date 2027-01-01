import type { DB } from '../db.js';
import type { Actor, DeliveryProvider, ExpectedRevision, ReviewBrief, ReviewRevision, Status, SubmissionSummary } from '../types.js';
import { NEXT_STAGE } from '../types.js';
import { buildReviewBrief } from '../reviewBrief.js';
import type { TaskRow } from '../repo/tasks.js';
import { setStatus, setStage, aiReviewFor, submissionFor, toDetail, findRowByKey } from '../repo/tasks.js';
import { appendActivity, latestAiReviewComments } from '../repo/activity.js';
import { parseChangeText } from '../aiReview.js';
import { upsertDelivery, deliveryRowFor, spentPrsFor } from '../repo/delivery.js';
import { latestPrLinkUrl } from '../repo/links.js';
import { assertTransition } from '../transitions.js';
import { InvalidTransitionError, NotFoundError, ReviewRefusedError, ValidationError } from '../errors.js';
import { reviewCards, changedCards, recordsDiffer, cardsPhrase, type CardFacts, type ReviewCard, type ReviewLook } from '../reviewCards.js';
import type { ChangeAreas } from '../changeAreas.js';
import { resetRetryBudget as resetRetryBudgetRow } from '../repo/retry.js';
import { findWorkspaceByName } from '../repo/workspaces.js';
import { parseRequiredChecks } from '../workspaceProfile.js';
import { submissionChecksFor } from './submissionChecks.js';

const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : 'unknown');

/** The approval expectation for the submission a reader currently sees on a task (detail or list
 *  row); null when none is tracked (historical tasks approve unnamed). */
export function expectedRevisionOf(task: { submission?: { id: number; headSha: string | null } | null }): ExpectedRevision | null {
  return task.submission ? { submissionId: task.submission.id, headSha: task.submission.headSha } : null;
}

/** The cards a person had in front of them, and what the change touches now (read with git, so before
 *  the transaction; null = not looked at). */
export interface ShownCards { ids: readonly string[]; areas: ChangeAreas | null }

function cardFactsFor(db: DB, row: TaskRow): CardFacts {
  const detail = toDetail(db, row);
  const ws = findWorkspaceByName(db, row.workspace_name);
  const submissionChecks = detail.submission ? submissionChecksFor(db, row.id, detail.submission.id) : null;
  const latestReview = latestAiReviewComments(db, [row.id]).get(row.id);
  const changeText = latestReview && latestReview.id === detail.aiReview?.reviewId ? parseChangeText(latestReview.body) : null;
  return { ...detail, submissionChecks, ciMode: ws?.ci_mode ?? null, requiredChecks: parseRequiredChecks(ws?.required_checks ?? null), changeText };
}

/** Works the cards out again, inside the transaction that decides. With the diff (approve) one that was
 *  not shown refuses it. Without (request changes) only the cards from the board's records count, and
 *  there one that went away refuses it as well: it may be what the feedback is about. */
export function assertShownCards(db: DB, row: TaskRow, shown: ShownCards, expected: ExpectedRevision | null, changed = false): ReviewCard[] {
  if (expected?.headSha === undefined) throw new ValidationError('a decision on cards names the submission and its commit');
  if (submissionFor(db, row)?.headSha !== expected.headSha) throw new ReviewRefusedError(`the decision names another commit than the submission of ${row.key}`, 'newer_submission');
  const { cards } = reviewCards(cardFactsFor(db, row), shown.areas);
  if (changed || (shown.areas ? changedCards(shown.ids, cards).length > 0 : recordsDiffer(shown.ids, cards)))
    throw new ReviewRefusedError(`${row.key} changed since it was shown; look at the present state and decide again`, 'cards_changed', cards);
  return cards;
}

export function lookAtReview(db: DB, key: string, areas: ChangeAreas | null): ReviewLook {
  const row = findRowByKey(db, key);
  if (!row) throw new NotFoundError(`task not found: ${key}`);
  if (row.status !== 'in_review' || row.kind !== 'code' || row.stage !== 'implementation')
    throw new ReviewRefusedError(`${key} is not an implementation in review`, 'not_in_review');
  return reviewCards(cardFactsFor(db, row), areas);
}

/** A decision names the submission it is for: refuse one that was replaced, or another commit. */
export function assertNamedSubmission(row: TaskRow, sub: SubmissionSummary | null, expected: ExpectedRevision, what: string): void {
  if (!sub) throw new InvalidTransitionError(`${row.key} has no recorded submission #${expected.submissionId} to decide on`);
  if (expected.submissionId !== sub.id)
    throw new ReviewRefusedError(`${what} names submission #${expected.submissionId}, but the current submission of ${row.key} is #${sub.id}; review the current submission first`, 'newer_submission');
  if (expected.headSha != null && sub.headSha !== null && expected.headSha !== sub.headSha)
    throw new ReviewRefusedError(`${what} names revision ${short(expected.headSha)}, but submission #${sub.id} is at ${short(sub.headSha)}`, 'newer_submission');
}

/**
 * The revision gate: the human approves the submission they looked at. A named submission that is
 * no longer the stage's latest, or a named head that is not the submitted one, is refused. An
 * implementation whose branch was observed at a different head since submit is refused for every
 * caller — a new push needs its own review, it cannot inherit the previous revision's verdict —
 * including a human closing the review by a raw status move (ops/updateStatus.ts). Historical
 * tasks (no submission) approve as before.
 */
export function assertApprovableRevision(db: DB, row: TaskRow, expected: ExpectedRevision | null, requireExpected = false): SubmissionSummary | null {
  const sub = submissionFor(db, row);
  if (expected) assertNamedSubmission(row, sub, expected, 'approval');
  if (sub && sub.stage === 'implementation' && sub.freshness === 'stale') {
    const seen = sub.lastObservation;
    throw new ReviewRefusedError(`${row.key} changed since submission #${sub.id} (${short(sub.headSha)}) was reviewed: the branch is now at ${short(seen?.headSha)} (observed via ${seen?.source ?? 'git'} at ${seen?.observedAt ?? 'an unknown time'}${seen?.error ? `; the latest refresh failed: ${seen.error}` : ''}); request changes so the new revision is submitted and reviewed`, 'branch_moved');
  }
  // A human approval (the approve action or a raw status close — a board drag) is resolved against
  // whatever is current when it lands, so with a tracked submission it must say which one it
  // approves: a replacement that arrived after the human looked would otherwise be approved unseen.
  // Historical tasks have none to name.
  if (requireExpected && !expected && sub)
    throw new InvalidTransitionError(`closing the review of ${row.key} must name the submission it approves (current: #${sub.id}); reload and retry`);
  return sub;
}

/**
 * Approving while the git/provider observation of the head failed is allowed, but it is its own
 * audited human action, never a silent pass — on the approve action and a raw status close alike.
 * (A submission that never recorded a head — an older worker, no origin — says so in the approval
 * note instead: 'at an unknown revision'.)
 */
export function auditUnknownFreshness(db: DB, row: TaskRow, approved: SubmissionSummary | null, ts: string, actorUserId: number | null, actorDelegate: string | null = null): void {
  const failed = approved?.stage === 'implementation' ? approved.lastObservation : null;
  if (!approved || !failed?.error) return;
  appendActivity(db, { taskId: row.id, type: 'comment', actor: 'human', createdAt: ts, actorUserId, actorDelegate,
    body: `approved submission #${approved.id} with unknown revision freshness: the ${failed.source} observation at ${failed.observedAt} failed (${failed.error})` });
}

const DEFAULT_DELIVERY_REPAIR_ATTEMPTS = 2;

/** Approve-time routing decision: non-null ⇒ the implementation approve enters 'delivering'
 *  under this provider (reviewApprove computes it from the workspace's origin URL). */
export interface DeliverySeed { provider: DeliveryProvider; }

/**
 * Approving a code task over must-fix issues or open decisions is a deliberate call — the human
 * records why. Minor issues only stay one click, so warnings don't train people to type filler.
 * A pr-review task keeps its plain "Mark reviewed": its review lives on the PR, not here.
 */
function needsReason(row: TaskRow, brief: ReviewBrief | null): boolean {
  return row.kind === 'code' && (brief?.headline === 'changes_needed' || brief?.headline === 'your_call');
}

/** Whether approving this in-review task needs a reason — for paths that approve outside
 *  applyApproval (a raw in_review → done status move). */
export function approvalNeedsReason(db: DB, row: TaskRow): boolean {
  return needsReason(row, buildReviewBrief(aiReviewFor(db, row.id), row.acceptance_criteria, row.stage));
}

/** "2 must-fix, 3 open decisions and 2 minor issues" — the non-zero parts of the brief. Nothing
 *  parses this; the override comment is for the human reading the activity log. */
function openIssuesPhrase(brief: ReviewBrief): string {
  const { must, call, should, fyi } = brief.counts;
  const parts = [
    must > 0 ? `${must} must-fix` : null,
    call > 0 ? `${call} open decision${call === 1 ? '' : 's'}` : null,
    should + fyi > 0 ? `${should + fyi} minor issue${should + fyi === 1 ? '' : 's'}` : null,
  ].filter((p): p is string => p !== null);
  if (parts.length === 0) return 'the AI review';
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)!}`;
}

/**
 * The approve action for an in_review task: a doc stage (description, or legacy plan) advances to
 * the next stage and re-queues; the implementation stage closes the task (by a human,
 * or by the opt-in auto-approve policy, which always passes a delivery seed). With a `delivery` seed the implementation approve
 * routes to 'delivering' instead of 'done' — done then means the watcher verified the PR
 * merged, with actual check results retained (or a human force-completed). Runs INSIDE an
 * already-open transaction: `transaction()` cannot nest, and this body is shared by
 * `reviewApprove` (human) and `addComment`'s auto-approve hook (agent, on the reviewer's
 * verdict: doc stages without a seed, an opted-in implementation with one).
 *
 * `note` rides the status_change body, prefixing the stage-advance trail
 * (e.g. 'auto-approved: clean AI review; stage description → implementation').
 * `overrideReason` is the human's why, always recorded, with the `cards` it was given for; it is required when the
 * review brief has must-fix issues or open decisions (headline changes_needed / your_call).
 * `revision` is the submission the human approved (reviewApprove's revision gate); it rides the
 * implementation status_change note and the delivery row (approved head vs the PR head seen later).
 */
export function applyApproval(db: DB, row: TaskRow, actor: Actor, ts: string, note?: string, actorUserId: number | null = null, delivery: DeliverySeed | null = null, overrideReason: string | null = null, revision: ReviewRevision | null = null, autoApproval: { reason: string } | null = null, actorDelegate: string | null = null, cards: readonly ReviewCard[] = []): void {
  // Break-glass audit trail: approving while the *current* AI review has open findings
  // logs an override comment. Derived, no schema change; the override-rate KPI reads the
  // same condition from the activity log (findingsAtApproval). Pending/clean ⇒ no override.
  // Only a human overrides: the doc-stage policy may advance past warnings and notes, and its
  // status_change note says so (so actorUserId is the approving human here, never the agent).
  const review = aiReviewFor(db, row.id);
  const brief = buildReviewBrief(review, row.acceptance_criteria, row.stage);
  const reason = overrideReason?.trim() || null;
  if (actor === 'human' && needsReason(row, brief) && reason === null)
    throw new ValidationError('approving over must-fix issues or open decisions needs a reason');
  if (actor === 'human' && cards.length > 0 && reason === null) throw new ValidationError('approving with something left to look at needs a reason');
  const overridden = review && brief && (review.verdict === 'findings' || review.verdict === 'disputed') ? brief : null;
  if (actor === 'human' && (overridden || reason !== null)) {
    const over = cards.length > 0 ? cardsPhrase(cards) : overridden ? openIssuesPhrase(overridden) : null;
    appendActivity(db, {
      taskId: row.id, type: 'comment', actor: 'human',
      body: `${overridden ? 'override: ' : ''}approved ${over === null ? 'with a reason' : `over ${over}`}${reason === null ? '' : `\n\nReason: ${reason}`}`,
      createdAt: ts, actorUserId, actorDelegate,
    });
  }
  if (row.stage === 'implementation') {
    // A human approves an implementation — except under the Task Intelligence auto-approve policy
    // (core/src/autoApprove.ts), which always routes through delivery so a PR and CI gate follow.
    if (actor !== 'human' && autoApproval === null) throw new InvalidTransitionError('the implementation review is approved by a human or the auto-approve policy');
    if (autoApproval !== null && (actor !== 'agent' || delivery === null || revision?.headSha == null))
      throw new InvalidTransitionError('an auto-approval needs a delivery and a reviewed head');
    const to: Status = delivery ? 'delivering' : 'done';
    assertTransition('in_review', to, actor);
    setStatus(db, row.id, to, ts);
    // seed (or refresh, on a re-approval) the delivery row inside the same transaction — the
    // watcher must never find a delivering task it can't attribute to a provider/branch. The
    // repair budget is created only for the first episode; a successful worker resubmission must
    // not reset it or CI can bounce forever.
    if (delivery) {
      const newDeliveryEpisode = deliveryRowFor(db, row.id) === undefined;
      upsertDelivery(db, row.id, { provider: delivery.provider, branch: row.branch!, prUrl: latestPrLinkUrl(db, row.id, spentPrsFor(db, row.id, row.status)), submissionId: revision?.submissionId ?? null, approvedHeadSha: revision?.headSha ?? null }, ts);
      if (newDeliveryEpisode)
        resetRetryBudgetRow(db, row.id, 'delivery', DEFAULT_DELIVERY_REPAIR_ATTEMPTS, ts, 'new delivery episode');
    }
    appendActivity(db, {
      taskId: row.id, type: 'status_change', actor, fromStatus: 'in_review', toStatus: to, createdAt: ts,
      body: [autoApproval?.reason ?? '', delivery ? 'approved — awaiting PR merge; check results remain visible' : '',
        revision ? `approved submission #${revision.submissionId} at ${revision.headSha ? revision.headSha.slice(0, 7) : 'an unknown revision'}` : '']
        .filter(Boolean).join('; '), actorUserId, actorDelegate,
    });
    return;
  }
  const next = NEXT_STAGE[row.stage];
  assertTransition('in_review', 'queued', actor);
  setStage(db, row.id, next, ts);
  setStatus(db, row.id, 'queued', ts); // clears the claimant — the next stage is anyone's claim
  appendActivity(db, {
    taskId: row.id, type: 'status_change', actor, fromStatus: 'in_review', toStatus: 'queued', createdAt: ts,
    body: `${note ?? 'approved'}; stage ${row.stage} → ${next}`, actorUserId, actorDelegate,
  });
}
