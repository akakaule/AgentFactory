import { describe, it, expect } from 'vitest';
import { makeTestDb, publishReview } from './helpers.js';
import type { DB } from '../src/db.js';
import { createCore, intakeRevision, buildIntakeComment, formatReviewRevision, type IntakeAssessmentV1, type Stage } from '../src/index.js';
import { addComment } from '../src/ops/addComment.js';
import { reserveExecution } from '../src/ops/execution.js';
import { settleRetry } from '../src/ops/retry.js';
import { appendActivity } from '../src/repo/activity.js';

const HEAD = 'a'.repeat(40), BASE = 'c'.repeat(40);
const GITHUB = () => 'https://github.com/acme/shop.git';
let tick = 0;
const now = () => new Date(Date.UTC(2030, 0, 1, 0, 0, tick++)).toISOString();
const STAGES: Stage[] = ['description', 'plan', 'implementation'];
/** Where an approval takes each stage. */
const APPROVED = { description: 'queued implementation', plan: 'queued implementation', implementation: 'delivering implementation' };

const dist = <T extends string>(value: T, all: T[]) => ({ value, probabilities: Object.fromEntries(all.map((v) => [v, v === value ? 0.7 : 0.3 / (all.length - 1)])) as Record<T, number>, confidence: null });

/** A task submitted by a worker run and waiting for its review, with every other condition of an automatic approval met. */
function inReview(stage: Stage): { db: DB; key: string; worker: string; clean: string } {
  const db = makeTestDb();
  const core = createCore(db, { autoFence: false });
  core.createWorkspace({ name: 'shop', repoPath: '/repos/shop' });
  core.setIntakeSettings({ mode: 'advisory', workspaces: ['shop'], autoApproveWorkspaces: ['shop'], queueGate: 'off' });
  const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: '1. AC1 — done', stage, workspace: 'shop' });
  db.prepare("UPDATE task SET status='queued' WHERE id=?").run(t.id);
  if (stage === 'implementation') {
    const a: IntakeAssessmentV1 = {
      schema: 'intake/v1', status: 'assessed', taskKey: t.key, sourceRevision: intakeRevision(core.getTask(t.key)), attemptId: null, stage,
      questionSet: 'intake-questions/v1', provider: { name: 'jev', model: 'jev-1' }, usage: { inputTokens: null, outputTokens: null }, assessedAt: now(), latencyMs: 1,
      decisions: { readiness: { probability: 0.92, parts: { outcomeClear: 0.92, scopeBounded: 0.95, verifiable: 0.95 } },
        complexity: dist('small', ['trivial', 'small', 'medium', 'large', 'architectural']), risk: dist('low', ['low', 'medium', 'high', 'critical']) },
    };
    appendActivity(db, { taskId: t.id, type: 'comment', actor: 'agent', createdAt: now(), body: buildIntakeComment(a) });
  }
  const worker = core.claimNextTask({ workspace: 'shop', claimedBy: 'worker-1' })!.executionId!;
  db.prepare("UPDATE task SET branch='feature/x' WHERE id=?").run(t.id);
  const sub = core.submitResult(t.key, { summary: 'done', executionId: worker,
    ...(stage === 'description' ? { spec: 'S', acceptanceCriteria: '1. AC1 — done' } : stage === 'plan' ? { plan: 'P' } : { revision: { headSha: HEAD, baseSha: BASE, source: 'origin' as const } }) }).submission!;
  const clean = `ai-review/v1 - clean (codex)\n\`\`\`json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n\`\`\`\n${formatReviewRevision({ submissionId: sub.id, headSha: sub.headSha, baseSha: sub.baseSha })}`;
  return { db, key: t.key, worker, clean };
}

const where = (db: DB, key: string) => { const t = createCore(db).getTask(key); return `${t.status} ${t.stage}`; };
const run = (db: DB, key: string, operation: string) => reserveExecution(db, key, { operation, maxAttempts: 2, startImmediately: true })!.id;

describe.each(STAGES)('automatic approval needs the reviewer\'s own run (%s)', (stage) => {
  it('the reviewer\'s run approves', () => {
    const { db, key, clean } = inReview(stage);
    publishReview(db, key, clean, undefined, GITHUB);
    expect(where(db, key)).toBe(APPROVED[stage]);
  });

  it('a review without a run is kept as advice and approves nothing', () => {
    for (const actor of ['human', 'agent'] as const) {
      const { db, key, clean } = inReview(stage);
      addComment(db, key, { actor, body: clean }, undefined, GITHUB);
      expect(where(db, key)).toBe(`in_review ${stage}`);
      expect(createCore(db).getTask(key).aiReview?.verdict).toBe('clean');
    }
  });

  it('a run that is not a review run cannot publish a review', () => {
    const { db, key, worker, clean } = inReview(stage);
    expect(() => addComment(db, key, { actor: 'agent', body: clean, executionId: worker }, undefined, GITHUB)).toThrow(/published by the reviewer/);
    expect(() => addComment(db, key, { actor: 'agent', body: clean, executionId: run(db, key, `visualization:${stage}`) }, undefined, GITHUB)).toThrow(/published by the reviewer/);
    expect(where(db, key)).toBe(`in_review ${stage}`);
    expect(createCore(db).getTask(key).aiReview).toBeNull();
  });

  it('a worker\'s run may still leave a plain note', () => {
    const { db, key, worker } = inReview(stage);
    expect(addComment(db, key, { actor: 'agent', body: 'a note', executionId: worker }).body).toBe('a note');
  });

  it('a review run of another stage, or one that has ended, approves nothing', () => {
    const other = inReview(stage);
    const id = run(other.db, other.key, `reviewer:${stage === 'plan' ? 'description' : 'plan'}`);
    expect(() => addComment(other.db, other.key, { actor: 'agent', body: other.clean, executionId: id }, undefined, GITHUB)).toThrow(/published by the reviewer/);
    expect(where(other.db, other.key)).toBe(`in_review ${stage}`);

    const ended = inReview(stage);
    const old = run(ended.db, ended.key, `reviewer:${stage}`);
    settleRetry(ended.db, old, { state: 'succeeded' });
    addComment(ended.db, ended.key, { actor: 'agent', body: ended.clean, executionId: old }, undefined, GITHUB);
    expect(where(ended.db, ended.key)).toBe(`in_review ${stage}`);
  });

  it('a replaced review run is refused', () => {
    const { db, key, clean } = inReview(stage);
    const first = run(db, key, `reviewer:${stage}`);
    settleRetry(db, first, { state: 'cancelled' });
    run(db, key, `reviewer:${stage}`);
    expect(() => addComment(db, key, { actor: 'agent', body: clean, executionId: first }, undefined, GITHUB)).toThrow(/not the current execution/);
    expect(where(db, key)).toBe(`in_review ${stage}`);
  });

  it('approves nothing when the caller is known not to be allowed to', () => {
    const { db, key, clean } = inReview(stage);
    addComment(db, key, { actor: 'agent', body: clean, executionId: run(db, key, `reviewer:${stage}`), mayApprove: false }, undefined, GITHUB);
    expect(where(db, key)).toBe(`in_review ${stage}`);
    expect(createCore(db).getTask(key).aiReview?.verdict).toBe('clean');
  });
});
