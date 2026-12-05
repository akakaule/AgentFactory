import { describe, it, expect } from 'vitest';
import type { Core, TaskCheckoutCleanup } from '@agentfactory/core';
import { Dispatcher } from '../src/dispatcher.js';
import { makeCore, seedQueued, makeConfig, makeDeps, makeFakeSpawn, makeFakeConsole } from './helpers.js';

const SHA = 'a1b2c3d4'.repeat(5);
const REMOVED: TaskCheckoutCleanup = { worktree: 'removed', branch: 'deleted', headSha: SHA, uncommittedFiles: 2, error: null };
const NOTHING: TaskCheckoutCleanup = { worktree: 'absent', branch: 'absent', headSha: null, uncommittedFiles: 0, error: null };
const LOCKED: TaskCheckoutCleanup = { worktree: 'failed', branch: 'failed', headSha: SHA, uncommittedFiles: 0, error: 'could not remove the worktree: Permission denied' };

/** A task some worker claimed (so it has a branch) and a human then cancelled. */
function seedCancelled(core: Core, workspace: string, title: string): { key: string; branch: string } {
  const key = seedQueued(core, workspace, title);
  core.claimNextTask({ workspace, taskKey: key, claimedBy: 'someone' });
  const branch = core.getTask(key).branch!;
  core.updateStatus(key, 'cancelled', 'human');
  return { key, branch };
}

function fakeCleanup(result: TaskCheckoutCleanup | (() => TaskCheckoutCleanup) = REMOVED) {
  const calls: Array<{ repoPath: string; key: string; branch: string }> = [];
  const fn = async (repoPath: string, key: string, branch: string): Promise<TaskCheckoutCleanup> => {
    calls.push({ repoPath, key, branch });
    return typeof result === 'function' ? result() : result;
  };
  return { calls, fn };
}

const cleanupNotes = (core: Core, key: string): string[] =>
  core.getTask(key).activity.filter((a) => a.type === 'comment' && /cancel/i.test(a.body) && /worktree|branch/i.test(a.body)).map((a) => a.body);

describe('cancelled task checkout cleanup', () => {
  it('removes a cancelled task\'s worktree and branch once, and notes what was dropped', async () => {
    const core = makeCore();
    const { key, branch } = seedCancelled(core, 'ws', 'Dropped work');
    const cleanup = fakeCleanup();
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole(), cleanupCheckout: cleanup.fn, host: 'box-1' }));

    await d.tick();
    expect(cleanup.calls).toEqual([{ repoPath: '/repo/ws', key, branch }]);
    expect(calls).toHaveLength(0); // nothing is spawned for a cancelled task
    const notes = cleanupNotes(core, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(branch);
    expect(notes[0]).toContain(SHA);
    expect(notes[0]).toContain('2 uncommitted');
    expect(notes[0]).toContain('box-1');
    expect(core.getTask(key).status).toBe('cancelled');

    await d.tick();
    await d.tick();
    expect(cleanup.calls).toHaveLength(1);
    expect(cleanupNotes(core, key)).toHaveLength(1);
  });

  it('says nothing when there was nothing to remove', async () => {
    const core = makeCore();
    const { key } = seedCancelled(core, 'ws', 'Already clean');
    const cleanup = fakeCleanup(NOTHING);
    const d = new Dispatcher(makeConfig(), makeDeps(core, makeFakeSpawn().spawn, { console: makeFakeConsole(), cleanupCheckout: cleanup.fn }));

    await d.tick();
    await d.tick();
    expect(cleanup.calls).toHaveLength(1);
    expect(cleanupNotes(core, key)).toEqual([]);
  });

  it('cleans a cancelled task that was archived before the dispatcher got to it', async () => {
    const core = makeCore();
    const { key, branch } = seedCancelled(core, 'ws', 'Cancelled then archived');
    core.archiveTask(key);
    const cleanup = fakeCleanup(REMOVED);
    const d = new Dispatcher(makeConfig(), makeDeps(core, makeFakeSpawn().spawn, { console: makeFakeConsole(), cleanupCheckout: cleanup.fn }));

    await d.tick();
    await d.tick();
    expect(cleanup.calls).toEqual([{ repoPath: '/repo/ws', key, branch }]);
    expect(cleanupNotes(core, key)).toHaveLength(1);
  });

  it('cleans this machine\'s clone when the workspace has a path override', async () => {
    const core = makeCore();
    const { key, branch } = seedCancelled(core, 'ws', 'Remote clone');
    const cleanup = fakeCleanup();
    const local = process.platform === 'win32' ? 'D:\\clones\\ws' : '/clones/ws';
    const d = new Dispatcher(makeConfig({ repoPathOverrides: { ws: local } }),
      makeDeps(core, makeFakeSpawn().spawn, { console: makeFakeConsole(), cleanupCheckout: cleanup.fn }));

    await d.tick();
    expect(cleanup.calls).toEqual([{ repoPath: local, key, branch }]);
  });

  it('waits until the cancelled task\'s worker is gone', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Cancelled mid-flight');
    const cleanup = fakeCleanup();
    const { spawn, calls } = makeFakeSpawn();
    const killed: string[] = [];
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, {
      console: makeFakeConsole(), cleanupCheckout: cleanup.fn,
      terminateProcessTree: (_child, signal) => void killed.push(signal), // the process takes a while to die
    }));

    await d.tick();
    expect(calls).toHaveLength(1);
    const label = calls[0]!.req.env['AGENTFACTORY_WORKER']!;
    core.claimNextTask({ workspace: 'ws', claimedBy: label });
    core.updateStatus(key, 'cancelled', 'human');

    await d.tick();
    expect(killed).toEqual(['SIGKILL']);
    expect(cleanup.calls).toEqual([]); // its cwd is still in use

    await calls[0]!.child.exit(null, 'SIGKILL');
    await d.tick();
    expect(cleanup.calls.map((c) => c.key)).toEqual([key]);
  });

  it('cleans again when a reopened task is cancelled a second time', async () => {
    const core = makeCore();
    const { key } = seedCancelled(core, 'ws', 'Twice dropped');
    const cleanup = fakeCleanup();
    const { spawn } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole(), cleanupCheckout: cleanup.fn }));

    await d.tick();
    expect(cleanup.calls).toHaveLength(1);

    core.updateStatus(key, 'queued', 'human'); // reopened: the dispatcher starts a worker for it
    await d.tick();
    expect(cleanup.calls).toHaveLength(1);

    core.updateStatus(key, 'cancelled', 'human');
    await d.tick(); // stops that worker
    await d.tick();
    expect(cleanup.calls).toHaveLength(2);
  });

  it('skips tasks that never had a branch and workspaces it does not serve', async () => {
    const core = makeCore();
    core.createWorkspace({ name: 'other', repoPath: '/repo/other' });
    const backlog = core.createTask({ title: 'Never started', spec: 's', acceptanceCriteria: 'a', workspace: 'ws' });
    core.updateStatus(backlog.key, 'cancelled', 'human');
    seedCancelled(core, 'other', 'Someone else\'s');
    const cleanup = fakeCleanup();
    const d = new Dispatcher(makeConfig({ workspaces: ['ws'] }),
      makeDeps(core, makeFakeSpawn().spawn, { console: makeFakeConsole(), cleanupCheckout: cleanup.fn }));

    await d.tick();
    await d.tick();
    expect(cleanup.calls).toEqual([]);
  });

  it('retries a cleanup git refused, then reports it once and stops', async () => {
    const core = makeCore();
    const { key } = seedCancelled(core, 'ws', 'Locked files');
    const cleanup = fakeCleanup(LOCKED);
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig(), makeDeps(core, makeFakeSpawn().spawn, { console: log, cleanupCheckout: cleanup.fn }));

    for (let i = 0; i < 6; i++) await d.tick();

    expect(cleanup.calls).toHaveLength(3);
    const notes = cleanupNotes(core, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('Permission denied');
    expect(log.warnings.filter((w) => w.includes(key))).toHaveLength(1);
  });

  it('succeeds on a later try after a transient failure', async () => {
    const core = makeCore();
    const { key } = seedCancelled(core, 'ws', 'Briefly locked');
    let n = 0;
    const cleanup = fakeCleanup(() => (++n === 1 ? LOCKED : REMOVED));
    const d = new Dispatcher(makeConfig(), makeDeps(core, makeFakeSpawn().spawn, { console: makeFakeConsole(), cleanupCheckout: cleanup.fn }));

    for (let i = 0; i < 4; i++) await d.tick();

    expect(cleanup.calls).toHaveLength(2);
    const notes = cleanupNotes(core, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(SHA);
  });

  it('handles a bounded number of tasks per tick so a first sweep cannot stall spawning', async () => {
    const core = makeCore();
    for (let i = 0; i < 12; i++) seedCancelled(core, 'ws', `Old cancel ${i}`);
    const cleanup = fakeCleanup(NOTHING);
    const d = new Dispatcher(makeConfig(), makeDeps(core, makeFakeSpawn().spawn, { console: makeFakeConsole(), cleanupCheckout: cleanup.fn }));

    await d.tick();
    expect(cleanup.calls).toHaveLength(10);
    await d.tick();
    expect(cleanup.calls).toHaveLength(12);
    expect(new Set(cleanup.calls.map((c) => c.key)).size).toBe(12);
  });

  it('does nothing when turned off', async () => {
    const core = makeCore();
    seedCancelled(core, 'ws', 'Kept');
    const cleanup = fakeCleanup();
    const d = new Dispatcher(makeConfig({ cleanupCancelled: false }),
      makeDeps(core, makeFakeSpawn().spawn, { console: makeFakeConsole(), cleanupCheckout: cleanup.fn }));

    await d.tick();
    expect(cleanup.calls).toEqual([]);
  });
});
