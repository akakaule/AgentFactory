import { describe, it, expect } from 'vitest';
import { makeTestDb, publishReview } from './helpers.js';
import type { DB } from '../src/db.js';
import { createTask } from '../src/ops/createTask.js';
import { addComment } from '../src/ops/addComment.js';
import { reserveExecution } from '../src/ops/execution.js';
import { findRowByKey } from '../src/repo/tasks.js';
import { recentActivity } from '../src/repo/activity.js';
import { isValidTransition } from '../src/transitions.js';
import type { Stage } from '../src/types.js';

const FIXED_TS = '2030-10-01T10:00:00.000Z';
const fixedNow = () => FIXED_TS;

const review = (findings: unknown[]) =>
  `ai-review/v1 — ${findings.length} findings (claude)\nLooks fine.\n\`\`\`json\n${JSON.stringify({ reviewer: 'claude', verdict: findings.length ? 'findings' : 'clean', findings })}\n\`\`\``;
const CLEAN = review([]);
const FINDINGS = review([{ severity: 'error', file: 'x.ts', line: 1, title: 'bug', detail: 'broken' }]);

function seedInReview(db: DB, stage: Stage, claimedBy = 'worker-1') {
  const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A', stage });
  db.prepare("UPDATE task SET status='in_review', claimed_by=?, claimed_at=? WHERE key=?").run(claimedBy, FIXED_TS, task.key);
  return task;
}

describe('addComment — auto-approve clean doc-stage reviews', () => {
  it('a clean review on an in-review description stage advances to implementation and re-queues, clearing the claimant', () => {
    const db = makeTestDb();
    const task = seedInReview(db, 'description');

    const activity = publishReview(db, task.key, CLEAN, fixedNow);

    // the returned activity is still the comment itself, not the advance
    expect(activity.type).toBe('comment');
    expect(activity.body).toBe(CLEAN);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('queued');
    expect(row.stage).toBe('implementation');
    expect(row.claimed_by).toBeNull();
    expect(row.claimed_at).toBeNull();

    const advance = recentActivity(db, task.id, 10).find((a) => a.type === 'status_change' && a.toStatus === 'queued');
    expect(advance).toBeDefined();
    expect(advance!.actor).toBe('agent');
    expect(advance!.fromStatus).toBe('in_review');
    expect(advance!.body).toContain('auto-approved: clean AI review');
    expect(advance!.body).toContain('description → implementation');
    // the logged edge must be one the transition table accepts — derived consumers replay it
    expect(isValidTransition(advance!.fromStatus!, advance!.toStatus!, advance!.actor)).toBe(true);
  });

  it('a clean review on a legacy in-review plan stage advances to implementation', () => {
    const db = makeTestDb();
    const task = seedInReview(db, 'plan');

    publishReview(db, task.key, CLEAN, fixedNow);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('queued');
    expect(row.stage).toBe('implementation');
  });

  it('a review with an error finding does NOT advance — it escalates to the human', () => {
    const db = makeTestDb();
    const task = seedInReview(db, 'description');

    publishReview(db, task.key, FINDINGS, fixedNow);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('in_review');
    expect(row.stage).toBe('description');
    expect(row.claimed_by).toBe('worker-1');
  });

  it('a review with only warnings and notes advances, and says so without a human override', () => {
    const db = makeTestDb();
    const task = seedInReview(db, 'description');

    publishReview(db, task.key, review([
      { severity: 'warning', title: 'criterion is vague', detail: 'AC2 names no limit' },
      { severity: 'info', title: 'naming', detail: 'consider a shorter name' },
    ]), fixedNow);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('queued');
    expect(row.stage).toBe('implementation');
    const activity = recentActivity(db, task.id, 10);
    const advance = activity.find((a) => a.type === 'status_change' && a.toStatus === 'queued');
    expect(advance!.actor).toBe('agent');
    expect(advance!.body).toContain('auto-approved: AI review found no must-fix issues (2 minor findings)');
    expect(advance!.body).toContain('description → implementation');
    // nobody overrode anything: the policy let it through
    expect(activity.some((a) => a.body.startsWith('override:'))).toBe(false);
  });

  it('one error among warnings still stops the review', () => {
    const db = makeTestDb();
    const task = seedInReview(db, 'description');

    publishReview(db, task.key, review([
      { severity: 'warning', title: 'criterion is vague', detail: 'd' },
      { severity: 'error', title: 'contradicts the request', detail: 'd' },
    ]), fixedNow);

    expect(findRowByKey(db, task.key)!.status).toBe('in_review');
  });

  it('a finding whose severity cannot be read stops the review', () => {
    const db = makeTestDb();
    const task = seedInReview(db, 'description');

    publishReview(db, task.key, review([{ severity: 'blocker', title: 'unknown level', detail: 'd' }]), fixedNow);

    expect(findRowByKey(db, task.key)!.status).toBe('in_review');
  });

  it('warnings on the implementation stage do NOT advance', () => {
    const db = makeTestDb();
    const task = seedInReview(db, 'implementation');

    publishReview(db, task.key, review([{ severity: 'warning', title: 'nit', detail: 'd' }]), fixedNow);

    expect(findRowByKey(db, task.key)!.status).toBe('in_review');
  });

  it('a malformed marker comment does NOT advance', () => {
    const db = makeTestDb();
    const task = seedInReview(db, 'description');

    publishReview(db, task.key, 'ai-review/v1 — oops, no json here', fixedNow);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('in_review');
    expect(row.stage).toBe('description');
  });

  it('a clean review on the implementation stage does NOT advance — that gate is human-only', () => {
    const db = makeTestDb();
    const task = seedInReview(db, 'implementation');

    publishReview(db, task.key, CLEAN, fixedNow);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('in_review');
    expect(row.stage).toBe('implementation');
  });

  it('a clean review on a task that is not in_review does NOT advance', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A', stage: 'description' });
    db.prepare("UPDATE task SET status='in_review' WHERE key=?").run(task.key);
    const run = reserveExecution(db, task.key, { operation: 'reviewer:description', maxAttempts: 2, startImmediately: true })!;
    db.prepare("UPDATE task SET status='queued' WHERE key=?").run(task.key);

    addComment(db, task.key, { actor: 'agent', body: CLEAN, executionId: run.id }, fixedNow);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('queued');
    expect(row.stage).toBe('description');
  });

  it('a plain comment on an in-review doc stage writes exactly one activity row and changes nothing else', () => {
    const db = makeTestDb();
    const task = seedInReview(db, 'description');
    const before = recentActivity(db, task.id, 100).length;

    addComment(db, task.key, { actor: 'human', body: 'just a note' }, fixedNow);

    expect(recentActivity(db, task.id, 100).length).toBe(before + 1);
    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('in_review');
    expect(row.stage).toBe('description');
  });
});
