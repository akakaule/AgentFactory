/**
 * The cancel cleanup end to end, with nothing faked but the worker process: a real board database,
 * a real clone with the task's worktree and branch, and core's real `removeTaskCheckout`.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTaskCheckout } from '@agentfactory/core';
import { Dispatcher } from '../src/dispatcher.js';
import { makeCore, seedQueued, makeConfig, makeDeps, makeFakeSpawn, makeFakeConsole } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort on Windows */ }
  }
});

describe('cancel cleanup against a real repository', () => {
  it('removes the cancelled task\'s worktree and branch, keeps origin, and notes it on the task', { timeout: 120_000 }, async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-cancel-')));
    roots.push(root);
    const clone = join(root, 'clone');
    git(root, 'init', '--bare', join(root, 'origin.git'));
    git(root, 'clone', join(root, 'origin.git'), clone);
    writeFileSync(join(clone, 'a.txt'), 'base\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '-m', 'base');
    git(clone, 'push', 'origin', 'HEAD:main');

    // A worker claimed the task, pushed one commit, then left more work uncommitted.
    const core = makeCore('ws', clone);
    const key = seedQueued(core, 'ws', 'Abandoned halfway');
    core.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: 'a-worker' });
    const branch = core.getTask(key).branch!;
    const worktree = join(clone, '.worktrees', key);
    git(clone, 'worktree', 'add', worktree, '-b', branch);
    writeFileSync(join(worktree, 'a.txt'), 'pushed work\n');
    git(worktree, 'commit', '-am', 'pushed work');
    git(worktree, 'push', '-u', 'origin', branch);
    const pushed = git(worktree, 'rev-parse', 'HEAD');
    writeFileSync(join(worktree, 'scratch.txt'), 'never committed\n');

    core.updateStatus(key, 'cancelled', 'human');
    const d = new Dispatcher(makeConfig(), makeDeps(core, makeFakeSpawn().spawn, { console: makeFakeConsole(), cleanupCheckout: removeTaskCheckout, host: 'box-1' }));
    await d.tick();

    expect(existsSync(worktree)).toBe(false);
    expect(git(clone, 'branch', '--list', branch)).toBe('');
    expect(git(clone, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`)).toContain(pushed);
    const task = core.getTask(key);
    expect(task.status).toBe('cancelled');
    const note = task.activity.find((a) => a.type === 'comment' && a.body.startsWith('Cleanup after cancel'));
    expect(note?.body).toContain(pushed);
    expect(note?.body).toContain('1 uncommitted file discarded');
  });
});
