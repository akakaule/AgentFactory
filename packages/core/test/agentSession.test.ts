import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import type { DB } from '../src/db.js';
import { createTask } from '../src/ops/createTask.js';
import { updateStatus } from '../src/ops/updateStatus.js';
import { claimNextTask } from '../src/ops/claimNextTask.js';
import { submitResult } from '../src/ops/submitResult.js';
import { reviewRequestChanges } from '../src/ops/reviewRequestChanges.js';
import { releaseClaim } from '../src/ops/releaseClaim.js';
import { answerBlock } from '../src/ops/answerBlock.js';
import { reserveExecution } from '../src/ops/execution.js';
import { settleExecution } from '../src/repo/execution.js';
import { reportProgress, touchAgentSession, endAgentSession, listLiveAgents } from '../src/ops/agentSession.js';
import { addTaskMetrics } from '../src/ops/addTaskMetrics.js';
import { getVersion } from '../src/version.js';

function queued(db: DB) {
  const t = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
  updateStatus(db, t.key, 'queued', 'human');
  return t;
}

describe('agent_session live tracking', () => {
  it('claim starts a live session; listLiveAgents surfaces it', () => {
    const db = makeTestDb();
    const t = queued(db);
    claimNextTask(db, { claimedBy: 'worker-1' });

    const live = listLiveAgents(db);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ key: t.key, label: 'worker-1', status: 'in_progress', stage: 'implementation' });
    expect(live[0]!.phase).toBeNull();
  });

  it('a claim records the host the worker runs on; listLiveAgents surfaces it', () => {
    const db = makeTestDb();
    queued(db);
    claimNextTask(db, { claimedBy: 'worker-1', host: 'agentvm01' });
    expect(listLiveAgents(db)[0]!.host).toBe('agentvm01');
  });

  it('the claimed host is sanitized, and absent when the worker does not report one', () => {
    const db = makeTestDb();
    const a = queued(db);
    const b = queued(db);
    claimNextTask(db, { claimedBy: 'worker-1', taskKey: a.key, host: '<b>vm</b>' });
    claimNextTask(db, { claimedBy: 'worker-2', taskKey: b.key });
    const byKey = Object.fromEntries(listLiveAgents(db).map((s) => [s.key, s]));
    expect(byKey[a.key]!.host).toBe('bvmb');
    expect(byKey[b.key]!.host).toBeNull();
  });

  it('reportProgress sets the phase, appends to the rolling feed, and records tokens', () => {
    const db = makeTestDb();
    const t = queued(db);
    const executionId = claimNextTask(db, { claimedBy: 'worker-1' })!.executionId;

    reportProgress(db, t.key, { message: 'writing tests', tokensIn: 1000, tokensOut: 200, executionId });
    reportProgress(db, t.key, { message: 'running build', executionId });

    const live = listLiveAgents(db)[0]!;
    expect(live.phase).toBe('running build');
    expect(live.recent.map((r) => r.msg)).toEqual(['writing tests', 'running build']);
    expect(live.tokensIn).toBe(1000); // retained via COALESCE when a later call omits tokens
    expect(live.tokensOut).toBe(200);
  });

  it('live tokens reflect the task_metric rollup (OTel/dispatcher) even with no self-report', () => {
    const db = makeTestDb();
    const t = queued(db);
    const executionId = claimNextTask(db, { claimedBy: 'worker-1' })!.executionId;

    // OTel/dispatcher land usage in task_metric; the agent never calls report_progress with tokens.
    addTaskMetrics(db, t.key, { tokensIn: 1200, tokensOut: 300, reportedBy: 'otel:claude-code', executionId });
    addTaskMetrics(db, t.key, { tokensIn: 800, tokensOut: 100, reportedBy: 'otel:claude-code', executionId });

    const live = listLiveAgents(db)[0]!;
    expect(live.tokensIn).toBe(2000); // summed rollup, surfaced on the live row
    expect(live.tokensOut).toBe(400);
  });

  it('a corrupt recent blob degrades to an empty feed instead of taking down the live view', () => {
    const db = makeTestDb();
    queued(db);
    const executionId = claimNextTask(db, { claimedBy: 'worker-1' })!.executionId;
    db.prepare("UPDATE agent_session SET recent = '{not json' WHERE ended_at IS NULL").run();

    const live = listLiveAgents(db);
    expect(live).toHaveLength(1);
    expect(live[0]!.recent).toEqual([]);
    // and progress keeps working on top of the corrupt blob (starts a fresh feed)
    reportProgress(db, live[0]!.key, { message: 'recovered', executionId });
    expect(listLiveAgents(db)[0]!.recent.map((m) => m.msg)).toEqual(['recovered']);
  });

  it('submit ends the session (drops it from the live view)', () => {
    const db = makeTestDb();
    const t = queued(db);
    const executionId = claimNextTask(db, { claimedBy: 'worker-1' })!.executionId;
    expect(listLiveAgents(db)).toHaveLength(1);

    submitResult(db, t.key, { summary: 'done', executionId });
    expect(listLiveAgents(db)).toHaveLength(0);
  });

  it('endAgentSession is an idempotent crash safety-net (agent never submitted)', () => {
    const db = makeTestDb();
    const t = queued(db);
    claimNextTask(db, { claimedBy: 'worker-1' });

    endAgentSession(db, t.key);
    expect(listLiveAgents(db)).toHaveLength(0);
    expect(() => endAgentSession(db, t.key)).not.toThrow();
  });

  it('reportProgress no-ops on an unclaimed task and throws on an unknown key', () => {
    const db = makeTestDb();
    const t = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' }); // backlog, no live session
    expect(() => reportProgress(db, t.key, { message: 'x' })).not.toThrow();
    expect(listLiveAgents(db)).toHaveLength(0);
    expect(() => reportProgress(db, 'AF-9999', { message: 'x' })).toThrow();
  });

  it('heartbeat/progress writes do NOT bump getVersion() (no board-refetch thrash)', () => {
    const db = makeTestDb();
    const t = queued(db);
    const executionId = claimNextTask(db, { claimedBy: 'worker-1' })!.executionId;

    const v = getVersion(db);
    reportProgress(db, t.key, { message: 'still working', executionId });
    touchAgentSession(db, t.key);
    expect(getVersion(db)).toBe(v); // agent_session is outside getVersion()'s tables
  });
});

describe('a reassign that names its agent session', () => {
  const claim = (db: DB, claimedBy: string) => claimNextTask(db, { claimedBy })!.executionId;
  const liveId = (db: DB) => (db.prepare('SELECT id FROM agent_session WHERE ended_at IS NULL').get() as { id: number }).id;
  const executionState = (db: DB, id: string) => (db.prepare('SELECT state FROM task_execution WHERE id = ?').get(id) as { state: string }).state;
  const statusOf = (db: DB, key: string) => (db.prepare('SELECT status FROM task WHERE key = ?').get(key) as { status: string }).status;
  const activityCount = (db: DB) => (db.prepare('SELECT count(*) AS n FROM activity').get() as { n: number }).n;
  const reassign = (db: DB, key: string, agentSessionId: number) =>
    updateStatus(db, key, 'queued', 'human', undefined, null, undefined, undefined, null, null, agentSessionId);

  it('releases the session it names', () => {
    const db = makeTestDb();
    const t = queued(db);
    const executionId = claim(db, 'worker-1');
    expect(listLiveAgents(db)[0]!.agentSessionId).toBe(liveId(db));

    reassign(db, t.key, liveId(db));
    expect(statusOf(db, t.key)).toBe('queued');
    expect(listLiveAgents(db)).toHaveLength(0);
    expect(executionState(db, executionId)).toBe('cancelled');
  });

  it('is refused when another worker has claimed the task since, and leaves that worker alone', () => {
    const db = makeTestDb();
    const t = queued(db);
    const first = claim(db, 'worker-1');
    const shown = liveId(db);
    releaseClaim(db, t.key, undefined, first);
    const second = claim(db, 'worker-2');
    const before = activityCount(db);

    expect(() => reassign(db, t.key, shown)).toThrow(`${t.key} was not reassigned: the session you chose is no longer current. Another session has the task now.`);
    expect(statusOf(db, t.key)).toBe('in_progress');
    expect(listLiveAgents(db).map((s) => s.label)).toEqual(['worker-2']);
    expect(executionState(db, second)).toBe('running');
    expect(activityCount(db)).toBe(before);
  });

  it('is refused when the worker has submitted since, and the task stays in review', () => {
    const db = makeTestDb();
    const t = queued(db);
    const executionId = claim(db, 'worker-1');
    const shown = liveId(db);
    submitResult(db, t.key, { summary: 'done', executionId });
    const before = activityCount(db);

    expect(() => reassign(db, t.key, shown)).toThrow(`${t.key} was not reassigned: it is no longer in progress (now in_review).`);
    expect(statusOf(db, t.key)).toBe('in_review');
    expect(activityCount(db)).toBe(before);
  });

  it('is refused for a blocked task, which may be waiting for an answer', () => {
    const db = makeTestDb();
    const t = queued(db);
    const executionId = claim(db, 'worker-1');
    updateStatus(db, t.key, 'blocked', 'agent', undefined, null, 'which API?', executionId);

    expect(() => reassign(db, t.key, liveId(db))).toThrow('(now blocked)');
    expect(statusOf(db, t.key)).toBe('blocked');
  });

  it('is refused when the next worker is on the task but has not claimed it, with the old session still open', () => {
    const db = makeTestDb();
    const t = queued(db);
    const first = claim(db, 'worker-1');
    const shown = liveId(db);
    updateStatus(db, t.key, 'blocked', 'agent', undefined, null, 'which API?', first);
    answerBlock(db, t.key, { answer: 'the new one' });
    const second = reserveExecution(db, t.key, { operation: 'worker:implementation', maxAttempts: 2, owner: 'worker-2', startImmediately: true })!.id;
    updateStatus(db, t.key, 'in_progress', 'agent', undefined, null, undefined, second);
    expect(liveId(db)).toBe(shown);

    for (const id of [shown, shown + 1]) // nobody has claimed it, so no other session has the task either
      expect(() => reassign(db, t.key, id)).toThrow(/the session you chose is no longer current\.$/);
    expect(statusOf(db, t.key)).toBe('in_progress');
    expect(executionState(db, second)).toBe('running');
  });

  it('is refused when the same worker has claimed the task again under a new execution', () => {
    const db = makeTestDb();
    const t = queued(db);
    const first = claim(db, 'worker-1');
    const shown = liveId(db);
    settleExecution(db, first, 'failed', new Date().toISOString());
    const second = claim(db, 'worker-1');
    expect(second).not.toBe(first);

    expect(() => reassign(db, t.key, shown)).toThrow('Another session has the task now.');
    expect(executionState(db, second)).toBe('running');
    expect(listLiveAgents(db)).toHaveLength(1);
  });

  it('keeps the session when a worker repeats its claim', () => {
    const db = makeTestDb();
    queued(db);
    const executionId = claim(db, 'worker-1');
    const shown = liveId(db);
    expect(claim(db, 'worker-1')).toBe(executionId);
    expect(liveId(db)).toBe(shown);
  });

  it('is refused for the session of another task', () => {
    const db = makeTestDb();
    const a = queued(db);
    const b = queued(db);
    claimNextTask(db, { claimedBy: 'worker-1', taskKey: a.key });
    claimNextTask(db, { claimedBy: 'worker-2', taskKey: b.key });
    const idOfB = listLiveAgents(db).find((s) => s.key === b.key)!.agentSessionId;

    expect(() => reassign(db, a.key, idOfB)).toThrow(`${a.key} was not reassigned`);
    expect(listLiveAgents(db)).toHaveLength(2);
  });

  it('is refused when the session has ended while the task is still in progress', () => {
    const db = makeTestDb();
    const t = queued(db);
    claim(db, 'worker-1');
    const shown = liveId(db);
    endAgentSession(db, t.key);

    expect(() => reassign(db, t.key, shown)).toThrow(/is no longer current\.$/);
    expect(statusOf(db, t.key)).toBe('in_progress');
  });
});

describe('endAgentSession scoped to an execution', () => {
  const claim = (db: DB, claimedBy: string) => claimNextTask(db, { claimedBy })!.executionId;

  it('ends the live session when executionId matches, including after a block or an answered block with a reserved next execution', () => {
    const db = makeTestDb();
    const t = queued(db);
    const first = claim(db, 'worker-1');
    updateStatus(db, t.key, 'blocked', 'agent', undefined, null, 'which API?', first);
    answerBlock(db, t.key, { answer: 'the new one' });
    reserveExecution(db, t.key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'worker-2', startImmediately: true });
    expect(listLiveAgents(db).map((s) => s.label)).toEqual(['worker-1']);

    endAgentSession(db, t.key, undefined, first);
    expect(listLiveAgents(db)).toHaveLength(0);
  });

  it('does not end another execution live session, even with the same worker label', () => {
    const db = makeTestDb();
    const t = queued(db);
    const first = claim(db, 'worker-1');
    updateStatus(db, t.key, 'blocked', 'agent', undefined, null, 'which API?', first);
    answerBlock(db, t.key, { answer: 'the new one' });
    const second = claim(db, 'worker-1');
    expect(second).not.toBe(first);

    endAgentSession(db, t.key, undefined, first);
    expect(listLiveAgents(db).map((s) => s.label)).toEqual(['worker-1']);

    endAgentSession(db, t.key, undefined, second);
    expect(listLiveAgents(db)).toHaveLength(0);
  });

  it('does not end a session opened after requeue, submit, and request changes', () => {
    const db = makeTestDb();
    const t = queued(db);
    const first = claim(db, 'worker-1');
    updateStatus(db, t.key, 'queued', 'human');
    const second = claim(db, 'worker-2');
    submitResult(db, t.key, { summary: 'done', executionId: second });
    updateStatus(db, t.key, 'queued', 'human');
    const third = claim(db, 'worker-3');
    updateStatus(db, t.key, 'blocked', 'agent', undefined, null, 'question', third);
    answerBlock(db, t.key, { answer: 'answer' }); // claimed_at is now null while worker-3's session is still open

    endAgentSession(db, t.key, undefined, first);
    expect(listLiveAgents(db).map((s) => s.label)).toEqual(['worker-3']);
  });

  it('does not end a pre-migration session whose execution_id is null', () => {
    const db = makeTestDb();
    const t = queued(db);
    const first = claim(db, 'worker-1');
    db.prepare('UPDATE agent_session SET execution_id = NULL WHERE ended_at IS NULL').run();

    endAgentSession(db, t.key, undefined, first);
    expect(listLiveAgents(db)).toHaveLength(1);
  });

  it('records the new executionId when a repeated claim opens a new session after the prior execution settled', () => {
    const db = makeTestDb();
    const t = queued(db);
    const first = claim(db, 'worker-1');
    settleExecution(db, first, 'failed', new Date().toISOString());
    const second = claim(db, 'worker-1');
    expect(second).not.toBe(first);

    endAgentSession(db, t.key, undefined, first);
    expect(listLiveAgents(db)).toHaveLength(1);

    endAgentSession(db, t.key, undefined, second);
    expect(listLiveAgents(db)).toHaveLength(0);
  });

  it('retires a running worker execution on reviewRequestChanges so a later claim does not adopt it', () => {
    const db = makeTestDb();
    const t = queued(db);
    const reserved = reserveExecution(db, t.key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'worker-1', startImmediately: true })!;
    const first = claimNextTask(db, { taskKey: t.key, claimedBy: 'worker-1', executionId: reserved.id })!.executionId;
    updateStatus(db, t.key, 'in_review', 'agent', undefined, null, undefined, first);
    reviewRequestChanges(db, t.key, { feedback: 'needs changes' });

    const second = claimNextTask(db, { taskKey: t.key, claimedBy: 'worker-2' })!.executionId;
    expect(second).not.toBe(first);

    endAgentSession(db, t.key, undefined, first);
    expect(listLiveAgents(db).map((s) => s.label)).toEqual(['worker-2']);
  });
});
