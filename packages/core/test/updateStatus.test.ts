import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createTask } from '../src/ops/createTask.js';
import { updateStatus } from '../src/ops/updateStatus.js';
import { claimNextTask } from '../src/ops/claimNextTask.js';
import { addComment } from '../src/ops/addComment.js';
import { listTasks } from '../src/ops/listTasks.js';
import { listLiveAgents } from '../src/ops/agentSession.js';
import { findRowByKey } from '../src/repo/tasks.js';
import { recentActivity } from '../src/repo/activity.js';
import { createCore } from '../src/index.js';
import { buildFailureComment, isRestartMarker } from '../src/failure.js';
import { needsYou } from '../src/needsYou.js';
import { NotFoundError, InvalidTransitionError } from '../src/errors.js';
import type { Status, Actor } from '../src/types.js';

const FIXED_TS = '2030-08-01T10:00:00.000Z';
const fixedNow = () => FIXED_TS;

describe('updateStatus', () => {
  // ── Allowed edges ──────────────────────────────────────────────────────────

  it('backlog → queued (human): status set, status_change appended, updatedAt bumped, TaskDetail returned', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    // task starts as backlog — no raw seed needed

    const detail = updateStatus(db, task.key, 'queued', 'human', fixedNow);

    expect(detail.status).toBe('queued');
    expect(detail.updatedAt).toBe(FIXED_TS);
    expect(detail.key).toBe(task.key);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('queued');
    expect(row.updated_at).toBe(FIXED_TS);

    const act = detail.activity.find(a => a.type === 'status_change' && a.toStatus === 'queued');
    expect(act).toBeDefined();
    expect(act!.actor).toBe('human');
    expect(act!.fromStatus).toBe('backlog');
    expect(act!.toStatus).toBe('queued');
    expect(act!.createdAt).toBe(FIXED_TS);
  });

  it('in_progress → blocked (agent): status set, status_change appended', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='in_progress' WHERE key=?").run(task.key);

    const detail = updateStatus(db, task.key, 'blocked', 'agent', fixedNow);

    expect(detail.status).toBe('blocked');
    expect(detail.updatedAt).toBe(FIXED_TS);

    const act = detail.activity.find(a => a.type === 'status_change' && a.toStatus === 'blocked');
    expect(act).toBeDefined();
    expect(act!.actor).toBe('agent');
    expect(act!.fromStatus).toBe('in_progress');
    expect(act!.body).toBe(''); // no note ⇒ empty body (legacy behavior preserved)
  });

  it('in_progress → blocked (agent) with note: reason is stored in the status_change body', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='in_progress' WHERE key=?").run(task.key);

    const detail = updateStatus(db, task.key, 'blocked', 'agent', fixedNow, null, '  needs a DB password  ');

    const act = detail.activity.find(a => a.type === 'status_change' && a.toStatus === 'blocked');
    expect(act!.body).toBe('needs a DB password'); // trimmed, surfaced as the block reason
  });

  it('blocked → in_progress (agent): status set, status_change appended', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='blocked', branch='feature/t' WHERE key=?").run(task.key);

    const detail = updateStatus(db, task.key, 'in_progress', 'agent', fixedNow);

    expect(detail.status).toBe('in_progress');
    expect(detail.updatedAt).toBe(FIXED_TS);

    const act = detail.activity.find(a => a.type === 'status_change' && a.toStatus === 'in_progress');
    expect(act).toBeDefined();
    expect(act!.actor).toBe('agent');
    expect(act!.fromStatus).toBe('blocked');
  });

  it('blocked → queued (human): status set, status_change appended', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='blocked', branch='feature/t' WHERE key=?").run(task.key);

    const detail = updateStatus(db, task.key, 'queued', 'human', fixedNow);

    expect(detail.status).toBe('queued');
    expect(detail.updatedAt).toBe(FIXED_TS);

    const act = detail.activity.find(a => a.type === 'status_change' && a.toStatus === 'queued');
    expect(act).toBeDefined();
    expect(act!.actor).toBe('human');
    expect(act!.fromStatus).toBe('blocked');
  });

  it('done → queued (human): reopen clears stale claim metadata and logs the move', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    // a finished task keeps its last claimant as provenance — reopen must clear it
    db.prepare("UPDATE task SET status='done', claimed_by='worker-1', claimed_at='2030-07-31T09:00:00.000Z' WHERE key=?").run(task.key);

    const detail = updateStatus(db, task.key, 'queued', 'human', fixedNow);

    expect(detail.status).toBe('queued');
    expect(detail.claimedBy).toBeNull();
    expect(detail.claimedAt).toBeNull();

    const act = detail.activity.find(a => a.type === 'status_change' && a.fromStatus === 'done');
    expect(act).toBeDefined();
    expect(act!.actor).toBe('human');
    expect(act!.toStatus).toBe('queued');
  });

  it('in_progress → queued (human): releasing a stranded claim ends its live session', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    updateStatus(db, task.key, 'queued', 'human', fixedNow);
    claimNextTask(db, { claimedBy: 'worker-1' }); // queued → in_progress + live session started
    expect(listLiveAgents(db).map((a) => a.key)).toContain(task.key);

    const detail = updateStatus(db, task.key, 'queued', 'human', fixedNow);

    expect(detail.status).toBe('queued');
    expect(listLiveAgents(db)).toHaveLength(0); // orphaned session ended, clears from the Live view
  });

  it('blocked → queued (human) completes an already merged delivery instead of retrying it', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='blocked', branch='feature/t' WHERE key=?").run(task.key);
    db.prepare(
      `INSERT INTO task_delivery
        (task_id, provider, branch, pr_url, pr_id, pr_state, checks_state, detail, checked_at, state_changed_at, created_at, updated_at)
       VALUES (?, 'github', 'feature/t', 'https://github.com/acme/t/pull/1', '#1', 'merged', 'failing', '{"failing":[{"name":"build","url":null}]}', ?, ?, ?, ?)`,
    ).run(task.id, FIXED_TS, FIXED_TS, FIXED_TS, FIXED_TS);

    const detail = updateStatus(db, task.key, 'queued', 'human', fixedNow);

    expect(detail.status).toBe('done');
    expect(detail.delivery).toMatchObject({ prState: 'merged', checksState: 'failing', prId: '#1' });
    expect(detail.activity.at(-1)).toMatchObject({
      type: 'status_change', fromStatus: 'blocked', toStatus: 'done',
      body: expect.stringContaining('checks failing'),
    });
  });

  it('a retry that started during repair accepts a concurrent merged completion', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='blocked', branch='feature/t' WHERE key=?").run(task.key);
    db.prepare(
      `INSERT INTO task_delivery
        (task_id, provider, branch, pr_url, pr_id, pr_state, checks_state, detail, checked_at, state_changed_at, created_at, updated_at)
       VALUES (?, 'github', 'feature/t', 'https://github.com/acme/t/pull/1', '#1', 'merged', 'pending', '{}', ?, ?, ?, ?)`,
    ).run(task.id, FIXED_TS, FIXED_TS, FIXED_TS, FIXED_TS);

    // The initial read in updateStatus was made while this repair was blocked; the watcher won
    // the race and committed done before the retry's write transaction re-read the row.
    const exec = db.exec.bind(db);
    Object.defineProperty(db, 'exec', {
      value: (sql: string) => {
        if (sql === 'BEGIN IMMEDIATE') db.prepare("UPDATE task SET status='done' WHERE key=?").run(task.key);
        return exec(sql);
      },
    });
    const detail = updateStatus(db, task.key, 'queued', 'human', fixedNow);

    expect(detail.status).toBe('done');
    expect(detail.delivery).toMatchObject({ prState: 'merged', checksState: 'pending', prId: '#1' });
  });

  it('delivering → queued (human) still starts an intentional new delivery episode after a merge', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='delivering', branch='feature/t' WHERE key=?").run(task.key);
    db.prepare(
      `INSERT INTO task_delivery
        (task_id, provider, branch, pr_url, pr_id, pr_state, checks_state, detail, checked_at, state_changed_at, created_at, updated_at)
       VALUES (?, 'github', 'feature/t', 'https://github.com/acme/t/pull/1', '#1', 'merged', 'passing', NULL, ?, ?, ?, ?)`,
    ).run(task.id, FIXED_TS, FIXED_TS, FIXED_TS, FIXED_TS);

    const detail = updateStatus(db, task.key, 'queued', 'human', fixedNow);

    expect(detail.status).toBe('queued');
    expect(detail.delivery).toBeNull();
  });

  // ── Invalid edges (wrong transition, nothing changed) ─────────────────────

  it.each<[Status, Status, Actor]>([
    ['backlog',     'in_progress', 'human'],
    ['queued',      'done',        'human'],
    ['in_progress', 'done',        'agent'],
    ['backlog',     'done',        'agent'],
  ])('rejects %s → %s (%s): InvalidTransitionError, nothing changed', (from, to, actor) => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare('UPDATE task SET status=? WHERE key=?').run(from, task.key);

    const activityBefore = recentActivity(db, task.id, 100).length;

    expect(() => updateStatus(db, task.key, to, actor, fixedNow)).toThrow(InvalidTransitionError);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe(from);
    expect(recentActivity(db, task.id, 100).length).toBe(activityBefore);
  });

  // ── Wrong actor on otherwise-valid edges ──────────────────────────────────

  it('queued → in_progress with actor human: InvalidTransitionError', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='queued' WHERE key=?").run(task.key);

    expect(() => updateStatus(db, task.key, 'in_progress', 'human', fixedNow)).toThrow(InvalidTransitionError);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('queued');
  });

  it('done → queued with actor agent: InvalidTransitionError (reopen is human-only)', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='done' WHERE key=?").run(task.key);

    expect(() => updateStatus(db, task.key, 'queued', 'agent', fixedNow)).toThrow(InvalidTransitionError);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('done');
  });

  it('in_review → queued with actor agent: InvalidTransitionError (edge is reserved for the auto-approve path)', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='in_review' WHERE key=?").run(task.key);

    expect(() => updateStatus(db, task.key, 'queued', 'agent', fixedNow)).toThrow(InvalidTransitionError);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('in_review');
  });

  it('in_review → done with actor agent: InvalidTransitionError', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("UPDATE task SET status='in_review' WHERE key=?").run(task.key);

    expect(() => updateStatus(db, task.key, 'done', 'agent', fixedNow)).toThrow(InvalidTransitionError);

    const row = findRowByKey(db, task.key)!;
    expect(row.status).toBe('in_review');
  });

  // ── Doc stages cannot be closed by a status move ──────────────────────────

  it('human in_review → done is blocked for doc stages (approval owns the stage machine)', () => {
    for (const stage of ['description', 'plan'] as const) {
      const db = makeTestDb();
      const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A', stage });
      db.prepare("UPDATE task SET status='in_review' WHERE key=?").run(task.key);

      expect(() => updateStatus(db, task.key, 'done', 'human', fixedNow)).toThrow(InvalidTransitionError);
      expect(findRowByKey(db, task.key)!.status).toBe('in_review');
    }
  });

  it('human in_review → done stays allowed for the implementation stage', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A', stage: 'implementation' });
    db.prepare("UPDATE task SET status='in_review' WHERE key=?").run(task.key);

    const detail = updateStatus(db, task.key, 'done', 'human', fixedNow);
    expect(detail.status).toBe('done');
  });

  // ── Unknown key ───────────────────────────────────────────────────────────

  it('unknown key → NotFoundError', () => {
    const db = makeTestDb();

    expect(() => updateStatus(db, 'AF-9999', 'queued', 'human', fixedNow)).toThrow(NotFoundError);
  });
});

describe('updateStatus — a raw in_review → done is still an approval', () => {
  function inReview(body: string) {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: '1. Race — one claim wins' });
    db.prepare("UPDATE task SET status='in_review' WHERE key=?").run(task.key);
    db.prepare("INSERT INTO activity(task_id, type, actor, body, created_at) VALUES (?, 'comment', 'agent', ?, ?)").run(task.id, body, FIXED_TS);
    return { db, task };
  }

  it('over must-fix issues it is refused, pointing at the approve action', () => {
    const { db, task } = inReview('ai-review/v1 — 1 finding (codex)\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","title":"Broken"}]}\n```');
    expect(() => updateStatus(db, task.key, 'done', 'human', fixedNow)).toThrow(/needs a reason.*approve action/);
    expect(findRowByKey(db, task.key)!.status).toBe('in_review');
  });

  it('over minor issues it closes as before', () => {
    const { db, task } = inReview('ai-review/v1 — 1 finding (codex)\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"warning","title":"Slow"}]}\n```');
    expect(updateStatus(db, task.key, 'done', 'human', fixedNow).status).toBe('done');
  });
});

describe('updateStatus — human re-queue clears stale dispatcher failure', () => {
  function seedSpentDispatcher(db: ReturnType<typeof makeTestDb>, finalStatus: 'cancelled' | 'blocked' | 'done') {
    const core = createCore(db);
    const task = createTask(db, { title: 'Spent', spec: 'S', acceptanceCriteria: 'A' });
    updateStatus(db, task.key, 'queued', 'human');
    for (let i = 1; i <= 2; i++) {
      const r = core.reserveRetry(task.key, { operation: 'dispatcher:implementation', maxAttempts: 2 })!;
      core.settleRetry(r.id, { state: 'failed', reason: 'crash' });
    }
    addComment(db, task.key, {
      actor: 'agent',
      body: buildFailureComment({ reason: 'max_attempts', detail: 'reached maxAttempts (2)', source: 'dispatcher', attempt: 2, maxAttempts: 2 }),
    });
    db.prepare('UPDATE task SET status = ? WHERE key = ?').run(finalStatus, task.key);
    return { core, key: task.key };
  }

  it.each<['cancelled' | 'blocked' | 'done']>([['cancelled'], ['blocked'], ['done']])(
    '%s → queued clears dispatcher failure with restart/v1 and allows attempt 1 to be claimed',
    (from) => {
      const db = makeTestDb();
      const { core, key } = seedSpentDispatcher(db, from);
      expect(core.reserveRetry(key, { operation: 'dispatcher:implementation', maxAttempts: 2 })).toBeNull();

      const detail = updateStatus(db, key, 'queued', 'human', fixedNow, 7, undefined, undefined, null, 'helper-bot');

      expect(detail.status).toBe('queued');
      expect(detail.failure).toBeNull();
      expect(needsYou(listTasks(db))).toEqual([]);
      const markers = detail.activity.filter((a) => a.type === 'comment' && isRestartMarker(a.body));
      expect(markers).toHaveLength(1);
      expect(markers[0]).toMatchObject({
        actor: 'human',
        actorUserId: 7,
        actorDelegate: 'helper-bot',
        body: 'restart/v1 — re-queued by a person — fresh attempt budget',
      });
      const attempt1 = core.reserveRetry(key, { operation: 'dispatcher:implementation', maxAttempts: 2 });
      expect(attempt1).toMatchObject({ attempt: 1, generation: 2 });
      const claimed = claimNextTask(db, { taskKey: key, claimedBy: 'worker-1' });
      expect(claimed).not.toBeNull();
      expect(claimed!.status).toBe('in_progress');
    },
  );

  it('also clears a legacy failure note with null source', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'Legacy', spec: 'S', acceptanceCriteria: 'A' });
    updateStatus(db, task.key, 'queued', 'human');
    addComment(db, task.key, {
      actor: 'agent',
      body: 'failure/v1 — old failure\n\n```json\n{"reason":"max_attempts","detail":"old","attempt":2,"maxAttempts":2}\n```',
    });
    updateStatus(db, task.key, 'cancelled', 'human');

    const detail = updateStatus(db, task.key, 'queued', 'human', fixedNow);

    expect(detail.failure).toBeNull();
    expect(detail.activity.filter((a) => a.type === 'comment' && isRestartMarker(a.body))).toHaveLength(1);
  });

  it('appends no restart comment when there is no current failure', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'Clean', spec: 'S', acceptanceCriteria: 'A' });
    updateStatus(db, task.key, 'queued', 'human');
    updateStatus(db, task.key, 'cancelled', 'human');
    const commentsBefore = recentActivity(db, task.id, 100).filter((a) => a.type === 'comment').length;

    const detail = updateStatus(db, task.key, 'queued', 'human', fixedNow);

    expect(detail.failure).toBeNull();
    expect(detail.activity.filter((a) => a.type === 'comment')).toHaveLength(commentsBefore);
  });

  it.each<['reviewer' | 'watcher']>([['reviewer'], ['watcher']])(
    'leaves a %s failure untouched without appending a restart marker',
    (source) => {
      const db = makeTestDb();
      const task = createTask(db, { title: `Keep ${source}`, spec: 'S', acceptanceCriteria: 'A' });
      updateStatus(db, task.key, 'queued', 'human');
      addComment(db, task.key, {
        actor: 'agent',
        body: buildFailureComment({ reason: source === 'reviewer' ? 'review_failed' : 'ci_failed', detail: `${source} issue`, source, attempt: 2, maxAttempts: 2 }),
      });
      updateStatus(db, task.key, 'cancelled', 'human');

      const detail = updateStatus(db, task.key, 'queued', 'human', fixedNow);

      expect(detail.failure).toMatchObject({ source });
      expect(detail.activity.filter((a) => a.type === 'comment' && isRestartMarker(a.body))).toHaveLength(0);
    },
  );
});
