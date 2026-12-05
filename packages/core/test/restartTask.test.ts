import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createTask } from '../src/ops/createTask.js';
import { updateStatus } from '../src/ops/updateStatus.js';
import { claimNextTask } from '../src/ops/claimNextTask.js';
import { submitResult } from '../src/ops/submitResult.js';
import { addComment } from '../src/ops/addComment.js';
import { getTask } from '../src/ops/getTask.js';
import { restartTask } from '../src/ops/restartTask.js';
import { createCore } from '../src/index.js';
import { buildFailureComment } from '../src/failure.js';
import { NotFoundError, InvalidTransitionError, ValidationError } from '../src/errors.js';

const BASE = Date.parse('2026-06-01T00:00:00.000Z');
const at = (min: number) => () => new Date(BASE + min * 60000).toISOString();

/** A queued task carrying a max_attempts (skip-listed) failure note — the state Restart targets. */
function seedSkipListed(db: ReturnType<typeof makeTestDb>) {
  const task = createTask(db, { title: 'Stuck', spec: 'S', acceptanceCriteria: 'A' }, at(0));
  updateStatus(db, task.key, 'queued', 'human', at(10));
  addComment(db, task.key, {
    actor: 'agent',
    body: buildFailureComment({ reason: 'max_attempts', detail: 'reached maxAttempts (2)', source: 'dispatcher', attempt: 2, maxAttempts: 2 }),
  }, at(20));
  return task;
}

/** An in-review task carrying a reviewer failure at its attempt cap. */
function seedReviewerSkipListed(db: ReturnType<typeof makeTestDb>) {
  const task = createTask(db, { title: 'Needs review retry', spec: 'S', acceptanceCriteria: 'A' }, at(0));
  updateStatus(db, task.key, 'queued', 'human', at(10));
  const { executionId } = claimNextTask(db, {}, at(20))!;
  submitResult(db, task.key, { summary: 'implemented', executionId }, at(30));
  addComment(db, task.key, {
    actor: 'agent',
    body: buildFailureComment({ reason: 'review_failed', detail: 'timed out after 10m', source: 'reviewer', attempt: 2, maxAttempts: 2 }),
  }, at(40));
  return task;
}

describe('restartTask', () => {
  it('posts a restart/v1 marker that clears the skip-list chip and keeps the task queued', () => {
    const db = makeTestDb();
    const task = seedSkipListed(db);
    expect(getTask(db, task.key).failure).toMatchObject({ reason: 'max_attempts', skipListed: true });

    const detail = restartTask(db, task.key, null, at(30));
    expect(detail.status).toBe('queued');
    expect(detail.failure).toBeNull(); // the marker supersedes the failure note
    const marker = detail.activity.find((a) => a.type === 'comment' && a.body.startsWith('restart/v1'));
    expect(marker).toBeTruthy();
    expect(marker!.actor).toBe('human');
  });

  it('attributes the restart to the acting user', () => {
    const db = makeTestDb();
    const task = seedSkipListed(db);
    const user = { id: 7 };
    const detail = restartTask(db, task.key, user.id, at(30));
    const marker = detail.activity.find((a) => a.body.startsWith('restart/v1'))!;
    expect(marker.actorUserId).toBe(user.id);
  });

  it('restarts a skip-listed reviewer failure without moving the task out of in_review', () => {
    const db = makeTestDb();
    const task = seedReviewerSkipListed(db);
    const core = createCore(db);
    core.reserveRetry(task.key, { operation: 'reviewer:implementation', maxAttempts: 2 });
    core.resetRetryBudget(task.key, 'reviewer:feedback-eval', 2);
    const feedback = core.reserveRetry(task.key, { operation: 'reviewer:feedback-eval', maxAttempts: 2 })!;
    core.settleRetry(feedback.id, { state: 'failed' });
    expect(getTask(db, task.key).failure).toMatchObject({ source: 'reviewer', skipListed: true });

    const detail = restartTask(db, task.key, null, at(50));

    expect(detail.status).toBe('in_review');
    expect(detail.failure).toBeNull();
    expect(detail.activity.some((a) => a.body.startsWith('restart/v1'))).toBe(true);
    expect(core.getRetryBudget(task.key, 'reviewer:implementation')).toMatchObject({ generation: 2, attemptsUsed: 0 });
    expect(core.getRetryBudget(task.key, 'reviewer:feedback-eval')).toMatchObject({ generation: 1, attemptsUsed: 1 });
  });

  it('rejects an in-review task without a current skip-listed reviewer failure', () => {
    const db = makeTestDb();
    const task = seedReviewerSkipListed(db);
    addComment(db, task.key, { actor: 'agent', body: 'ai-review/v1 - clean\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```' }, at(45));

    expect(() => restartTask(db, task.key, null, at(50))).toThrow(InvalidTransitionError);
  });

  it('rejects a backlog task without a supervisor retry state', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'Backlog', spec: 'S', acceptanceCriteria: 'A' }, at(0));
    expect(() => restartTask(db, task.key, null, at(30))).toThrow(InvalidTransitionError);
  });

  it('throws NotFoundError for an unknown key', () => {
    const db = makeTestDb();
    expect(() => restartTask(db, 'AF-999', null, at(30))).toThrow(NotFoundError);
  });
});

describe('restartTask by an agent', () => {
  const byAgent = (reason: string) => ({ actor: 'agent' as const, reason });
  /** The dispatcher burns the fresh budget and skip-lists the task again. */
  const skipListAgain = (db: ReturnType<typeof makeTestDb>, key: string, min: number) =>
    addComment(db, key, {
      actor: 'agent',
      body: buildFailureComment({ reason: 'max_attempts', detail: 'reached maxAttempts (2)', source: 'dispatcher', attempt: 2, maxAttempts: 2 }),
    }, at(min));
  const restartMarkers = (db: ReturnType<typeof makeTestDb>, key: string) =>
    getTask(db, key).activity.filter((a) => a.type === 'comment' && a.body.startsWith('restart/v1'));

  it('clears the skip-list with an agent-authored marker that carries the reason, and resets the budget', () => {
    const db = makeTestDb();
    const task = seedSkipListed(db);
    const core = createCore(db);
    // the failure note says both attempts are spent, so the dispatcher gets no further reservation
    expect(core.reserveRetry(task.key, { operation: 'dispatcher:implementation', maxAttempts: 2 })).toBeNull();

    const detail = restartTask(db, task.key, null, at(30), byAgent('npm registry was down during both attempts'));

    expect(detail.status).toBe('queued');
    expect(detail.failure).toBeNull();
    const [marker] = restartMarkers(db, task.key);
    expect(marker).toMatchObject({ actor: 'agent', actorUserId: null });
    expect(marker!.body).toContain('npm registry was down during both attempts');
    expect(core.getRetryBudget(task.key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 0, exhausted: false });
    expect(core.reserveRetry(task.key, { operation: 'dispatcher:implementation', maxAttempts: 2 })).not.toBeNull();
  });

  it('needs a reason', () => {
    const db = makeTestDb();
    const task = seedSkipListed(db);
    expect(() => restartTask(db, task.key, null, at(30), byAgent('   '))).toThrow(ValidationError);
    expect(restartMarkers(db, task.key)).toHaveLength(0);
    expect(getTask(db, task.key).failure).toMatchObject({ skipListed: true });
  });

  it('is refused once the task skip-lists again, until a human restart re-arms it', () => {
    const db = makeTestDb();
    const task = seedSkipListed(db);
    restartTask(db, task.key, null, at(30), byAgent('first try'));
    skipListAgain(db, task.key, 40);

    expect(() => restartTask(db, task.key, null, at(50), byAgent('second try'))).toThrow(/only a human can restart/);
    expect(getTask(db, task.key).failure).toMatchObject({ skipListed: true });
    expect(restartMarkers(db, task.key)).toHaveLength(1);

    restartTask(db, task.key, null, at(60)); // the human restart
    skipListAgain(db, task.key, 70);
    const detail = restartTask(db, task.key, null, at(80), byAgent('after the human restart'));
    expect(detail.failure).toBeNull();
  });

  it('is refused for a task that is not skip-listed, like a human restart', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'Backlog', spec: 'S', acceptanceCriteria: 'A' }, at(0));
    expect(() => restartTask(db, task.key, null, at(30), byAgent('retry'))).toThrow(InvalidTransitionError);
  });

  it('cannot be sidestepped by posting the restart marker as a plain comment', () => {
    const db = makeTestDb();
    const task = seedSkipListed(db);
    for (const actor of ['agent', 'human'] as const) {
      expect(() => addComment(db, task.key, { actor, body: 'restart/v1 — just retry it' }, at(30))).toThrow(InvalidTransitionError);
    }
    expect(getTask(db, task.key).failure).toMatchObject({ skipListed: true });
  });
});
