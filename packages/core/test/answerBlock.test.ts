import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createTask } from '../src/ops/createTask.js';
import { updateStatus } from '../src/ops/updateStatus.js';
import { answerBlock } from '../src/ops/answerBlock.js';
import { addComment } from '../src/ops/addComment.js';
import { claimNextTask } from '../src/ops/claimNextTask.js';
import { listTasks } from '../src/ops/listTasks.js';
import { getTask } from '../src/ops/getTask.js';
import { createCore } from '../src/index.js';
import { buildFailureComment, isRestartMarker } from '../src/failure.js';
import { formatBlockNote, parseBlockNote, type DecisionRequest } from '../src/decision.js';
import { InvalidTransitionError, ValidationError } from '../src/errors.js';

const decision: DecisionRequest = {
  question: 'Refresh the token on every request or near expiry?',
  options: [
    { id: 'expiry', label: 'Only near expiry', detail: 'one refresh per hour' },
    { id: 'every', label: 'On every request' },
  ],
  recommended: 'expiry',
};

function blockedTask(note?: string) {
  const db = makeTestDb();
  const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
  db.prepare("UPDATE task SET status='in_progress', branch='feature/t' WHERE key=?").run(task.key);
  updateStatus(db, task.key, 'blocked', 'agent', undefined, null, note);
  return { db, key: task.key };
}

describe('decision/v1 block notes', () => {
  it('round-trips the reason and the decision', () => {
    const body = formatBlockNote('spec does not say how', decision);
    expect(parseBlockNote(body)).toEqual({ reason: 'spec does not say how', decision });
  });

  it('uses the question as the reason when none is given', () => {
    expect(parseBlockNote(formatBlockNote(undefined, decision)).reason).toBe(decision.question);
  });

  it('a plain note has no decision', () => {
    expect(parseBlockNote('needs a DB password')).toEqual({ reason: 'needs a DB password', decision: null });
  });

  it('a malformed marker yields no decision and stays out of the reason', () => {
    expect(parseBlockNote('stuck\ndecision/v1 {"question":"q","options":[]}')).toEqual({ reason: 'stuck', decision: null });
  });

  it('refuses a decision whose recommendation is not an option', () => {
    expect(() => formatBlockNote('x', { ...decision, recommended: 'nope' })).toThrow(ValidationError);
  });

  it('keeps a closing option through the marker and refuses a non-boolean closes', () => {
    const closing: DecisionRequest = { ...decision, options: [decision.options[0]!, { id: 'close', label: 'Close it', closes: true }] };
    expect(parseBlockNote(formatBlockNote('done elsewhere', closing)).decision).toEqual(closing);
    expect(() => formatBlockNote('x', { ...decision, options: [decision.options[0]!, { id: 'c', label: 'C', closes: 'yes' as unknown as boolean }] })).toThrow(ValidationError);
  });

  it('a stored decision without closes parses with no closes key', () => {
    const parsed = parseBlockNote(formatBlockNote('x', decision)).decision!;
    for (const o of parsed.options) expect('closes' in o).toBe(false);
  });

  it('refuses a decision with one option', () => {
    expect(() => formatBlockNote('x', { ...decision, options: [decision.options[0]!] })).toThrow(ValidationError);
  });
});

describe('Task.block', () => {
  it('list rows and detail carry the reason and decision of a blocked task', () => {
    const { db, key } = blockedTask(formatBlockNote('spec is ambiguous', decision));
    const row = listTasks(db).find((t) => t.key === key)!;
    expect(row.block?.reason).toBe('spec is ambiguous');
    expect(row.block?.decision).toEqual(decision);
    expect(getTask(db, key).block?.decision?.recommended).toBe('expiry');
  });

  it('carries closes on the derived block decision', () => {
    const closing: DecisionRequest = { ...decision, options: [decision.options[0]!, { id: 'close', label: 'Close it', closes: true }] };
    const { db, key } = blockedTask(formatBlockNote('done elsewhere', closing));
    expect(listTasks(db).find((t) => t.key === key)!.block?.decision?.options[1]).toEqual({ id: 'close', label: 'Close it', closes: true });
    expect(getTask(db, key).block?.decision?.options[1]?.closes).toBe(true);
  });

  it('is null once the task is no longer blocked', () => {
    const { db, key } = blockedTask('needs a password');
    updateStatus(db, key, 'queued', 'human');
    expect(listTasks(db).find((t) => t.key === key)!.block).toBeNull();
  });
});

describe('answerBlock', () => {
  it('records the chosen option as binding feedback and re-queues', () => {
    const { db, key } = blockedTask(formatBlockNote('spec is ambiguous', decision));
    const detail = answerBlock(db, key, { optionId: 'expiry', answer: 'and log each refresh' });
    expect(detail.status).toBe('queued');
    const fb = detail.activity.find((a) => a.type === 'feedback')!;
    expect(fb.actor).toBe('human');
    expect(fb.body).toContain(`Answer to your question: ${decision.question}`);
    expect(fb.body).toContain('Chosen: Only near expiry');
    expect(fb.body).toContain('and log each refresh');
    const moved = detail.activity.find((a) => a.type === 'status_change' && a.toStatus === 'queued')!;
    expect(moved.body).toBe('answered: Only near expiry');
  });

  it('takes a free-text answer for a plain block', () => {
    const { db, key } = blockedTask('needs a DB password');
    const detail = answerBlock(db, key, { answer: 'use the one in the vault' });
    expect(detail.status).toBe('queued');
    expect(detail.activity.find((a) => a.type === 'feedback')!.body).toContain('Answer to your question: needs a DB password');
  });

  it('refuses an unknown option, an empty answer and a task that is not blocked', () => {
    const { db, key } = blockedTask(formatBlockNote('x', decision));
    expect(() => answerBlock(db, key, { optionId: 'nope' })).toThrow(ValidationError);
    expect(() => answerBlock(db, key, { answer: '   ' })).toThrow(ValidationError);
    answerBlock(db, key, { optionId: 'every' });
    expect(() => answerBlock(db, key, { optionId: 'every' })).toThrow(InvalidTransitionError);
  });

  const closing: DecisionRequest = {
    question: 'Close this task as delivered by #541?',
    options: [
      { id: 'close', label: 'Close as delivered by #541', closes: true },
      { id: 'redo', label: 'Redo it', closes: false },
      { id: 'other', label: 'Something smaller' },
    ],
    recommended: 'close',
  };

  it('cancels the task when the chosen option closes it, recording the answer first', () => {
    const { db, key } = blockedTask(formatBlockNote('already delivered', closing));
    const detail = answerBlock(db, key, { optionId: 'close', answer: 'merged last week', actorUserId: 1 });
    expect(detail.status).toBe('cancelled');
    const fb = detail.activity.find((a) => a.type === 'feedback')!;
    expect(fb.actor).toBe('human');
    expect(fb.actorUserId).toBe(1);
    expect(fb.body).toContain(`Answer to your question: ${closing.question}`);
    expect(fb.body).toContain('Chosen: Close as delivered by #541');
    expect(fb.body).toContain('merged last week');
    expect(fb.body).not.toContain('continue the task');
    expect(fb.body.split('\n').at(-1)).toBe('The task was closed with this answer; no further work follows.');
    const moved = detail.activity.find((a) => a.type === 'status_change' && a.toStatus === 'cancelled')!;
    expect(moved.actor).toBe('human');
    expect(moved.fromStatus).toBe('blocked');
    expect(moved.body).toBe('answered: Close as delivered by #541');
    expect(moved.actorUserId).toBe(1);
    expect(moved.id).toBeGreaterThan(fb.id);
    expect(detail.activity.some((a) => a.type === 'status_change' && a.toStatus === 'queued' && a.fromStatus === 'blocked')).toBe(false);
  });

  it('leaves no feedback when the closing move is refused', () => {
    const { db, key } = blockedTask(formatBlockNote('already delivered', closing));
    db.prepare("UPDATE task SET archived_at='2026-01-01T00:00:00.000Z' WHERE key=?").run(key);
    expect(() => answerBlock(db, key, { optionId: 'close' })).toThrow(InvalidTransitionError);
    const t = getTask(db, key);
    expect(t.status).toBe('blocked');
    expect(t.activity.some((a) => a.type === 'feedback')).toBe(false);
  });

  it('still queues for closes: false, an option without closes, and free text on a question with a closing option', () => {
    for (const input of [{ optionId: 'redo' }, { optionId: 'other' }, { answer: 'do the small part only' }]) {
      const { db, key } = blockedTask(formatBlockNote('already delivered', closing));
      const detail = answerBlock(db, key, input);
      expect(detail.status).toBe('queued');
      expect(detail.activity.find((a) => a.type === 'feedback')!.body.split('\n').at(-1)).toBe('Treat this answer as binding and continue the task.');
      const label = input.optionId ? closing.options.find((o) => o.id === input.optionId)!.label : null;
      expect(detail.activity.find((a) => a.type === 'status_change' && a.toStatus === 'queued')!.body).toBe(label ? `answered: ${label}` : 'answered');
    }
  });

  it('clears a spent dispatcher failure so failure is null and attempt 1 can be claimed', () => {
    const { db, key } = blockedTask('need guidance');
    const core = createCore(db);
    for (let i = 1; i <= 2; i++) {
      const r = core.reserveRetry(key, { operation: 'dispatcher:implementation', maxAttempts: 2 })!;
      core.settleRetry(r.id, { state: 'failed', reason: 'crash' });
    }
    addComment(db, key, {
      actor: 'agent',
      body: buildFailureComment({ reason: 'max_attempts', detail: 'reached maxAttempts (2)', source: 'dispatcher', attempt: 2, maxAttempts: 2 }),
    });
    expect(core.reserveRetry(key, { operation: 'dispatcher:implementation', maxAttempts: 2 })).toBeNull();

    const detail = answerBlock(db, key, { answer: 'proceed with option A', actorUserId: 9, actorDelegate: 'helper' });

    expect(detail.status).toBe('queued');
    expect(detail.failure).toBeNull();
    const markers = detail.activity.filter((a) => a.type === 'comment' && isRestartMarker(a.body));
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      actor: 'human',
      actorUserId: 9,
      actorDelegate: 'helper',
      body: 'restart/v1 — re-queued by a person — fresh attempt budget',
    });
    expect(core.reserveRetry(key, { operation: 'dispatcher:implementation', maxAttempts: 2 })).toMatchObject({ attempt: 1, generation: 2 });
    expect(claimNextTask(db, { taskKey: key, claimedBy: 'worker-1' })?.status).toBe('in_progress');
  });

  it('appends no restart comment when answering a block without a current failure', () => {
    const { db, key } = blockedTask('plain question');
    const detail = answerBlock(db, key, { answer: 'yes' });
    expect(detail.activity.filter((a) => a.type === 'comment' && isRestartMarker(a.body))).toHaveLength(0);
  });
});
