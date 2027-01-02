import { describe, it, expect } from 'vitest';
import { createCore, intakeRevision, InvalidTransitionError, needsYou, type IntakeAssessmentV1 } from '../src/index.js';
import { makeTestDb } from './helpers.js';
import { createExecution } from '../src/repo/execution.js';
import { expectedRevisionOf } from '../src/ops/approval.js';
import { queueWithIntakeAcknowledgment } from '../src/ops/intake.js';
import { updateStatus } from '../src/ops/updateStatus.js';
import { answerBlock } from '../src/ops/answerBlock.js';

const TS = '2030-08-01T10:00:00.000Z';
const fixedNow = () => TS;
const PR_URL = 'https://github.com/acme/widgets/pull/42';

function setup() {
  const db = makeTestDb();
  const core = createCore(db, { resolveOrigin: () => 'https://github.com/acme/widgets.git' });
  const createQueued = (title = 'Queued task') => {
    const t = core.createTask({ title, spec: 'spec text', acceptanceCriteria: '1. works' });
    core.updateStatus(t.key, 'queued', 'human');
    return t.key;
  };
  return { db, core, createQueued };
}

describe('queued -> backlog (move back to Backlog)', () => {
  it('moves a queued task back to backlog and records one status_change with the optional note', () => {
    const { core, createQueued } = setup();
    const key = createQueued();

    const moved = core.updateStatus(key, 'backlog', 'human', null, '  not now  ');

    expect(moved.status).toBe('backlog');
    const last = moved.activity.at(-1)!;
    expect(last).toMatchObject({
      type: 'status_change',
      actor: 'human',
      fromStatus: 'queued',
      toStatus: 'backlog',
      body: 'not now',
    });
  });

  it('round-trips queued -> backlog -> queued keeping stage, answers, comments, branch, links, attempts, priority and history', () => {
    const { db, core } = setup();
    const t = core.createTask({
      title: 'Keep everything',
      spec: 'original spec',
      acceptanceCriteria: '1. keep state',
      stage: 'implementation',
      links: [{ kind: 'url', label: 'design doc', url: 'https://example.com/doc' }],
    });
    core.updateStatus(t.key, 'queued', 'human');
    const claim = core.claimNextTask({ claimedBy: 'worker-1' })!;
    core.addComment(t.key, { actor: 'human', body: 'remember edge case' });
    core.updateStatus(t.key, 'blocked', 'agent', null, 'which option?', claim.executionId);
    answerBlock(db, t.key, { answer: 'use option A' }, fixedNow);
    const attempt = core.reserveRetry(t.key, { operation: 'dispatcher:implementation', maxAttempts: 3 })!;
    core.settleRetry(attempt.id, { state: 'failed', reason: 'timeout' });

    const before = core.getTask(t.key);
    const budgetBefore = core.getRetryBudget(t.key, 'dispatcher:implementation')!;
    expect(before.status).toBe('queued');
    expect(before.branch).toBeTruthy();
    expect(budgetBefore.attemptsUsed).toBe(1);

    const parked = core.updateStatus(t.key, 'backlog', 'human', null, 'wait for next sprint');
    expect(parked.status).toBe('backlog');
    expect(parked.stage).toBe(before.stage);
    expect(parked.branch).toBe(before.branch);
    expect(parked.seq).toBe(before.seq);
    expect(parked.links).toEqual(before.links);
    expect(parked.activity).toHaveLength(before.activity.length + 1);
    expect(parked.activity.at(-1)).toMatchObject({
      type: 'status_change', fromStatus: 'queued', toStatus: 'backlog', body: 'wait for next sprint',
    });
    expect(parked.activity.some((a) => a.type === 'feedback' && a.body.includes('use option A'))).toBe(true);
    expect(parked.activity.some((a) => a.type === 'comment' && a.body === 'remember edge case')).toBe(true);
    expect(core.getRetryBudget(t.key, 'dispatcher:implementation')).toEqual(budgetBefore);

    const requeued = queueWithIntakeAcknowledgment(db, t.key, {}, fixedNow);
    expect(requeued.status).toBe('queued');
    expect(requeued.stage).toBe(before.stage);
    expect(requeued.branch).toBe(before.branch);
    expect(requeued.seq).toBe(before.seq);
    expect(requeued.links).toEqual(before.links);
    expect(requeued.activity).toHaveLength(before.activity.length + 2);
    expect(requeued.activity.some((a) => a.type === 'feedback' && a.body.includes('use option A'))).toBe(true);
    expect(requeued.activity.some((a) => a.type === 'comment' && a.body === 'remember edge case')).toBe(true);
    expect(core.getRetryBudget(t.key, 'dispatcher:implementation')).toEqual(budgetBefore);
  });

  it('refuses when a dispatcher has reserved the task to start a worker', () => {
    const { core, createQueued } = setup();
    const key = createQueued();
    core.reserveExecution(key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'dispatcher-1' });

    expect(() => core.updateStatus(key, 'backlog', 'human')).toThrow(InvalidTransitionError);
    expect(() => core.updateStatus(key, 'backlog', 'human')).toThrow(/reserved/i);
    expect(core.getTask(key).status).toBe('queued');
  });

  it('refuses when a live execution is running on the task', () => {
    const { db, core, createQueued } = setup();
    const key = createQueued();
    const id = (db.prepare('SELECT id FROM task WHERE key = ?').get(key) as { id: number }).id;
    createExecution(db, {
      taskId: id, taskKey: key, stage: 'implementation', operation: 'worker:implementation',
      generation: 1, attempt: 1, maxAttempts: 1, owner: 'worker-1', now: TS, state: 'running',
    });

    expect(() => core.updateStatus(key, 'backlog', 'human')).toThrow(InvalidTransitionError);
    expect(() => core.updateStatus(key, 'backlog', 'human')).toThrow(/running|execution/i);
    expect(core.getTask(key).status).toBe('queued');
  });

  it('checks inside the same transaction so a concurrent claim wins cleanly', () => {
    const { db, core, createQueued } = setup();
    const key = createQueued();

    // Simulate a claim committing right before updateStatus acquires BEGIN IMMEDIATE.
    const exec = db.exec.bind(db);
    Object.defineProperty(db, 'exec', {
      value: (sql: string) => {
        if (sql === 'BEGIN IMMEDIATE') db.prepare("UPDATE task SET status = 'in_progress', claimed_by = 'worker-1' WHERE key = ?").run(key);
        return exec(sql);
      },
    });

    expect(() => updateStatus(db, key, 'backlog', 'human', fixedNow)).toThrow(InvalidTransitionError);
    expect(core.getTask(key).status).toBe('in_progress');
  });

  it('prevents a subsequent claim once queued -> backlog commits first', () => {
    const { core, createQueued } = setup();
    const key = createQueued();
    core.updateStatus(key, 'backlog', 'human');
    expect(core.claimNextTask({ claimedBy: 'worker-1' })).toBeNull();
  });

  it('applies the same check to every kind of task that can be queued', () => {
    const { db, core } = setup();
    const pr = core.createTask({
      title: 'Review PR', spec: 's', acceptanceCriteria: 'a', kind: 'pr-review',
      links: [{ kind: 'branch', label: 'feature/x', url: PR_URL }],
    });
    db.prepare("UPDATE task SET status = 'queued' WHERE key = ?").run(pr.key);
    const prId = (db.prepare('SELECT id FROM task WHERE key = ?').get(pr.key) as { id: number }).id;
    const execRow = createExecution(db, {
      taskId: prId, taskKey: pr.key, stage: 'implementation', operation: 'reviewer:implementation',
      generation: 1, attempt: 1, maxAttempts: 1, owner: 'reviewer-1', now: TS, state: 'reserved',
    });

    expect(() => core.updateStatus(pr.key, 'backlog', 'human')).toThrow(InvalidTransitionError);
    db.prepare("UPDATE task_execution SET state = 'cancelled' WHERE id = ?").run(execRow.id);
    expect(core.updateStatus(pr.key, 'backlog', 'human').status).toBe('backlog');
  });

  it('refuses an agent and refuses a delegate token', () => {
    const { core, createQueued } = setup();
    const key = createQueued();
    expect(() => core.updateStatus(key, 'backlog', 'agent')).toThrow(InvalidTransitionError);
    expect(() => core.updateStatus(key, 'backlog', 'human', 1, undefined, undefined, null, 'Claude Code')).toThrow(InvalidTransitionError);
    expect(core.getTask(key).status).toBe('queued');
  });

  it('refuses a queued task with an open delivery, naming the pull request', () => {
    const { core, createQueued } = setup();
    const key = createQueued();
    const claim = core.claimNextTask({ claimedBy: 'worker-1' })!;
    core.submitResult(key, { summary: 'done', links: [{ kind: 'pr', label: '#42', url: PR_URL }], executionId: claim.executionId });
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    core.recordDeliveryCheck(key, { prUrl: PR_URL, prId: '#42', prState: 'open', checksState: 'failing', failing: [{ name: 'ci', url: null }] });
    core.failDelivery(key, { reason: 'ci_failed', detail: 'ci failed' });
    expect(core.getTask(key).status).toBe('queued');

    expect(() => core.updateStatus(key, 'backlog', 'human')).toThrow(InvalidTransitionError);
    expect(() => core.updateStatus(key, 'backlog', 'human')).toThrow(/#42/);
    expect(core.getTask(key).status).toBe('queued');
  });

  it('does not call a stored pull request open that went into another branch', () => {
    const { core, createQueued } = setup();
    const key = createQueued();
    core.claimNextTask({ claimedBy: 'worker-1' });
    const submitted = core.submitResult(key, { summary: 'done' });
    core.reviewApprove(key, null, null, expectedRevisionOf(submitted));
    core.recordDeliveryCheck(key, { prUrl: PR_URL, prId: '#42', prState: 'open', checksState: 'failing', prTarget: 'main', hostDefaultBranch: 'main' });
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    core.recordDeliveryCheck(key, { prUrl: PR_URL, prId: '#42', prState: 'merged', checksState: 'unknown', prTarget: 'release', hostDefaultBranch: 'main' });
    expect(core.getTask(key)).toMatchObject({ status: 'queued', delivery: { prUrl: PR_URL, prId: '#42', prState: 'not_found' } });
    expect(() => core.updateStatus(key, 'backlog', 'human')).toThrow(/is still waiting for a pull request/);
  });

  it('refuses a queued task whose delivery is still waiting for a pull request', () => {
    const { db, core, createQueued } = setup();
    const key = createQueued();
    const taskId = (db.prepare('SELECT id FROM task WHERE key = ?').get(key) as { id: number }).id;
    db.prepare(
      `INSERT INTO task_delivery (task_id, provider, branch, pr_url, pr_id, pr_state, checks_state, detail, checked_at, state_changed_at, created_at, updated_at)
       VALUES (?, 'github', 'feature/waiting', NULL, NULL, 'not_found', 'unknown', NULL, ?, ?, ?, ?)`,
    ).run(taskId, TS, TS, TS, TS);

    expect(() => core.updateStatus(key, 'backlog', 'human')).toThrow(InvalidTransitionError);
    expect(() => core.updateStatus(key, 'backlog', 'human')).toThrow(/pull request|delivery/i);
    expect(core.getTask(key).status).toBe('queued');
  });

  it('allows moving to backlog when a leftover delivery row is closed or merged, and after reopening from done', () => {
    const { db, core, createQueued } = setup();
    const closedKey = createQueued('Closed PR');
    const closedId = (db.prepare('SELECT id FROM task WHERE key = ?').get(closedKey) as { id: number }).id;
    db.prepare(
      `INSERT INTO task_delivery (task_id, provider, branch, pr_url, pr_id, pr_state, checks_state, detail, checked_at, state_changed_at, created_at, updated_at)
       VALUES (?, 'github', 'feature/closed', ?, '#9', 'closed', 'none', NULL, ?, ?, ?, ?)`,
    ).run(closedId, PR_URL, TS, TS, TS, TS);
    expect(core.updateStatus(closedKey, 'backlog', 'human').status).toBe('backlog');

    const reopenedKey = createQueued('Reopened after done');
    const claim = core.claimNextTask({ claimedBy: 'worker-1' })!;
    core.submitResult(reopenedKey, { summary: 'done', links: [{ kind: 'pr', label: '#42', url: PR_URL }], executionId: claim.executionId });
    core.reviewApprove(reopenedKey, undefined, undefined, expectedRevisionOf(core.getTask(reopenedKey)));
    core.recordDeliveryCheck(reopenedKey, { prUrl: PR_URL, prId: '#42', prState: 'merged', checksState: 'passing', failing: [] });
    expect(core.getTask(reopenedKey).status).toBe('done');
    core.updateStatus(reopenedKey, 'queued', 'human');
    expect(core.updateStatus(reopenedKey, 'backlog', 'human').status).toBe('backlog');
  });

  it('refuses an agent cancelling a backlog task that was previously claimed (no back door)', () => {
    const { core, createQueued } = setup();
    const begunKey = createQueued('Previously claimed');
    core.claimNextTask({ claimedBy: 'worker-1' });
    core.updateStatus(begunKey, 'queued', 'human');
    core.updateStatus(begunKey, 'backlog', 'human');

    expect(() => core.updateStatus(begunKey, 'cancelled', 'agent', null, 'not needed')).toThrow(/already begun/);
    expect(core.getTask(begunKey).status).toBe('backlog');

    // A never-claimed task moved queued -> backlog can still be cancelled by an agent.
    const untouchedKey = createQueued('Never claimed');
    core.updateStatus(untouchedKey, 'backlog', 'human');
    expect(core.updateStatus(untouchedKey, 'cancelled', 'agent', null, 'duplicate').status).toBe('cancelled');
  });

  it('refuses an agent editing a backlog task that was previously claimed, while keeping never-claimed backlog tasks editable', () => {
    const { core, createQueued } = setup();
    const begunKey = createQueued('Claimed then parked');
    core.claimNextTask({ claimedBy: 'worker-1' });
    core.updateStatus(begunKey, 'queued', 'human');
    core.updateStatus(begunKey, 'backlog', 'human');

    expect(() => core.updateTaskAsAgent(begunKey, { spec: 'rewritten' }, 'worker-1')).toThrow(InvalidTransitionError);
    expect(() => core.updateTaskAsAgent(begunKey, { spec: 'rewritten' }, 'worker-1')).toThrow(/already begun/);
    expect(core.getTask(begunKey).spec).toBe('spec text');

    const untouchedKey = createQueued('Never claimed');
    core.updateStatus(untouchedKey, 'backlog', 'human');
    expect(core.updateTaskAsAgent(untouchedKey, { spec: 'refined' }, 'worker-1').spec).toBe('refined');
  });

  it('keeps a parked flagged task out of Needs you while preserving the queue gate, a never-queued one, and re-parking', () => {
    const { core } = setup();
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'] });
    const flag = (key: string, readiness = 0.4) => {
      const t = core.getTask(key);
      const assessment: IntakeAssessmentV1 = {
        schema: 'intake/v1', status: 'assessed', taskKey: key, sourceRevision: intakeRevision(t),
        attemptId: null, stage: t.stage, questionSet: 'intake-questions/v1',
        provider: { name: 'fixture', model: 'fixture-v1' }, usage: { inputTokens: null, outputTokens: null },
        assessedAt: TS, latencyMs: 1,
        decisions: {
          readiness: { probability: readiness, parts: { outcomeClear: readiness, scopeBounded: 0.9, verifiable: 0.9 } },
          complexity: { value: 'medium', probabilities: { trivial: 0.02, small: 0.08, medium: 0.7, large: 0.15, architectural: 0.05 }, confidence: null },
          risk: { value: 'low', probabilities: { low: 0.75, medium: 0.18, high: 0.06, critical: 0.01 }, confidence: null },
        },
      };
      core.recordIntakeAssessment(key, assessment);
    };

    // 1. Never queued, flagged -> stays in Needs you as 'spec'
    const neverQueued = core.createTask({ title: 'Never queued', spec: 'vague', acceptanceCriteria: 'a' });
    flag(neverQueued.key, 0.4);

    // 2. Queued, flagged, then parked -> no 'spec' card, gate still blocks queueing
    const parked = core.createTask({ title: 'Parked once', spec: 'vague', acceptanceCriteria: 'a' });
    core.updateStatus(parked.key, 'queued', 'human');
    flag(parked.key, 0.4);
    core.updateStatus(parked.key, 'backlog', 'human');

    // 3. Parked, re-queued (parking gone), flagged, then parked again -> quiet again
    const reparked = core.createTask({ title: 'Parked twice', spec: 'clear enough', acceptanceCriteria: 'a' });
    core.updateStatus(reparked.key, 'queued', 'human');
    core.updateStatus(reparked.key, 'backlog', 'human');
    const afterFirstPark = core.listTasks().find((t) => t.key === reparked.key)?.parked;
    core.updateStatus(reparked.key, 'queued', 'human');
    const afterRequeue = core.listTasks().find((t) => t.key === reparked.key)?.parked;
    flag(reparked.key, 0.4);
    core.updateStatus(reparked.key, 'backlog', 'human');

    const listed = core.listTasks();
    expect(needsYou(listed).map((n) => `${n.task.key}:${n.kind}`)).toEqual([`${neverQueued.key}:spec`]);
    expect(afterFirstPark).toBe(true);
    expect(afterRequeue).toBe(false);

    for (const key of [parked.key, reparked.key]) {
      expect(listed.find((t) => t.key === key)?.parked).toBe(true);
      expect(listed.find((t) => t.key === key)?.queueGate?.action).toBe('block');
      expect(core.getTask(key).parked).toBe(true);
      expect(core.getTask(key).queueGate?.action).toBe('block');
      expect(() => core.queueWithIntakeAcknowledgment(key, {})).toThrow(/blocks queueing/);
    }
    expect(listed.find((t) => t.key === neverQueued.key)?.parked).toBe(false);
    expect(core.getTask(neverQueued.key).parked).toBe(false);
  });
});
