import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createTask } from '../src/ops/createTask.js';
import { createWorkspace } from '../src/ops/createWorkspace.js';
import { updateTask, updateTaskAsAgent } from '../src/ops/updateTask.js';
import { createCore, intakeRevision, type IntakeAssessmentV1 } from '../src/index.js';
import { ValidationError, NotFoundError, InvalidTransitionError } from '../src/errors.js';

const FIXED_NOW = '2099-01-01T00:00:00.000Z';
const fixedNow = () => FIXED_NOW;

describe('updateTask', () => {
  it('edits only title; other fields unchanged', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'Original Title', spec: 'Spec', acceptanceCriteria: 'AC' });

    const updated = updateTask(db, original.key, { title: 'New Title' });

    expect(updated.title).toBe('New Title');
    expect(updated.spec).toBe('Spec');
    expect(updated.acceptanceCriteria).toBe('AC');
    expect(updated.status).toBe('backlog');
    expect(updated.key).toBe(original.key);
    expect(updated.id).toBe(original.id);
  });

  it('edits all three fields at once', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    const updated = updateTask(db, original.key, {
      title: 'New Title',
      spec: 'New Spec',
      acceptanceCriteria: 'New AC',
    });

    expect(updated.title).toBe('New Title');
    expect(updated.spec).toBe('New Spec');
    expect(updated.acceptanceCriteria).toBe('New AC');
  });

  it('moves a backlog task to another workspace', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-b', repoPath: '/repo-b' });
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    const updated = updateTask(db, original.key, { workspace: 'repo-b' }, fixedNow);

    expect(updated.workspace).toBe('repo-b');
    expect(updated.updatedAt).toBe(FIXED_NOW);
    expect(updated.title).toBe(original.title);
    expect(updated.spec).toBe(original.spec);
    expect(updated.acceptanceCriteria).toBe(original.acceptanceCriteria);
  });

  it('rejects an unknown target workspace without moving the task', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    const before = db.prepare('SELECT title, workspace_id, updated_at FROM task WHERE id = ?').get(original.id);

    expect(() => updateTask(db, original.key, { title: 'Must not stick', workspace: 'missing' })).toThrow(NotFoundError);
    expect(db.prepare('SELECT title, workspace_id, updated_at FROM task WHERE id = ?').get(original.id)).toEqual(before);
  });

  it('rejects moving a task after it leaves the backlog', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-b', repoPath: '/repo-b' });
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status = 'queued' WHERE id = ?").run(original.id);

    expect(() => updateTask(db, original.key, { workspace: 'repo-b' })).toThrow(InvalidTransitionError);
    const row = db.prepare('SELECT workspace_id FROM task WHERE id = ?').get(original.id) as { workspace_id: number };
    expect(row.workspace_id).toBe(1);
  });

  it('bumps updatedAt but createdAt is unchanged', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    const updated = updateTask(db, original.key, { title: 'Updated' }, fixedNow);

    expect(updated.updatedAt).toBe(FIXED_NOW);
    expect(updated.createdAt).toBe(original.createdAt);
    expect(updated.createdAt).not.toBe(FIXED_NOW);
  });

  it('edits the brief of an unclaimed queued task', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status = 'queued' WHERE id = ?").run(original.id);

    const updated = updateTask(db, original.key, { title: 'T2', spec: 'S2', acceptanceCriteria: 'A2', workspace: 'default' });

    expect(updated).toMatchObject({ title: 'T2', spec: 'S2', acceptanceCriteria: 'A2', status: 'queued', workspace: 'default' });
  });

  it('rejects a claimed task with InvalidTransitionError and does NOT modify the row', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status = ? WHERE key = ?").run('in_progress', original.key);

    expect(() => updateTask(db, original.key, { title: 'X' })).toThrow(InvalidTransitionError);

    // Row should be unmodified (title still 'T')
    const row = db.prepare('SELECT * FROM task WHERE key = ?').get(original.key) as { title: string; status: string };
    expect(row.title).toBe('T');
    expect(row.status).toBe('in_progress');
  });

  it('rejects empty payload {} with ValidationError', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    expect(() => updateTask(db, original.key, {})).toThrow(ValidationError);
  });

  it('rejects unknown key with NotFoundError', () => {
    const db = makeTestDb();

    expect(() => updateTask(db, 'AF-999', { title: 'X' })).toThrow(NotFoundError);
  });

  it('does NOT write an activity row', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    const countBefore = (db.prepare('SELECT count(*) as c FROM activity WHERE task_id = ?').get(original.id) as { c: number }).c;
    updateTask(db, original.key, { title: 'Updated' });
    const countAfter = (db.prepare('SELECT count(*) as c FROM activity WHERE task_id = ?').get(original.id) as { c: number }).c;

    expect(countAfter).toBe(countBefore);
  });

  it('edits and clears stakeholderSummary while in_review or delivering, leaving brief fields locked', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'AB#42: Story', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status = 'in_review' WHERE id = ?").run(original.id);

    const updated = updateTask(db, original.key, { stakeholderSummary: '  Plain language update.  ' }, fixedNow);
    expect(updated.stakeholderSummary).toBe('Plain language update.');
    expect(updated.updatedAt).toBe(FIXED_NOW);

    expect(() => updateTask(db, original.key, { title: 'Changed', stakeholderSummary: 'Plain' })).toThrow(InvalidTransitionError);

    db.prepare("UPDATE task SET status = 'delivering' WHERE id = ?").run(original.id);
    const cleared = updateTask(db, original.key, { stakeholderSummary: '   ' });
    expect(cleared.stakeholderSummary).toBeNull();
  });

  it.each(['backlog', 'queued', 'in_progress', 'done', 'blocked', 'cancelled'] as const)(
    'rejects editing stakeholderSummary in status=%s',
    (status) => {
      const db = makeTestDb();
      const original = createTask(db, { title: 'AB#42: Story', spec: 'S', acceptanceCriteria: 'A' });
      db.prepare('UPDATE task SET status = ? WHERE id = ?').run(status, original.id);

      expect(() => updateTask(db, original.key, { stakeholderSummary: 'Plain update' })).toThrow(InvalidTransitionError);
    },
  );
});

function assessed(key: string, revision: string, readiness = 0.4): IntakeAssessmentV1 {
  return {
    schema: 'intake/v1', status: 'assessed', taskKey: key, sourceRevision: revision, attemptId: null, stage: 'implementation',
    questionSet: 'intake-questions/v1', provider: { name: 'fixture', model: 'fixture-v1' },
    usage: { inputTokens: null, outputTokens: null }, assessedAt: '2026-10-28T00:00:00.000Z', latencyMs: 1,
    decisions: {
      readiness: { probability: readiness, parts: { outcomeClear: readiness, scopeBounded: 0.9, verifiable: 0.9 } },
      complexity: { value: 'medium', probabilities: { trivial: 0.02, small: 0.08, medium: 0.7, large: 0.15, architectural: 0.05 }, confidence: null },
      risk: { value: 'low', probabilities: { low: 0.75, medium: 0.18, high: 0.06, critical: 0.01 }, confidence: null },
    },
  };
}

describe('updateTaskAsAgent', () => {
  it('edits title, spec, and acceptanceCriteria in backlog and logs one agent comment with changed fields in order', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'Old Title', spec: 'Old Spec', acceptanceCriteria: 'Old AC' });

    const updated = updateTaskAsAgent(
      db,
      original.key,
      { title: 'New Title', spec: 'New Spec', acceptanceCriteria: 'New AC' },
      'nimbus-intake',
      fixedNow,
    );

    expect(updated).toMatchObject({
      title: 'New Title',
      spec: 'New Spec',
      acceptanceCriteria: 'New AC',
      status: 'backlog',
      updatedAt: FIXED_NOW,
    });
    const comments = db.prepare("SELECT type, actor, body, created_at FROM activity WHERE task_id = ? AND type = 'comment'").all(original.id) as Array<{
      type: string; actor: string; body: string; created_at: string;
    }>;
    expect(comments).toEqual([
      { type: 'comment', actor: 'agent', body: 'nimbus-intake edited title, spec, acceptance criteria', created_at: FIXED_NOW },
    ]);
  });

  it('lists only fields whose value actually changed, and writes no activity entry when nothing changed', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'Same Title', spec: 'Old Spec', acceptanceCriteria: 'Old AC' });

    const updated = updateTaskAsAgent(
      db,
      original.key,
      { title: 'Same Title', spec: 'New Spec', acceptanceCriteria: 'New AC' },
      'nimbus-intake',
      fixedNow,
    );
    expect(updated.spec).toBe('New Spec');
    expect(updated.acceptanceCriteria).toBe('New AC');

    const afterOneEdit = db.prepare("SELECT body FROM activity WHERE task_id = ? AND type = 'comment'").all(original.id) as Array<{ body: string }>;
    expect(afterOneEdit).toEqual([{ body: 'nimbus-intake edited spec, acceptance criteria' }]);

    // No-op edit: all supplied values equal stored ones
    const countBefore = (db.prepare('SELECT count(*) AS c FROM activity WHERE task_id = ?').get(original.id) as { c: number }).c;
    const noop = updateTaskAsAgent(
      db,
      original.key,
      { title: 'Same Title', spec: 'New Spec' },
      'nimbus-intake',
      () => '2099-02-02T00:00:00.000Z',
    );
    const countAfter = (db.prepare('SELECT count(*) AS c FROM activity WHERE task_id = ?').get(original.id) as { c: number }).c;
    expect(noop.updatedAt).toBe(FIXED_NOW);
    expect(countAfter).toBe(countBefore);
  });

  it('uses "unnamed agent" when the agent name is missing or blank', () => {
    const db = makeTestDb();
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    updateTaskAsAgent(db, original.key, { title: 'T2' }, undefined, fixedNow);
    updateTaskAsAgent(db, original.key, { spec: 'S2' }, '   ', fixedNow);

    const comments = db.prepare("SELECT actor, body FROM activity WHERE task_id = ? AND type = 'comment' ORDER BY id").all(original.id);
    expect(comments).toEqual([
      { actor: 'agent', body: 'unnamed agent edited title' },
      { actor: 'agent', body: 'unnamed agent edited spec' },
    ]);
  });

  it.each(['queued', 'in_progress', 'in_review', 'delivering', 'done', 'blocked', 'cancelled'] as const)(
    'refuses status=%s with InvalidTransitionError and writes nothing',
    (status) => {
      const db = makeTestDb();
      const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
      db.prepare('UPDATE task SET status = ? WHERE id = ?').run(status, original.id);
      const before = db.prepare('SELECT title, spec, acceptance_criteria, updated_at FROM task WHERE id = ?').get(original.id);
      const countBefore = (db.prepare('SELECT count(*) AS c FROM activity WHERE task_id = ?').get(original.id) as { c: number }).c;

      expect(() => updateTaskAsAgent(db, original.key, { title: 'Changed' }, 'worker-1', fixedNow)).toThrow(InvalidTransitionError);
      expect(db.prepare('SELECT title, spec, acceptance_criteria, updated_at FROM task WHERE id = ?').get(original.id)).toEqual(before);
      expect((db.prepare('SELECT count(*) AS c FROM activity WHERE task_id = ?').get(original.id) as { c: number }).c).toBe(countBefore);
    },
  );

  it('refuses workspace, targetHost, stakeholderSummary, and empty payloads with ValidationError', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-b', repoPath: '/repo-b' });
    const original = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    const before = db.prepare('SELECT title, spec, acceptance_criteria, workspace_id, target_host, stakeholder_summary, updated_at FROM task WHERE id = ?').get(original.id);
    const countBefore = (db.prepare('SELECT count(*) AS c FROM activity WHERE task_id = ?').get(original.id) as { c: number }).c;

    const badPayloads: unknown[] = [
      {},
      { workspace: 'repo-b' },
      { title: 'Valid', workspace: 'repo-b' },
      { targetHost: 'host-a' },
      { title: 'Valid', targetHost: 'host-a' },
      { stakeholderSummary: 'Plain' },
      { title: 'Valid', stakeholderSummary: 'Plain' },
      { title: '   ' },
    ];
    for (const payload of badPayloads) {
      expect(() => updateTaskAsAgent(db, original.key, payload as never, 'worker-1', fixedNow)).toThrow(ValidationError);
    }
    expect(db.prepare('SELECT title, spec, acceptance_criteria, workspace_id, target_host, stakeholder_summary, updated_at FROM task WHERE id = ?').get(original.id)).toEqual(before);
    expect((db.prepare('SELECT count(*) AS c FROM activity WHERE task_id = ?').get(original.id) as { c: number }).c).toBe(countBefore);
  });

  it('throws NotFoundError for an unknown key', () => {
    const db = makeTestDb();
    expect(() => updateTaskAsAgent(db, 'AF-999', { title: 'X' }, 'worker-1')).toThrow(NotFoundError);
  });

  it('marks intake assessment stale and refuses pre-edit acknowledgment in acknowledge mode', () => {
    const core = createCore(makeTestDb());
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], queueGate: 'acknowledge' });
    const task = core.createTask({ title: 'Flagged', spec: 'vague', acceptanceCriteria: 'none' });
    const preEditRevision = intakeRevision({ ...core.getTask(task.key), plan: null });
    core.recordIntakeAssessment(task.key, assessed(task.key, preEditRevision, 0.3));
    expect(core.getTask(task.key).intake?.state).toBe('current');

    core.updateTaskAsAgent(task.key, { spec: 'clearer spec' }, 'nimbus-intake');

    expect(core.getTask(task.key).intake?.state).toBe('stale');
    expect(() => core.queueWithIntakeAcknowledgment(task.key, { expectedRevision: preEditRevision }))
      .toThrow('task changed; refresh the intake notice');
  });
});
