import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createTask } from '../src/ops/createTask.js';
import { createWorkspace } from '../src/ops/createWorkspace.js';
import { updateWorkspace } from '../src/ops/updateWorkspace.js';
import { updateTask } from '../src/ops/updateTask.js';
import { getTask } from '../src/ops/getTask.js';
import { listTasks } from '../src/ops/listTasks.js';
import { claimNextTask } from '../src/ops/claimNextTask.js';
import { reserveExecution } from '../src/ops/execution.js';
import { recordSupervisorHeartbeat } from '../src/ops/supervisorHeartbeat.js';
import { needsYou } from '../src/needsYou.js';
import { runMigrations } from '../src/migrate.js';
import { InvalidTransitionError } from '../src/errors.js';

type DB = ReturnType<typeof makeTestDb>;

function setup(): { db: DB; key: string } {
  const db = makeTestDb();
  createWorkspace(db, { name: 'nimbus', repoPath: 'c:\\Git\\NimBus' });
  const t = createTask(db, { title: 'Build it', spec: 'Spec', acceptanceCriteria: 'AC', workspace: 'nimbus' });
  db.prepare("UPDATE task SET status = 'queued' WHERE key = ?").run(t.key);
  return { db, key: t.key };
}

describe('worker host data', () => {
  it('adds the task and workspace columns idempotently', () => {
    const db = makeTestDb();
    const cols = (table: string) => (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols('task')).toContain('target_host');
    expect(cols('workspace')).toContain('target_host');
    expect(() => runMigrations(db)).not.toThrow();
  });

  it('reads the task override first, then the workspace default, else any host', () => {
    const { db, key } = setup();
    expect(getTask(db, key)).toMatchObject({ targetHost: null, workerHost: null });

    updateWorkspace(db, 'nimbus', { targetHost: 'agentvm01' });
    expect(getTask(db, key)).toMatchObject({ targetHost: null, workerHost: 'agentvm01' });

    updateTask(db, key, { targetHost: 'CTX-WS1' });
    expect(getTask(db, key)).toMatchObject({ targetHost: 'CTX-WS1', workerHost: 'CTX-WS1' });
    expect(listTasks(db, { status: 'queued' })[0]).toMatchObject({ targetHost: 'CTX-WS1', workerHost: 'CTX-WS1' });

    updateTask(db, key, { targetHost: null });
    expect(getTask(db, key).workerHost).toBe('agentvm01');
    updateWorkspace(db, 'nimbus', { targetHost: null });
    expect(getTask(db, key).workerHost).toBeNull();
  });

  it('sanitizes a host and treats a blank one as any host', () => {
    const { db, key } = setup();
    updateTask(db, key, { targetHost: '  my host!  ' });
    expect(getTask(db, key).targetHost).toBe('myhost');
    updateTask(db, key, { targetHost: '   ' });
    expect(getTask(db, key).targetHost).toBeNull();
    expect(updateWorkspace(db, 'nimbus', { targetHost: 'Agent VM' }).targetHost).toBe('AgentVM');
  });

  it('lets the host change while a task is running or in review, but not once done or cancelled', () => {
    const { db, key } = setup();
    db.prepare("UPDATE task SET status = 'in_progress' WHERE key = ?").run(key);
    expect(updateTask(db, key, { targetHost: 'a' }).targetHost).toBe('a');
    db.prepare("UPDATE task SET status = 'done' WHERE key = ?").run(key);
    expect(() => updateTask(db, key, { targetHost: 'b' })).toThrow(InvalidTransitionError);
  });
});

describe('worker host claims', () => {
  it('leaves a task targeted at another host in the queue and takes the next one', () => {
    const { db, key } = setup();
    const other = createTask(db, { title: 'Other', spec: 'S', acceptanceCriteria: 'A', workspace: 'nimbus' });
    db.prepare("UPDATE task SET status = 'queued' WHERE key = ?").run(other.key);
    updateTask(db, key, { targetHost: 'CTX-WS1' });

    expect(claimNextTask(db, { host: 'agentvm01' })?.key).toBe(other.key);
    expect(claimNextTask(db, { host: 'agentvm01' })).toBeNull();
    expect(claimNextTask(db, { host: 'ctx-ws1' })?.key).toBe(key); // host names match case-insensitively
  });

  it('never gives a targeted task to a claim that reports no host', () => {
    const { db, key } = setup();
    updateWorkspace(db, 'nimbus', { targetHost: 'CTX-WS1' });
    expect(claimNextTask(db)).toBeNull();
    expect(getTask(db, key).status).toBe('queued');
  });

  it('refuses a pinned claim from the wrong host', () => {
    const { db, key } = setup();
    updateTask(db, key, { targetHost: 'CTX-WS1' });
    expect(claimNextTask(db, { taskKey: key, host: 'agentvm01' })).toBeNull();
    expect(claimNextTask(db, { taskKey: key, host: 'CTX-WS1' })?.key).toBe(key);
  });

  it('refuses a dispatcher reservation from the wrong or a missing host without spending an attempt', () => {
    const { db, key } = setup();
    updateTask(db, key, { targetHost: 'CTX-WS1' });
    const reserve = (host?: string) => reserveExecution(db, key, { operation: 'dispatcher:implementation', maxAttempts: 2, ...(host ? { host } : {}) });
    expect(() => reserve('agentvm01')).toThrow(/runs on host CTX-WS1/);
    expect(() => reserve()).toThrow(InvalidTransitionError);
    const ok = reserve('ctx-ws1');
    expect(ok?.attempt).toBe(1);
  });

  it('refuses to claim a reserved execution on another host', () => {
    const { db, key } = setup();
    const exec = reserveExecution(db, key, { operation: 'dispatcher:implementation', maxAttempts: 2, host: 'agentvm01' })!;
    updateTask(db, key, { targetHost: 'CTX-WS1' }); // retargeted after the reservation
    expect(() => claimNextTask(db, { executionId: exec.id, host: 'agentvm01' })).toThrow(/runs on host CTX-WS1/);
  });

  it('does not apply to reviews', () => {
    const { db, key } = setup();
    updateTask(db, key, { targetHost: 'CTX-WS1' });
    db.prepare("UPDATE task SET status = 'in_review' WHERE key = ?").run(key);
    expect(reserveExecution(db, key, { operation: 'reviewer:implementation', maxAttempts: 2, host: 'agentvm01' })).not.toBeNull();
  });
});

describe('worker host hold', () => {
  const beat = (db: DB, over: Partial<Parameters<typeof recordSupervisorHeartbeat>[1]> = {}) =>
    recordSupervisorHeartbeat(db, { name: 'dispatcher-ws1', kind: 'dispatcher', workspaces: ['nimbus'], inFlight: 0, capacity: 2, pollSeconds: 5, host: 'CTX-WS1', ...over });

  it('is ready only while a healthy dispatcher on that host serves the workspace', () => {
    const { db, key } = setup();
    updateTask(db, key, { targetHost: 'ctx-ws1' });
    expect(getTask(db, key).hostHold).toEqual({ host: 'ctx-ws1', ready: false });

    beat(db, { kind: 'reviewer', name: 'reviewer-ws1' });
    beat(db, { name: 'dispatcher-other', workspaces: ['agentfactory'] });
    expect(listTasks(db, { status: 'queued' })[0]!.hostHold).toEqual({ host: 'ctx-ws1', ready: false });

    beat(db);
    expect(listTasks(db, { status: 'queued' })[0]!.hostHold).toEqual({ host: 'ctx-ws1', ready: true });
    expect(getTask(db, key).hostHold?.ready).toBe(true);
  });

  it('counts a dispatcher that serves every workspace and ignores a stale one', () => {
    const { db, key } = setup();
    updateTask(db, key, { targetHost: 'CTX-WS1' });
    recordSupervisorHeartbeat(db, { name: 'dispatcher-ws1', kind: 'dispatcher', workspaces: ['nimbus'], inFlight: 0, capacity: 2, pollSeconds: 5, host: 'CTX-WS1' },
      () => '2000-01-01T00:00:00.000Z');
    expect(getTask(db, key).hostHold?.ready).toBe(false);
    beat(db, { workspaces: [] }); // no workspace list reported: serves them all
    expect(getTask(db, key).hostHold?.ready).toBe(true);
  });

  it('is absent for untargeted tasks and outside the queue', () => {
    const { db, key } = setup();
    expect(getTask(db, key).hostHold).toBeNull();
    updateTask(db, key, { targetHost: 'CTX-WS1' });
    db.prepare("UPDATE task SET status = 'backlog' WHERE key = ?").run(key);
    expect(getTask(db, key).hostHold).toBeNull();
  });

  it('puts a task waiting on a host with no dispatcher on Needs you', () => {
    const { db, key } = setup();
    updateTask(db, key, { targetHost: 'CTX-WS1' });
    expect(needsYou(listTasks(db, {})).map((n) => [n.task.key, n.kind])).toEqual([[key, 'host']]);
    beat(db);
    expect(needsYou(listTasks(db, {}))).toEqual([]);
  });
});
