import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCore, NotFoundError, openDb, runMigrations, type Core } from '@agentfactory/core';
import { Dispatcher } from '../src/dispatcher.js';
import type { DispatcherCore } from '../src/types.js';
import { makeConfig, makeDeps, makeFakeConsole, makeFakeSpawn, seedQueued } from './helpers.js';

// A task changes hands while a dispatcher is busy with its previous worker. The dispatcher has its own
// real core on a database file, and the workers and the person at the board share another real core on
// the same file. Only the agent processes, their transcript and the clock are fake.

const MINUTE = 60_000;
let dir: string;
let board: Core; // the workers and the person at the board
let opened: ReturnType<typeof openDb>[];
const open = (): Core => {
  const db = openDb(join(dir, 'board.db'));
  opened.push(db);
  runMigrations(db);
  return createCore(db);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'af-handover-'));
  opened = [];
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  board = open();
  board.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
});
afterEach(() => {
  vi.useRealTimers();
  for (const db of opened) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const pass = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);

/** A dispatcher process. `after` runs once, right after the dispatcher's first call of that operation. */
function dispatcher(after?: { op: keyof DispatcherCore; step: () => void }) {
  const real = open();
  let pending = after;
  const core = new Proxy(real, {
    get(target, op) {
      const call = target[op as keyof Core] as unknown;
      if (typeof call !== 'function' || op !== after?.op) return call;
      return (...args: unknown[]) => {
        const answer = call.apply(target, args);
        // the scan's own list, not the ones other parts of the tick read
        const counts = op !== 'listTasks' || (args[0] as { status?: string }).status === 'in_progress';
        if (pending && counts) { const { step } = pending; pending = undefined; step(); }
        return answer;
      };
    },
  });
  const { spawn, calls } = makeFakeSpawn();
  const deps = makeDeps(core, spawn, {
    now: () => Date.now(), console: makeFakeConsole(), findTranscript: () => '/t.jsonl', readFile: () => '{"type":"user"}\n',
  });
  return { d: new Dispatcher(makeConfig(), deps), calls };
}
/** The worker a dispatcher has just spawned claims its task, with the label and execution it was given. */
function claimSpawned({ calls }: ReturnType<typeof dispatcher>, key: string) {
  const env = calls.at(-1)!.req.env;
  const claimedBy = env['AGENTFACTORY_WORKER']!;
  const mine = board.getCurrentExecution(key)!.id;
  board.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy, executionId: mine });
  return { claimedBy, executionId: mine };
}
/** A person reassigns the task in the Live view, and another worker claims it. */
const handOver = (key: string, claimedBy: string) => {
  board.updateStatus(key, 'queued', 'human');
  board.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy });
};
const state = (key: string) => ({
  status: board.getTask(key).status, claimedBy: board.getTask(key).claimedBy, live: board.listLiveAgents().map((a) => a.label),
});

describe('a worker exits while its task goes to another worker', () => {
  const setup = async (during: boolean) => {
    const key = seedQueued(board, 'ws', 'T');
    const one = dispatcher(during ? { op: 'saveTranscript', step: () => handOver(key, 'bob') } : undefined);
    await one.d.tick();
    claimSpawned(one, key);
    if (!during) handOver(key, 'bob');
    await one.calls[0]!.child.exit(1);
    return { key, ...one };
  };

  it.each([['before the cleanup', false], ['during the cleanup', true]])('keeps the new worker claimed: %s', async (_, during) => {
    const { key } = await setup(during);
    expect(state(key)).toMatchObject({ status: 'in_progress', claimedBy: 'bob' });
    expect(board.getCurrentExecution(key)?.state).toBe('running');
  });

  it.each([['before the cleanup', false], ['during the cleanup', true]])('keeps the new worker in the Live view: %s', async (_, during) => {
    const { key } = await setup(during);
    expect(state(key).live).toEqual(['bob']);
  });

  it.each([['before the cleanup', false], ['during the cleanup', true]])('does not take the task from a new worker that keeps reporting progress: %s', async (_, during) => {
    const { key, d } = await setup(during);
    for (let minutes = 0; minutes < 130; minutes += 10) {
      pass(10);
      board.reportProgress(key, { message: `after ${minutes + 10} minutes` });
      await d.tick();
    }
    expect(state(key)).toMatchObject({ status: 'in_progress', claimedBy: 'bob' });
  });
});

describe('the scan for stale claims, and a stale task that goes to a new worker during it', () => {
  it.each([
    ['another worker, after the heartbeats are read', 'listLiveAgents', 'bob'],
    ['another worker, after the tasks are listed', 'listTasks', 'bob'],
    ['the same label, after the tasks are listed', 'listTasks', 'alice'],
    ['another worker, after the task is read again', 'getTask', 'bob'],
    ['another worker, after the execution is read', 'getCurrentExecution', 'bob'],
  ] as const)('does not release the new worker: %s', async (_, op, next) => {
    const key = seedQueued(board, 'ws', 'T');
    board.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: 'alice' });
    pass(180); // alice has been silent for longer than staleClaimMinutes
    const { d, calls } = dispatcher({ op, step: () => handOver(key, next) });
    await d.tick();
    expect(state(key)).toEqual({ status: 'in_progress', claimedBy: next, live: [next] });
    expect(calls).toHaveLength(0);
  });

  it('skips an in_progress row whose claimed_at is null even with a stale live session', async () => {
    const key = seedQueued(board, 'ws', 'UnclaimedInProgress');
    const first = board.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: 'alice' })!;
    board.updateStatus(key, 'blocked', 'agent', null, 'which API?', first.executionId);
    board.answerBlock(key, { answer: 'the new one' }); // clears claimed_at while alice's live session stays open
    const second = board.reserveExecution(key, {
      operation: 'worker:implementation', maxAttempts: 2, owner: 'worker-2', startImmediately: true,
    })!;
    board.updateStatus(key, 'in_progress', 'agent', null, undefined, second.id);
    expect(board.getTask(key)).toMatchObject({ status: 'in_progress', claimedAt: null });
    expect(board.listLiveAgents().map((a) => a.label)).toEqual(['alice']);

    pass(180); // alice's open session is now older than staleClaimMinutes
    const { d, calls } = dispatcher();
    await d.tick();
    expect(board.getTask(key)).toMatchObject({ status: 'in_progress', claimedAt: null, failure: null });
    expect(calls).toHaveLength(0);
  });
});

describe('two dispatchers, and a blocked task that is answered before its worker has exited', () => {
  // The answer starts a new round of attempts, so the second worker gets the label of the first.
  const setup = async () => {
    const key = seedQueued(board, 'ws', 'T');
    const one = dispatcher(), two = dispatcher();
    await one.d.tick();
    const first = claimSpawned(one, key);
    board.updateStatus(key, 'blocked', 'agent', null, 'which API?', first.executionId);
    board.answerBlock(key, { answer: 'the new one' });
    await two.d.tick();
    const second = claimSpawned(two, key);
    expect(second.claimedBy).toBe(first.claimedBy);
    await one.calls[0]!.child.exit(0);
    return { key, two, second };
  };

  it('keeps the second worker claimed and in the Live view when the first one exits', async () => {
    const { key, second } = await setup();
    expect(state(key)).toEqual({ status: 'in_progress', claimedBy: second.claimedBy, live: [second.claimedBy] });
  });

  it('does not stop the second worker at the session limit while it reports progress', async () => {
    const { key, two, second } = await setup();
    for (let minutes = 0; minutes < 70; minutes += 10) {
      pass(10);
      board.reportProgress(key, { message: 'working', executionId: second.executionId });
      await two.d.tick();
    }
    expect(two.calls[0]!.child.killed).toBe(false);
  });

  it('ends the blocked worker session on exit even when the next execution is reserved but not yet claimed', async () => {
    const key = seedQueued(board, 'ws', 'BlockedAnswered');
    const one = dispatcher(), two = dispatcher();
    await one.d.tick();
    const first = claimSpawned(one, key);
    board.updateStatus(key, 'blocked', 'agent', null, 'which API?', first.executionId);
    board.answerBlock(key, { answer: 'the new one' });
    await two.d.tick(); // reserves B's execution; B has not claimed yet
    expect(state(key)).toEqual({ status: 'queued', claimedBy: null, live: [first.claimedBy] });

    await one.calls[0]!.child.exit(0);
    expect(state(key)).toEqual({ status: 'queued', claimedBy: null, live: [] });
    expect(board.getCurrentExecution(key)?.state).toBe('running');
  });

  it('keeps a later worker session open after requeue, submit, request changes, and another claim when the first worker exits', async () => {
    const key = seedQueued(board, 'ws', 'RequestChanges');
    const one = dispatcher();
    await one.d.tick();
    claimSpawned(one, key);
    board.updateStatus(key, 'queued', 'human');
    const second = board.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: 'bob' })!;
    board.submitResult(key, { summary: 'first try', executionId: second.executionId });
    board.updateStatus(key, 'queued', 'human'); // request changes
    board.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: 'carol' });

    await one.calls[0]!.child.exit(0);
    expect(state(key)).toEqual({ status: 'in_progress', claimedBy: 'carol', live: ['carol'] });
  });

  it('keeps the second worker open session on an answered block when the first worker exits later', async () => {
    const key = seedQueued(board, 'ws', 'DoubleBlock');
    const one = dispatcher();
    await one.d.tick();
    const first = claimSpawned(one, key);
    board.updateStatus(key, 'blocked', 'agent', null, 'q1?', first.executionId);
    board.answerBlock(key, { answer: 'a1' });
    const second = board.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: 'bob' })!;
    board.updateStatus(key, 'blocked', 'agent', null, 'q2?', second.executionId);
    board.answerBlock(key, { answer: 'a2' });
    expect(state(key)).toEqual({ status: 'queued', claimedBy: null, live: ['bob'] });

    await one.calls[0]!.child.exit(0);
    expect(state(key)).toEqual({ status: 'queued', claimedBy: null, live: ['bob'] });
  });

  it('keeps B session open after A moves to in_review via updateStatus, request changes, B claims without an id, and A exits', async () => {
    const key = seedQueued(board, 'ws', 'ReviewRequestChanges');
    const one = dispatcher();
    await one.d.tick();
    const first = claimSpawned(one, key);
    board.updateStatus(key, 'in_review', 'agent', null, undefined, first.executionId);
    board.reviewRequestChanges(key, { feedback: 'please adjust' });
    const second = board.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: first.claimedBy })!;
    expect(second.executionId).not.toBe(first.executionId);

    await one.calls[0]!.child.exit(0);
    expect(state(key)).toEqual({ status: 'in_progress', claimedBy: first.claimedBy, live: [first.claimedBy] });
  });
});

describe('exiting without an execution fence or against an older board', () => {
  it('neither ends the session nor releases the claim when a worker claimed another task than predicted, and stale recovery costs one attempt total', async () => {
    const predicted = seedQueued(board, 'ws', 'Predicted');
    const actual = seedQueued(board, 'ws', 'Actual');
    const one = dispatcher();
    // Burn attempt 1 on predicted so the next spawn carries -a2 (predicted's attempt number, not actual's).
    await one.d.tick();
    claimSpawned(one, predicted);
    await one.calls[0]!.child.exit(1);

    await one.d.tick();
    const label = one.calls.at(-1)!.req.env['AGENTFACTORY_WORKER']!;
    expect(label).toContain('-a2');
    const dep = board.createTask({ title: 'Dep', spec: 's', acceptanceCriteria: 'a', workspace: 'ws' });
    board.addTaskDependency(predicted, dep.key);
    expect(board.claimNextTask({ workspace: 'ws', claimedBy: label })?.key).toBe(actual);

    await one.calls.at(-1)!.child.exit(1);
    expect(state(actual)).toEqual({ status: 'in_progress', claimedBy: label, live: [label] });
    expect(board.getRetryBudget(actual, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1, maxAttempts: 2 });

    // Stale-claim scan later releases actual: the single crash must still cost only 1 attempt total
    // (leaving 1 attempt remaining so a replacement worker is spawned, not skip-listed).
    pass(180);
    const two = dispatcher();
    await two.d.tick();
    expect(board.getTask(actual).failure).toMatchObject({ reason: 'stale', attempt: 1, maxAttempts: 2, skipListed: false });
    expect(two.calls).toHaveLength(1);
    expect(two.calls[0]!.req.env['AGENTFACTORY_WORKER']).toBe(`ws#${actual}-a2`);
    expect(board.getRetryBudget(actual, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 2, maxAttempts: 2 });
  });

  it('catches NotFoundError from an older board on fenced session end without charging an attempt or looping', async () => {
    const key = seedQueued(board, 'ws', 'OlderBoard');
    const real = open();
    let endCalls = 0;
    const olderBoard = new Proxy(real, {
      get(target, op) {
        if (op === 'endAgentSession') {
          return (_k: string, executionId?: string) => {
            endCalls += 1;
            if (executionId !== undefined) throw new NotFoundError('404');
            return target.endAgentSession(_k);
          };
        }
        const v = target[op as keyof Core] as unknown;
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig(), makeDeps(olderBoard, spawn, { now: () => Date.now(), console: log }));

    await d.tick();
    const env = calls[0]!.req.env;
    const firstExec = board.getCurrentExecution(key)!.id;
    board.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: env['AGENTFACTORY_WORKER']!, executionId: firstExec });
    handOver(key, 'bob');

    await calls[0]!.child.exit(1);
    expect(endCalls).toBe(1);
    expect(state(key)).toEqual({ status: 'in_progress', claimedBy: 'bob', live: ['bob'] });
    expect(log.warnings.some((w) => w.includes('will retry'))).toBe(false);

    // Next tick must not retry the reap or loop.
    await d.tick();
    expect(endCalls).toBe(1);
    expect(state(key)).toEqual({ status: 'in_progress', claimedBy: 'bob', live: ['bob'] });
  });
});
