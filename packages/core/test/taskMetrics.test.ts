import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { SCHEMA_SQL, MIGRATION_2_SQL, MIGRATION_3_SQL } from '../src/schema.js';
import { makeTestDb } from './helpers.js';
import { createTask } from '../src/ops/createTask.js';
import { updateStatus } from '../src/ops/updateStatus.js';
import { claimNextTask } from '../src/ops/claimNextTask.js';
import { addTaskMetrics } from '../src/ops/addTaskMetrics.js';
import { SELF_REPORTER, recentTokenMetrics, stageTokensFor, tokenBreakdownFor } from '../src/repo/metrics.js';
import { deleteTask } from '../src/ops/deleteTask.js';
import { getTask } from '../src/ops/getTask.js';
import { analyticsRows } from '../src/ops/analyticsRows.js';
import { listLiveAgents } from '../src/ops/agentSession.js';
import { submitResult } from '../src/ops/submitResult.js';
import { reviewApprove } from '../src/ops/reviewApprove.js';
import { reviewRequestChanges } from '../src/ops/reviewRequestChanges.js';
import { reserveExecution } from '../src/ops/execution.js';
import { settleRetry } from '../src/ops/retry.js';
import { engineFromReporter } from '../src/activityAttribution.js';
import { getVersion } from '../src/version.js';
import { InvalidTransitionError, NotFoundError, ValidationError } from '../src/errors.js';

const claimed = (db: ReturnType<typeof makeTestDb>) => {
  const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
  updateStatus(db, task.key, 'queued', 'human');
  const claim = claimNextTask(db, { claimedBy: 'worker-1' });
  return { ...task, executionId: claim!.executionId };
};

describe('migration #4', () => {
  it('fresh DB → user_version 11 with the task_metric table', () => {
    const db = makeTestDb();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 50 });
    expect(() => db.prepare('SELECT COUNT(*) n FROM task_metric').get()).not.toThrow();
  });

  it('migrates a v3 DB in place; re-run is a no-op', () => {
    const db = openDb(':memory:');
    db.exec('BEGIN');
    db.exec(SCHEMA_SQL);
    db.exec(MIGRATION_2_SQL);
    db.prepare('INSERT INTO workspace(name, repo_path, created_at) VALUES (?, ?, ?)').run('default', '.', '1970-01-01T00:00:00.000Z');
    db.exec(MIGRATION_3_SQL);
    db.exec('PRAGMA user_version = 3');
    db.exec('COMMIT');

    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 50 });
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 50 });
  });
});

describe('addTaskMetrics', () => {
  it('stores a report and surfaces the aggregate on detail + analytics', () => {
    const db = makeTestDb();
    const task = claimed(db);

    addTaskMetrics(db, task.key, { model: 'claude-fable-5', tokensIn: 41000, tokensOut: 9000, costUsd: 0.92, reportedBy: 'wrapper', executionId: task.executionId });

    const detail = getTask(db, task.key);
    expect(detail.metrics).toMatchObject({ model: 'claude-fable-5', tokensIn: 41000, tokensOut: 9000, costUsd: 0.92 });
    expect(analyticsRows(db).tasks[0]).toMatchObject({ model: 'claude-fable-5', tokensIn: 41000, tokensOut: 9000, costUsd: 0.92 });
  });

  it('sums tokens/cost across reports; latest model wins', () => {
    const db = makeTestDb();
    const task = claimed(db);

    addTaskMetrics(db, task.key, { model: 'claude-haiku-4-5', tokensIn: 10000, tokensOut: 2000, costUsd: 0.10, executionId: task.executionId });
    addTaskMetrics(db, task.key, { model: 'claude-fable-5', tokensIn: 30000, tokensOut: 5000, costUsd: 0.80, executionId: task.executionId });

    expect(getTask(db, task.key).metrics).toMatchObject({
      model: 'claude-fable-5', tokensIn: 40000, tokensOut: 7000, costUsd: 0.9,
    });
  });

  it('unreported tasks stay null (never zero)', () => {
    const db = makeTestDb();
    const task = claimed(db);
    expect(getTask(db, task.key).metrics).toMatchObject({ model: null, tokensIn: null, tokensOut: null, costUsd: null });
  });

  it('rejects an empty report and unknown keys', () => {
    const db = makeTestDb();
    const task = claimed(db);
    expect(() => addTaskMetrics(db, task.key, {})).toThrow(ValidationError);
    expect(() => addTaskMetrics(db, task.key, { reportedBy: 'wrapper' })).toThrow(ValidationError);
    expect(() => addTaskMetrics(db, 'AF-9999', { tokensIn: 1 })).toThrow(NotFoundError);
  });

  it('bumps the version so SSE consumers refresh', () => {
    const db = makeTestDb();
    const task = claimed(db);
    const before = getVersion(db);
    addTaskMetrics(db, task.key, { tokensIn: 5, executionId: task.executionId }, () => '2099-01-01T00:00:00.000Z');
    expect(getVersion(db)).not.toBe(before);
  });

  it('metric rows cascade away with the task', () => {
    const db = makeTestDb();
    const task = claimed(db);
    addTaskMetrics(db, task.key, { tokensIn: 5, executionId: task.executionId });
    updateStatus(db, task.key, 'queued', 'human'); // release so delete is allowed
    deleteTask(db, task.key);
    expect((db.prepare('SELECT COUNT(*) n FROM task_metric').get() as { n: number }).n).toBe(0);
  });
});

describe('stageTokensFor', () => {
  const iso = (n: number) => new Date(Date.parse('2026-06-01T00:00:00.000Z') + n * 60000).toISOString();
  const idOf = (db: ReturnType<typeof makeTestDb>, key: string) =>
    (db.prepare('SELECT id FROM task WHERE key = ?').get(key) as { id: number }).id;
  const session = (db: ReturnType<typeof makeTestDb>, taskId: number, stage: string, start: number, end: number) =>
    db.prepare('INSERT INTO agent_session(task_id, workspace, stage, started_at, heartbeat_at, ended_at) VALUES (?,?,?,?,?,?)')
      .run(taskId, 'default', stage, iso(start), iso(end), iso(end));

  it('attributes each report to the stage being worked at its created_at', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    const id = idOf(db, task.key);
    session(db, id, 'description', 10, 20);
    session(db, id, 'implementation', 30, 50);
    addTaskMetrics(db, task.key, { tokensIn: 1000, tokensOut: 200 }, () => iso(15)); // mid-description session
    addTaskMetrics(db, task.key, { tokensIn: 4000, tokensOut: 800 }, () => iso(52)); // just after impl ended → still implementation
    addTaskMetrics(db, task.key, { tokensIn: 5, tokensOut: 0 }, () => iso(1));         // before any session → unknown

    expect(stageTokensFor(db, id)).toEqual({ description: 1200, implementation: 4800, unknown: 5 });
  });

  it('returns an empty map when nothing is reported', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    expect(stageTokensFor(db, idOf(db, task.key))).toEqual({});
  });
});

describe('self-report fallback vs measured worker usage', () => {
  const iso = (s: number) => new Date(Date.parse('2026-06-01T00:00:00.000Z') + s * 1000).toISOString();

  it('a measured row without tokens (model/cost only) neither replaces nor blocks a self-report', () => {
    const db = makeTestDb();
    const task = claimed(db);
    submitResult(db, task.key, { summary: 'done', links: [], executionId: task.executionId });

    // Self-report first, then token-less measured row → self-report stays.
    addTaskMetrics(db, task.key, { model: 'claude-fable-5', tokensIn: 1000, tokensOut: 200, role: 'worker', reportedBy: SELF_REPORTER, executionId: task.executionId });
    addTaskMetrics(db, task.key, { model: 'claude-fable-5', costUsd: 0.25, role: 'worker', reportedBy: 'worker-1', executionId: task.executionId });
    expect(getTask(db, task.key).metrics).toMatchObject({ tokensIn: 1000, tokensOut: 200, costUsd: 0.25 });

    // Token-less measured row first, then self-report → self-report is not blocked.
    const db2 = makeTestDb();
    const task2 = claimed(db2);
    addTaskMetrics(db2, task2.key, { model: 'claude-fable-5', costUsd: 0.25, role: 'worker', reportedBy: 'worker-1', executionId: task2.executionId });
    submitResult(db2, task2.key, { summary: 'done', links: [], executionId: task2.executionId });
    addTaskMetrics(db2, task2.key, { model: 'claude-fable-5', tokensIn: 900, tokensOut: 100, role: 'worker', reportedBy: SELF_REPORTER, executionId: task2.executionId });
    expect(getTask(db2, task2.key).metrics).toMatchObject({ tokensIn: 900, tokensOut: 100, costUsd: 0.25 });
  });

  it('only role=worker measured rows replace or block a self-report (review, viz, feedback, and role-less rows never touch it)', () => {
    const db = makeTestDb();
    const task = claimed(db);
    submitResult(db, task.key, { summary: 'done', links: [], executionId: task.executionId });
    addTaskMetrics(db, task.key, { model: 'claude-fable-5', tokensIn: 1000, tokensOut: 200, role: 'worker', reportedBy: SELF_REPORTER, executionId: task.executionId });

    for (const role of ['review', 'visualization', 'feedback'] as const) {
      addTaskMetrics(db, task.key, { model: 'gpt-6-sol', tokensIn: 100, tokensOut: 10, role, reportedBy: 'otel:codex' });
    }
    // Role-less rows (manual OTel with task.key only, or post-run wrapper without role) are added as on main.
    addTaskMetrics(db, task.key, { model: 'claude-opus-4-8', tokensIn: 250, tokensOut: 25, reportedBy: 'otel:claude-code' });
    addTaskMetrics(db, task.key, { model: 'claude-opus-4-8', tokensIn: 150, tokensOut: 15, reportedBy: 'wrapper' });
    expect(getTask(db, task.key).metrics).toMatchObject({ tokensIn: 1700, tokensOut: 270 });

    // Non-worker and role-less rows landing BEFORE submit_result also never block the worker self-report.
    const db2 = makeTestDb();
    const task2 = claimed(db2);
    addTaskMetrics(db2, task2.key, { model: 'gpt-6-sol', tokensIn: 100, tokensOut: 10, role: 'review', reportedBy: 'otel:codex', executionId: task2.executionId });
    addTaskMetrics(db2, task2.key, { model: 'claude-opus-4-8', tokensIn: 250, tokensOut: 25, reportedBy: 'otel:claude-code', executionId: task2.executionId });
    submitResult(db2, task2.key, { summary: 'done', links: [], executionId: task2.executionId });
    addTaskMetrics(db2, task2.key, { model: 'claude-fable-5', tokensIn: 1000, tokensOut: 200, role: 'worker', reportedBy: SELF_REPORTER, executionId: task2.executionId });
    expect(getTask(db2, task2.key).metrics).toMatchObject({ tokensIn: 1350, tokensOut: 235 });
  });

  it('a self report without role=worker is stored as any other row (never blocked or deleted by measured worker rows)', () => {
    const db = makeTestDb();
    const task = claimed(db);
    submitResult(db, task.key, { summary: 'done', links: [], executionId: task.executionId });
    addTaskMetrics(db, task.key, { tokensIn: 300, tokensOut: 30, reportedBy: SELF_REPORTER, executionId: task.executionId });
    addTaskMetrics(db, task.key, { tokensIn: 1000, tokensOut: 100, role: 'worker', reportedBy: 'worker-1', executionId: task.executionId });
    addTaskMetrics(db, task.key, { tokensIn: 200, tokensOut: 20, reportedBy: SELF_REPORTER, executionId: task.executionId });
    expect(getTask(db, task.key).metrics).toMatchObject({ tokensIn: 1500, tokensOut: 150 });
    expect(db.prepare('SELECT reported_by FROM task_metric WHERE role IS NULL ORDER BY id').all()).toEqual([
      { reported_by: SELF_REPORTER }, { reported_by: SELF_REPORTER },
    ]);
  });

  it('a measured row without a model takes over the model of the estimate it replaces; cost stays measured', () => {
    const db = makeTestDb();
    const task = claimed(db);
    submitResult(db, task.key, { summary: 'done', links: [], executionId: task.executionId });
    addTaskMetrics(db, task.key, { model: 'gpt-6-codex', tokensIn: 900, tokensOut: 90, costUsd: 0.25, role: 'worker', reportedBy: SELF_REPORTER, executionId: task.executionId });
    addTaskMetrics(db, task.key, { tokensIn: 1200, tokensOut: 150, role: 'worker', reportedBy: 'worker-1', executionId: task.executionId });
    expect(getTask(db, task.key).metrics).toMatchObject({ model: 'gpt-6-codex', tokensIn: 1200, tokensOut: 150, costUsd: null });

    // When measured carries its own model, the measured model wins.
    const db2 = makeTestDb();
    const task2 = claimed(db2);
    submitResult(db2, task2.key, { summary: 'done', links: [], executionId: task2.executionId });
    addTaskMetrics(db2, task2.key, { model: 'wrong-guess', tokensIn: 900, tokensOut: 90, role: 'worker', reportedBy: SELF_REPORTER, executionId: task2.executionId });
    addTaskMetrics(db2, task2.key, { model: 'claude-opus-4-8', tokensIn: 1200, tokensOut: 150, costUsd: 0.5, role: 'worker', reportedBy: 'worker-1', executionId: task2.executionId });
    expect(getTask(db2, task2.key).metrics).toMatchObject({ model: 'claude-opus-4-8', tokensIn: 1200, tokensOut: 150, costUsd: 0.5 });
  });

  it('rejects an executionId belonging to another task', () => {
    const db = makeTestDb();
    const t1 = claimed(db);
    const t2 = createTask(db, { title: 'Other', spec: 'S', acceptanceCriteria: 'A' });
    expect(() => addTaskMetrics(db, t2.key, { tokensIn: 100, role: 'worker', reportedBy: 'otel:claude-code', executionId: t1.executionId }))
      .toThrow(InvalidTransitionError);
  });

  it('a late previous-run row without executionId whose timestamp precedes Run 2 does not delete Run 2 self-report', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    updateStatus(db, task.key, 'queued', 'human', () => iso(0));
    const run1 = claimNextTask(db, { claimedBy: 'w1' }, () => iso(10))!;
    submitResult(db, task.key, { summary: 'r1', links: [], executionId: run1.executionId }, () => iso(20));
    addTaskMetrics(db, task.key, { tokensIn: 500, tokensOut: 50, role: 'worker', reportedBy: SELF_REPORTER, executionId: run1.executionId }, () => iso(20));

    reviewRequestChanges(db, task.key, { feedback: 'again' }, () => iso(30));
    const run2 = claimNextTask(db, { claimedBy: 'w2' }, () => iso(40))!;
    submitResult(db, task.key, { summary: 'r2', links: [], executionId: run2.executionId }, () => iso(50));
    addTaskMetrics(db, task.key, { tokensIn: 700, tokensOut: 70, role: 'worker', reportedBy: SELF_REPORTER, executionId: run2.executionId }, () => iso(50));

    // Late OTel row from Run 1 (timestamp iso(25) < Run 2's reserved_at iso(40)), no executionId.
    addTaskMetrics(db, task.key, { tokensIn: 600, tokensOut: 60, role: 'worker', reportedBy: 'otel:claude-code' }, () => iso(25));

    // Replaces Run 1's self-report (500/50 -> 600/60) and leaves Run 2's self-report (700/70) intact.
    expect(getTask(db, task.key).metrics).toMatchObject({ tokensIn: 1300, tokensOut: 130 });
  });

  it('a late named Run 1 measurement arriving during Run 2 does not suppress an unmeasured Run 2 self-report', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    updateStatus(db, task.key, 'queued', 'human', () => iso(0));
    const run1 = claimNextTask(db, { claimedBy: 'w1' }, () => iso(10))!;
    submitResult(db, task.key, { summary: 'r1', links: [], executionId: run1.executionId }, () => iso(20));

    reviewRequestChanges(db, task.key, { feedback: 'again' }, () => iso(30));
    const run2 = claimNextTask(db, { claimedBy: 'w2' }, () => iso(40))!;
    // Run 1 left no estimate; its named measurement of 600 arrives while Run 2 is running.
    addTaskMetrics(db, task.key, { tokensIn: 600, role: 'worker', reportedBy: 'otel:claude-code', executionId: run1.executionId }, () => iso(45));
    // Run 2 ends with an estimate of 700 and is never measured.
    submitResult(db, task.key, { summary: 'r2', links: [], executionId: run2.executionId }, () => iso(50));
    addTaskMetrics(db, task.key, { tokensIn: 700, role: 'worker', reportedBy: SELF_REPORTER, executionId: run2.executionId }, () => iso(50));

    expect(getTask(db, task.key).metrics.tokensIn).toBe(1300);
  });

  it('a late named measurement from an earlier stage keeps its own stage in stageTokensFor', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A', stage: 'plan' });
    const id = (db.prepare('SELECT id FROM task WHERE key = ?').get(task.key) as { id: number }).id;
    updateStatus(db, task.key, 'queued', 'human', () => iso(0));

    // Plan estimates 440 (400 in + 40 out).
    const planRun = claimNextTask(db, { claimedBy: 'w1' }, () => iso(10))!;
    submitResult(db, task.key, { summary: 'plan', plan: '1. do it', links: [], executionId: planRun.executionId }, () => iso(20));
    addTaskMetrics(db, task.key, { tokensIn: 400, tokensOut: 40, role: 'worker', reportedBy: SELF_REPORTER, executionId: planRun.executionId }, () => iso(20));

    // Approve plan → implementation estimates 880 (800 in + 80 out).
    reviewApprove(db, task.key, () => iso(30), null, undefined, null, { submissionId: getTask(db, task.key).submission!.id });
    const implRun = claimNextTask(db, { claimedBy: 'w2' }, () => iso(40))!;
    submitResult(db, task.key, { summary: 'impl', links: [], executionId: implRun.executionId }, () => iso(50));
    addTaskMetrics(db, task.key, { tokensIn: 800, tokensOut: 80, role: 'worker', reportedBy: SELF_REPORTER, executionId: implRun.executionId }, () => iso(50));

    // Plan's named measurement of 605 (550 in + 55 out) arrives after implementation.
    addTaskMetrics(db, task.key, { tokensIn: 550, tokensOut: 55, role: 'worker', reportedBy: 'otel:codex', executionId: planRun.executionId }, () => iso(60));

    expect(stageTokensFor(db, id)).toEqual({ plan: 605, implementation: 880 });
  });

  it('a late measurement from a run that never claimed keeps arrival time instead of falling into the prior stage', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A', stage: 'plan' });
    const id = (db.prepare('SELECT id FROM task WHERE key = ?').get(task.key) as { id: number }).id;
    updateStatus(db, task.key, 'queued', 'human', () => iso(0));

    // Plan measures 400.
    const planRun = claimNextTask(db, { claimedBy: 'w1' }, () => iso(10))!;
    submitResult(db, task.key, { summary: 'plan', plan: '1. do it', links: [], executionId: planRun.executionId }, () => iso(20));
    addTaskMetrics(db, task.key, { tokensIn: 400, role: 'worker', reportedBy: 'otel:codex', executionId: planRun.executionId }, () => iso(20));

    // Approve plan → first implementation worker reserves and fails before claiming (no agent_session).
    reviewApprove(db, task.key, () => iso(30), null, undefined, null, { submissionId: getTask(db, task.key).submission!.id });
    const unclaimed = reserveExecution(db, task.key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'w2' }, () => iso(40))!;
    settleRetry(db, unclaimed.id, { state: 'failed', reason: 'exited before claiming' }, () => iso(45));

    // Retry claims and measures 800.
    const retryRun = claimNextTask(db, { claimedBy: 'w3' }, () => iso(50))!;
    submitResult(db, task.key, { summary: 'impl', links: [], executionId: retryRun.executionId }, () => iso(60));
    addTaskMetrics(db, task.key, { tokensIn: 800, role: 'worker', reportedBy: 'otel:claude-code', executionId: retryRun.executionId }, () => iso(60));

    // Late pieces (200 + 400) from the unclaimed implementation worker arrive after retry.
    addTaskMetrics(db, task.key, { tokensIn: 200, role: 'worker', reportedBy: 'otel:claude-code', executionId: unclaimed.id }, () => iso(70));
    addTaskMetrics(db, task.key, { tokensIn: 400, role: 'worker', reportedBy: 'otel:claude-code', executionId: unclaimed.id }, () => iso(71));

    expect(stageTokensFor(db, id)).toEqual({ plan: 400, implementation: 1400 });
  });

  it('delete and insert happen in one transaction (failed insert rolls back the delete)', () => {
    const db = makeTestDb();
    const task = claimed(db);
    submitResult(db, task.key, { summary: 'done', links: [], executionId: task.executionId });
    addTaskMetrics(db, task.key, { tokensIn: 500, tokensOut: 50, role: 'worker', reportedBy: SELF_REPORTER, executionId: task.executionId });
    db.exec(`CREATE TRIGGER fail_measured_insert BEFORE INSERT ON task_metric WHEN NEW.reported_by = 'worker-1' BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    expect(() => addTaskMetrics(db, task.key, { tokensIn: 1200, tokensOut: 300, role: 'worker', reportedBy: 'worker-1', executionId: task.executionId })).toThrow(/boom/);
    expect(getTask(db, task.key).metrics).toMatchObject({ tokensIn: 500, tokensOut: 50 });
  });

  it('activityAttribution, recentTokenMetrics, analytics, tokenBreakdown and Live view treat self:<id> identically to NULL', () => {
    const dbSelf = makeTestDb();
    const dbNull = makeTestDb();
    const tSelf = claimed(dbSelf);
    const tNull = claimed(dbNull);

    addTaskMetrics(dbSelf, tSelf.key, { model: 'claude-fable-5', tokensIn: 4000, tokensOut: 500, costUsd: 0.4, role: 'worker', reportedBy: SELF_REPORTER, executionId: tSelf.executionId });
    addTaskMetrics(dbNull, tNull.key, { model: 'claude-fable-5', tokensIn: 4000, tokensOut: 500, costUsd: 0.4, role: 'worker', executionId: tNull.executionId });

    const stored = dbSelf.prepare('SELECT reported_by FROM task_metric').get() as { reported_by: string };
    expect(stored.reported_by).toBe(`self:${tSelf.executionId}`);

    // 1. activityAttribution
    expect(engineFromReporter(stored.reported_by)).toBeNull();
    const selfAct = getTask(dbSelf, tSelf.key).activity.at(-1)!;
    const nullAct = getTask(dbNull, tNull.key).activity.at(-1)!;
    expect({ agent: selfAct.agent, model: selfAct.model }).toEqual({ agent: nullAct.agent, model: nullAct.model });
    expect(selfAct.agent).toBeNull();
    expect(selfAct.model).toBe('claude-fable-5');

    // 2. recentTokenMetrics (used by telemetry.ts seedFromMetrics)
    expect(recentTokenMetrics(dbSelf, 10)).toEqual([]);
    expect(recentTokenMetrics(dbNull, 10)).toEqual([]);

    // 3. analytics & tokenBreakdown
    const idSelf = (dbSelf.prepare('SELECT id FROM task WHERE key = ?').get(tSelf.key) as { id: number }).id;
    const idNull = (dbNull.prepare('SELECT id FROM task WHERE key = ?').get(tNull.key) as { id: number }).id;
    expect(tokenBreakdownFor(dbSelf, idSelf)).toEqual(tokenBreakdownFor(dbNull, idNull));
    expect(tokenBreakdownFor(dbSelf, idSelf)[0]?.agent).toBeNull();
    expect(analyticsRows(dbSelf).tasks[0]).toMatchObject({
      model: 'claude-fable-5', tokensIn: 4000, tokensOut: 500, costUsd: 0.4,
    });
    expect(analyticsRows(dbSelf).tasks[0]?.stageTokens).toEqual(analyticsRows(dbNull).tasks[0]?.stageTokens);

    // 4. Live view (listLiveAgents / listLiveSessions)
    const liveSelf = listLiveAgents(dbSelf).find((a) => a.key === tSelf.key)!;
    const liveNull = listLiveAgents(dbNull).find((a) => a.key === tNull.key)!;
    expect({ tokensIn: liveSelf.tokensIn, tokensOut: liveSelf.tokensOut }).toEqual({ tokensIn: liveNull.tokensIn, tokensOut: liveNull.tokensOut });
    expect(liveSelf.tokensIn).toBe(4000);
  });
});
