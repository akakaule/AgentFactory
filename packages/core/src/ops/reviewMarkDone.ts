import type { DB } from '../db.js';
import type { ExpectedRevision, TaskDetail } from '../types.js';
import { transaction } from '../transaction.js';
import { assertTransition } from '../transitions.js';
import { findRowByKey, toDetail, setStatus, submissionFor, aiReviewFor } from '../repo/tasks.js';
import { appendActivity } from '../repo/activity.js';
import { endSession } from '../repo/agentSessions.js';
import { insertLinks } from '../repo/links.js';
import { NotFoundError, InvalidTransitionError, ValidationError } from '../errors.js';
import { nowIso } from '../time.js';

const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : 'unknown');

export interface ReviewMarkDoneInput {
  /** Required human explanation (e.g. "Merged directly in PR #124"). */
  reason: string;
  /** Optional PR URL to record on the task if it was merged outside the board's delivery flow. */
  prUrl?: string | null | undefined;
  /** Submission the human looked at; refuses a superseded submission while allowing a stale branch head. */
  expected?: ExpectedRevision | null | undefined;
  actorUserId?: number | null | undefined;
  actorDelegate?: string | null | undefined;
}

function validateHttpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ValidationError('PR URL must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError('PR URL must use http:// or https://');
  }
  return parsed.toString();
}

function prLabelFromUrl(url: string): string {
  const ghMatch = url.match(/\/pull\/(\d+)(?:[/?#]|$)/);
  if (ghMatch?.[1]) return `PR #${ghMatch[1]}`;
  const adoMatch = url.match(/\/pullrequest\/(\d+)(?:[/?#]|$)/i);
  if (adoMatch?.[1]) return `PR #${adoMatch[1]}`;
  return 'PR';
}

/**
 * Deliberate, human-only break-glass close for an implementation review whose work landed
 * externally (e.g. an extra fix was pushed and the PR was merged directly on GitHub/ADO, leaving
 * the board submission stale and blocking normal Approve → deliver).
 *
 * Unlike `reviewApprove` / raw `updateStatus`, this permits closing a stale implementation
 * submission directly to `done`, while still:
 * - refusing superseded submissions (a newer worker submission arrived since the human looked),
 * - requiring a non-empty reason (recorded on the activity log with human attribution),
 * - logging an AI-review override comment if open findings exist (keeping override KPIs accurate).
 */
export function reviewMarkDone(
  db: DB,
  key: string,
  input: ReviewMarkDoneInput,
  now: () => string = nowIso,
): TaskDetail {
  const reason = input.reason.trim();
  if (!reason) throw new ValidationError('marking a review done directly requires a reason');
  if (reason.length > 2000) throw new ValidationError('reason must be at most 2000 characters');
  const prUrl = input.prUrl?.trim() ? validateHttpUrl(input.prUrl.trim()) : null;

  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    if (row.archived_at !== null) {
      throw new InvalidTransitionError(`an archived task cannot change status — unarchive it first: ${key}`);
    }
    if (row.status !== 'in_review') {
      throw new InvalidTransitionError(`mark done requires in_review (got ${row.status})`);
    }
    if (row.kind !== 'code' || row.stage !== 'implementation') {
      throw new InvalidTransitionError(`mark done directly is only available for implementation reviews (got ${row.kind}/${row.stage})`);
    }

    const sub = submissionFor(db, row);
    if (input.expected) {
      if (!sub) {
        throw new InvalidTransitionError(`${row.key} has no recorded submission #${input.expected.submissionId}`);
      }
      if (input.expected.submissionId !== sub.id) {
        throw new InvalidTransitionError(`mark done names submission #${input.expected.submissionId}, but the current submission of ${row.key} is #${sub.id}; reload and review the current submission`);
      }
    }

    assertTransition('in_review', 'done', 'human');
    const ts = now();
    const actorUserId = input.actorUserId ?? null;
    const actorDelegate = input.actorDelegate ?? null;

    // Preserve override audit trail when open AI review findings exist (including on a stale review
    // whose verdict degraded to 'pending' when the branch moved).
    const review = aiReviewFor(db, row.id);
    if (review && (review.verdict === 'findings' || review.verdict === 'disputed' || review.findings > 0)) {
      appendActivity(db, {
        taskId: row.id,
        type: 'comment',
        actor: 'human',
        actorUserId,
        actorDelegate,
        createdAt: ts,
        body: `override: marked done directly over open AI review findings\n\nReason: ${reason}`,
      });
    }

    if (prUrl) {
      insertLinks(db, row.id, [{ kind: 'pr', label: prLabelFromUrl(prUrl), url: prUrl }]);
    }

    setStatus(db, row.id, 'done', ts);
    endSession(db, row.id, ts);

    const revParts: string[] = [];
    if (sub) {
      revParts.push(`submission #${sub.id} at ${short(sub.headSha)}`);
      if (sub.freshness === 'stale' && sub.lastObservation?.headSha) {
        revParts.push(`branch moved to ${short(sub.lastObservation.headSha)}`);
      }
    }
    const header = revParts.length > 0
      ? `marked done directly (${revParts.join('; ')})`
      : 'marked done directly';
    const bodyLines = [header, `Reason: ${reason}`];
    if (prUrl) bodyLines.push(`PR: ${prUrl}`);

    appendActivity(db, {
      taskId: row.id,
      type: 'status_change',
      actor: 'human',
      actorUserId,
      actorDelegate,
      fromStatus: 'in_review',
      toStatus: 'done',
      body: bodyLines.join('\n'),
      createdAt: ts,
    });

    return toDetail(db, findRowByKey(db, key)!);
  });
}
