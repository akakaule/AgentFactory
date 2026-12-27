import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createTask } from '../src/ops/createTask.js';
import { updateStatus } from '../src/ops/updateStatus.js';
import { claimNextTask } from '../src/ops/claimNextTask.js';
import { reserveExecution } from '../src/ops/execution.js';
import { submitResult } from '../src/ops/submitResult.js';
import { reviewApprove } from '../src/ops/reviewApprove.js';
import { reviewRequestChanges } from '../src/ops/reviewRequestChanges.js';
import { addComment } from '../src/ops/addComment.js';
import { getTask } from '../src/ops/getTask.js';
import { listTasks } from '../src/ops/listTasks.js';
import { analyticsRows } from '../src/ops/analyticsRows.js';
import { formatReviewRevision } from '../src/aiReview.js';
import { expectedRevisionOf } from '../src/ops/approval.js';

const BASE = Date.parse('2026-06-01T00:00:00.000Z');
const HEAD = 'a'.repeat(40);
const at = (min: number) => () => new Date(BASE + min * 60000).toISOString();

/** An `ai-review/v1` comment body with N findings (fenced JSON), reviewer optional. */
const reviewBody = (n: number, reviewer = 'codex'): string =>
  `ai-review/v1 — ${n} findings (${reviewer})\n\n\`\`\`json\n${JSON.stringify({
    reviewer,
    verdict: n > 0 ? 'findings' : 'clean',
    findings: Array.from({ length: n }, (_, i) => ({ severity: 'warning', title: `Finding ${i + 1}`, file: 'src/x.ts', line: i + 1 })),
  })}\n\`\`\``;

/** Bind a review body to the task's current submission, as the reviewer does (an unbound review
 *  of a tracked submission reads pending). */
const bound = (db: ReturnType<typeof makeTestDb>, key: string, body: string): string =>
  `${body}\n\n${formatReviewRevision({ submissionId: getTask(db, key).submission!.id, headSha: null })}`;

/** queue → claim → submit, leaving the task in_review. */
function driveToReview(db: ReturnType<typeof makeTestDb>, title = 'T') {
  const task = createTask(db, { title, spec: 'S', acceptanceCriteria: 'A' }, at(0));
  updateStatus(db, task.key, 'queued', 'human', at(10));
  const claim = claimNextTask(db, { claimedBy: 'worker-1' }, at(30));
  submitResult(db, task.key, { summary: 'done', executionId: claim!.executionId, revision: { headSha: HEAD, source: 'origin' } }, at(90));
  const review = reserveExecution(db, task.key, { operation: 'reviewer:implementation', maxAttempts: 2, owner: 'reviewer-1', startImmediately: true }, at(91));
  return { ...task, executionId: review!.id };
}

describe('derived aiReview field', () => {
  it('is null when no ai-review comment exists', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    expect(getTask(db, task.key).aiReview).toBeNull();
    expect(listTasks(db).find((t) => t.key === task.key)!.aiReview).toBeNull();
  });

  it('reflects the latest ai-review verdict + parsed findings on detail and summary', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(2)), executionId: task.executionId }, at(95));

    const detail = getTask(db, task.key).aiReview!;
    expect(detail.verdict).toBe('findings');
    expect(detail.findings).toBe(2);
    expect(detail.reviewer).toBe('codex');
    expect(detail.items).toHaveLength(2);
    expect(detail.items[0]).toMatchObject({ title: 'Finding 1', file: 'src/x.ts', line: 1, severity: 'warning' });

    expect(listTasks(db, { status: 'in_review' })[0]!.aiReview).toMatchObject({ verdict: 'findings', findings: 2 });
  });

  it('carries the review brief on detail and summary, built against the task criteria', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    expect(getTask(db, task.key).reviewBrief).toBeNull();
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(2)), executionId: task.executionId }, at(95));

    const brief = getTask(db, task.key).reviewBrief!;
    expect(brief).toMatchObject({ headline: 'minor', reviewers: ['codex'], counts: { should: 2 } });
    expect(brief.criteria.map((r) => [r.id, r.text, r.status])).toEqual([['AC1', 'A', 'clear']]);
    expect(listTasks(db, { status: 'in_review' })[0]!.reviewBrief).toEqual(brief);
  });

  it('reads clean at zero findings', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(0)), executionId: task.executionId }, at(95));
    expect(getTask(db, task.key).aiReview).toMatchObject({ verdict: 'clean', findings: 0 });
  });

  it('uses the latest of several ai-review comments', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(3)), executionId: task.executionId }, at(95));
    const firstId = getTask(db, task.key).aiReview!.reviewId;
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(0)), executionId: task.executionId }, at(100));
    const second = getTask(db, task.key).aiReview!;
    expect(second).toMatchObject({ verdict: 'clean', findings: 0 });
    expect(second.reviewId).toBeGreaterThan(firstId!);
  });

  it('keeps reviewId on aiReview even after 50 newer comments push the review out of recent activity', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    const body = bound(db, task.key, reviewBody(2));
    addComment(db, task.key, { actor: 'agent', body, executionId: task.executionId }, at(95));
    const initial = getTask(db, task.key);
    const reviewActivity = initial.activity.find((a) => a.type === 'comment' && a.body === body)!;
    expect(initial.aiReview?.reviewId).toBe(reviewActivity.id);
    expect(listTasks(db, { status: 'in_review' })[0]!.aiReview?.reviewId).toBe(reviewActivity.id);

    for (let i = 0; i < 50; i++) {
      addComment(db, task.key, { actor: 'human', body: `Note ${i + 1}` }, at(100 + i));
    }
    const displaced = getTask(db, task.key);
    expect(displaced.activity.some((a) => a.id === reviewActivity.id)).toBe(false);
    expect(displaced.aiReview?.reviewId).toBe(reviewActivity.id);

    // A second identical review gets a new reviewId
    addComment(db, task.key, { actor: 'agent', body, executionId: task.executionId }, at(200));
    expect(getTask(db, task.key).aiReview?.reviewId).toBeGreaterThan(reviewActivity.id);
  });

  it('reads pending when a resubmission is newer than the latest review', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(2)), executionId: task.executionId }, at(95));
    // request changes → re-claim → resubmit: a new result now postdates the review
    reviewRequestChanges(db, task.key, { feedback: 'fix it' }, at(100));
    const claim = claimNextTask(db, { claimedBy: 'worker-1' }, at(110));
    submitResult(db, task.key, { summary: 'fixed', executionId: claim!.executionId, revision: { headSha: HEAD, source: 'origin' } }, at(120));

    expect(getTask(db, task.key).aiReview).toMatchObject({ verdict: 'pending', findings: 2 });
  });

  it('ignores ordinary comments and the obsolete prefix', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'human', body: 'this looks fine, ai-review/v1 pending later' }, at(95));
    addComment(db, task.key, { actor: 'agent', body: 'ai-review: 2 findings\n{"findings":[1,2]}', executionId: task.executionId }, at(96));
    expect(getTask(db, task.key).aiReview).toBeNull();
  });

  it('degrades a marked-but-malformed review to a plain comment (no chip)', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: 'ai-review/v1 broken\n{ not json', executionId: task.executionId }, at(95));
    expect(getTask(db, task.key).aiReview).toBeNull();
  });
});

describe('review brief on list reads', () => {
  it('is built only for tasks in review; the detail always has it', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(2)), executionId: task.executionId }, at(95));
    expect(listTasks(db)[0]!.reviewBrief).not.toBeNull();
    reviewApprove(db, task.key, at(150), undefined, undefined, undefined, expectedRevisionOf(getTask(db, task.key))); // minor issues: no reason needed
    expect(listTasks(db)[0]!.reviewBrief).toBeNull();
    expect(getTask(db, task.key).reviewBrief?.headline).toBe('minor');
  });
});

describe('reviewApprove override logging', () => {
  it('appends an override comment when approving over open findings', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(2)), executionId: task.executionId }, at(95));
    reviewApprove(db, task.key, at(150), undefined, undefined, undefined, expectedRevisionOf(getTask(db, task.key)));

    const override = getTask(db, task.key).activity.find((a) => a.type === 'comment' && a.body.startsWith('override:'));
    expect(override).toBeDefined();
    expect(override!.actor).toBe('human');
    expect(override!.body).toBe('override: approved over 2 minor issues'); // warnings only: no reason needed
  });

  it('does not log an override for a clean approval', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(0)), executionId: task.executionId }, at(95));
    reviewApprove(db, task.key, at(150), undefined, undefined, undefined, expectedRevisionOf(getTask(db, task.key)));
    expect(getTask(db, task.key).activity.some((a) => a.body.startsWith('override:'))).toBe(false);
  });

  it('does not log an override while pending (no current review)', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(2)), executionId: task.executionId }, at(95));
    reviewRequestChanges(db, task.key, { feedback: 'fix it' }, at(100));
    const claim = claimNextTask(db, { claimedBy: 'worker-1' }, at(110));
    submitResult(db, task.key, { summary: 'fixed', executionId: claim!.executionId, revision: { headSha: HEAD, source: 'origin' } }, at(120)); // pending: result newer than review
    reviewApprove(db, task.key, at(150), undefined, undefined, undefined, expectedRevisionOf(getTask(db, task.key)));
    expect(getTask(db, task.key).activity.some((a) => a.body.startsWith('override:'))).toBe(false);
  });
});

describe('analyticsRows aiReviewFindings', () => {
  const findFindings = (db: ReturnType<typeof makeTestDb>, key: string) =>
    analyticsRows(db, at(999)).tasks.find((t) => t.key === key)!.aiReviewFindings;

  it('is null for a done task with no AI review (excluded from override rate)', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    reviewApprove(db, task.key, at(150), undefined, undefined, undefined, expectedRevisionOf(getTask(db, task.key)));
    expect(findFindings(db, task.key)).toBeNull();
  });

  it('is 0 for a clean approval', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(0)), executionId: task.executionId }, at(95));
    reviewApprove(db, task.key, at(150), undefined, undefined, undefined, expectedRevisionOf(getTask(db, task.key)));
    expect(findFindings(db, task.key)).toBe(0);
  });

  it('is > 0 when approved past open findings (an override)', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(2)), executionId: task.executionId }, at(95));
    reviewApprove(db, task.key, at(150), undefined, undefined, undefined, expectedRevisionOf(getTask(db, task.key)));
    expect(findFindings(db, task.key)).toBe(2);
  });

  it('is null when a resubmission superseded the review (pending at approval, excluded)', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(2)), executionId: task.executionId }, at(95));
    reviewRequestChanges(db, task.key, { feedback: 'fix it' }, at(100));
    const claim = claimNextTask(db, { claimedBy: 'worker-1' }, at(110));
    submitResult(db, task.key, { summary: 'fixed', executionId: claim!.executionId, revision: { headSha: HEAD, source: 'origin' } }, at(120));
    reviewApprove(db, task.key, at(150), undefined, undefined, undefined, expectedRevisionOf(getTask(db, task.key)));
    expect(findFindings(db, task.key)).toBeNull();
  });

  it('snapshots the verdict at the final approval after a request-changes round', () => {
    const db = makeTestDb();
    const task = driveToReview(db);
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(2)), executionId: task.executionId }, at(95));
    reviewRequestChanges(db, task.key, { feedback: 'address the AI findings' }, at(100));
    const claim = claimNextTask(db, { claimedBy: 'worker-1' }, at(110));
    submitResult(db, task.key, { summary: 'fixed', executionId: claim!.executionId, revision: { headSha: HEAD, source: 'origin' } }, at(120));
    const review = reserveExecution(db, task.key, { operation: 'reviewer:implementation', maxAttempts: 2, owner: 'reviewer-2', startImmediately: true }, at(124));
    addComment(db, task.key, { actor: 'agent', body: bound(db, task.key, reviewBody(0)), executionId: review!.id }, at(125));
    reviewApprove(db, task.key, at(150), undefined, undefined, undefined, expectedRevisionOf(getTask(db, task.key)));
    expect(findFindings(db, task.key)).toBe(0);
  });
});
