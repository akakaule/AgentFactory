/**
 * The cancelled-worktree cleanup end to end, with nothing faked but the worker process: a real board
 * database, a real origin, a real clone, and real task worktrees under `<clone>/.worktrees/<key>`.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Core } from '@agentfactory/core';
import { Dispatcher } from '../src/dispatcher.js';
import { makeCore, seedQueued, makeConfig, makeDeps, makeFakeSpawn, makeFakeConsole, type FakeConsole } from './helpers.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitFails = (cwd: string, ...args: string[]): void => {
  expect(() => git(cwd, ...args)).toThrow();
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort on Windows */ }
  }
});

interface Fixture { clone: string; core: Core; }

function setup(): Fixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-cancel-wt-')));
  roots.push(root);
  const clone = join(root, 'clone');
  git(root, 'init', '--bare', join(root, 'origin.git'));
  git(root, 'clone', join(root, 'origin.git'), clone);
  writeFileSync(join(clone, 'a.txt'), 'base\n');
  writeFileSync(join(clone, '.gitignore'), 'node_modules/\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-m', 'base');
  git(clone, 'push', 'origin', 'HEAD:main');
  git(clone, 'fetch', 'origin');
  return { clone, core: makeCore('ws', clone) };
}

/** A task with a worktree holding one commit on its own branch. `publish` pushes that branch. */
function taskWithWorktree(f: Fixture, title: string, opts: { publish?: boolean } = {}): { key: string; path: string; branch: string } {
  const key = seedQueued(f.core, 'ws', title);
  const branch = `feature/${key}-work`;
  const path = join(f.clone, '.worktrees', key);
  git(f.clone, 'worktree', 'add', '-b', branch, path, 'origin/main');
  writeFileSync(join(path, `${key}.txt`), `${key}\n`);
  git(path, 'add', '.');
  git(path, 'commit', '-m', `work on ${key}`);
  if (opts.publish ?? true) git(path, 'push', '-u', 'origin', branch);
  return { key, path, branch };
}

/** Leave the worktree mid-merge: staged files and a conflict. */
function startConflictingMerge(f: Fixture, path: string, key: string): void {
  const side = `side-${key}`;
  git(f.clone, 'branch', side, 'origin/main');
  const sidePath = join(f.clone, `side-${key}`);
  git(f.clone, 'worktree', 'add', sidePath, side);
  writeFileSync(join(sidePath, `${key}.txt`), 'theirs\n');
  writeFileSync(join(sidePath, 'staged.txt'), 'staged\n');
  git(sidePath, 'add', '.');
  git(sidePath, 'commit', '-m', 'side');
  git(f.clone, 'worktree', 'remove', sidePath);
  gitFails(path, 'merge', side);
  expect(existsSync(git(path, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'))).toBe(true);
}

const cancel = (f: Fixture, key: string): void => { f.core.updateStatus(key, 'cancelled', 'human'); };
const block = (f: Fixture, key: string): void => {
  f.core.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: 'a-worker' });
  f.core.updateStatus(key, 'blocked', 'agent', null, 'waiting on a human');
};
const removedLine = (key: string): string => `[dispatcher] ${key}: removed the worktree of the cancelled task`;
const mentioning = (c: FakeConsole, key: string): string[] =>
  [...c.logs, ...c.warnings, ...c.errors].filter((l) => l.includes(`${key}:`) || l.includes(`${key} `) || l.endsWith(key));
const samePath = (a: string, b: string): boolean => {
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
};
const isRegistered = (f: Fixture, path: string): boolean =>
  git(f.clone, 'worktree', 'list', '--porcelain')
    .split(/\r?\n/)
    .some((line) => line.startsWith('worktree ') && samePath(line.slice(9), path));
const mergeInProgress = (path: string): boolean => {
  try { git(path, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'); return true; } catch { return false; }
};

function dispatcher(f: Fixture, opts: { terminateProcessTree?: () => void } = {}) {
  const console = makeFakeConsole();
  const fake = makeFakeSpawn();
  const d = new Dispatcher(makeConfig(), makeDeps(f.core, fake.spawn, {
    console,
    ...(opts.terminateProcessTree ? { terminateProcessTree: opts.terminateProcessTree } : {}),
  }));
  return { d, console, spawnCalls: fake.calls };
}

describe('cancelled task worktree cleanup (real repository)', { timeout: 120_000 }, () => {
  it('removes a clean, published worktree and keeps the branch locally and on origin', async () => {
    const f = setup();
    const { key, path, branch } = taskWithWorktree(f, 'Clean published');
    const head = git(path, 'rev-parse', 'HEAD');
    cancel(f, key);
    const { d, console } = dispatcher(f);

    await d.tick();

    expect(existsSync(path)).toBe(false);
    expect(isRegistered(f, path)).toBe(false);
    expect(console.logs).toContain(removedLine(key));
    expect(git(f.clone, 'rev-parse', `refs/heads/${branch}`)).toBe(head);
    expect(git(f.clone, 'ls-remote', 'origin', `refs/heads/${branch}`)).toContain(head);
    expect(f.core.getTask(key).status).toBe('cancelled');
  });

  it('removes a worktree whose detached head is contained in the origin default branch', async () => {
    const f = setup();
    const key = seedQueued(f.core, 'ws', 'Detached on main');
    const path = join(f.clone, '.worktrees', key);
    git(f.clone, 'worktree', 'add', '--detach', path, 'origin/main');
    cancel(f, key);
    const { d, console } = dispatcher(f);

    await d.tick();

    expect(existsSync(path)).toBe(false);
    expect(console.logs).toContain(removedLine(key));
  });

  it('removes a worktree whose ignored files are the only leftovers', async () => {
    const f = setup();
    const { key, path } = taskWithWorktree(f, 'Ignored files');
    mkdirSync(join(path, 'node_modules'));
    writeFileSync(join(path, 'node_modules', 'x.js'), 'x\n');
    cancel(f, key);
    const { d, console } = dispatcher(f);

    await d.tick();

    expect(existsSync(path)).toBe(false);
    expect(console.logs).toContain(removedLine(key));
  });

  it('aborts an in-progress merge and removes the worktree when the head is published', async () => {
    const f = setup();
    const { key, path, branch } = taskWithWorktree(f, 'Mid-merge');
    const head = git(path, 'rev-parse', 'HEAD');
    startConflictingMerge(f, path, key);
    cancel(f, key);
    const { d, console } = dispatcher(f);

    await d.tick();

    expect(existsSync(path)).toBe(false);
    expect(isRegistered(f, path)).toBe(false);
    expect(console.logs).toContain(removedLine(key));
    expect(git(f.clone, 'rev-parse', `refs/heads/${branch}`)).toBe(head);
  });

  it('leaves a worktree with uncommitted changes or an unpublished head, logging each once per run', async () => {
    const f = setup();
    const modified = taskWithWorktree(f, 'Modified tracked file');
    writeFileSync(join(modified.path, `${modified.key}.txt`), 'changed\n');
    const untracked = taskWithWorktree(f, 'Untracked file');
    writeFileSync(join(untracked.path, 'scratch.txt'), 'never committed\n');
    const unpublished = taskWithWorktree(f, 'Never pushed', { publish: false });
    const unpublishedMerge = taskWithWorktree(f, 'Never pushed, mid-merge', { publish: false });
    startConflictingMerge(f, unpublishedMerge.path, unpublishedMerge.key);
    for (const t of [modified, untracked, unpublished, unpublishedMerge]) cancel(f, t.key);
    const { d, console } = dispatcher(f);

    await d.tick();

    for (const t of [modified, untracked, unpublished, unpublishedMerge]) {
      expect(existsSync(t.path)).toBe(true);
      expect(isRegistered(f, t.path)).toBe(true);
    }
    expect(readFileSync(join(modified.path, `${modified.key}.txt`), 'utf8')).toBe('changed\n');
    expect(readFileSync(join(untracked.path, 'scratch.txt'), 'utf8')).toBe('never committed\n');
    // the merge is aborted even though the unpublished worktree is then left
    expect(mergeInProgress(unpublishedMerge.path)).toBe(false);

    const expectOneLine = (t: { key: string; path: string }, reason: string) => {
      const lines = mentioning(console, t.key);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(t.path);
      expect(lines[0]).toContain(reason);
    };
    expectOneLine(modified, 'uncommitted changes');
    expectOneLine(untracked, 'uncommitted changes');
    expectOneLine(unpublished, 'head not published');
    expectOneLine(unpublishedMerge, 'head not published');

    for (let i = 2; i <= 21; i++) await d.tick(); // tick 21 runs the next pass
    expectOneLine(modified, 'uncommitted changes');
    expectOneLine(untracked, 'uncommitted changes');
    expectOneLine(unpublished, 'head not published');
    expectOneLine(unpublishedMerge, 'head not published');
    for (const t of [modified, untracked, unpublished, unpublishedMerge]) expect(existsSync(t.path)).toBe(true);
  });

  it('never touches a worktree whose task is not cancelled, nor entries that are not task worktrees', async () => {
    const f = setup();
    const queued = taskWithWorktree(f, 'Still queued');
    const queuedMerge = taskWithWorktree(f, 'Queued, mid-merge');
    startConflictingMerge(f, queuedMerge.path, queuedMerge.key);
    const blocked = taskWithWorktree(f, 'Blocked');
    block(f, blocked.key);
    const blockedMerge = taskWithWorktree(f, 'Blocked, mid-merge');
    startConflictingMerge(f, blockedMerge.path, blockedMerge.key);
    block(f, blockedMerge.key);
    const notAKey = join(f.clone, '.worktrees', 'notes');
    mkdirSync(notAKey);
    writeFileSync(join(notAKey, 'keep.txt'), 'keep\n');
    const unknown = join(f.clone, '.worktrees', 'AF-9999');
    git(f.clone, 'worktree', 'add', '--detach', unknown, 'origin/main');
    const { d, console } = dispatcher(f);

    await d.tick();

    for (const t of [queued, queuedMerge, blocked, blockedMerge]) {
      expect(existsSync(t.path)).toBe(true);
      expect(isRegistered(f, t.path)).toBe(true);
      expect(mentioning(console, t.key)).toEqual([]);
    }
    expect(mergeInProgress(queuedMerge.path)).toBe(true);
    expect(mergeInProgress(blockedMerge.path)).toBe(true);
    expect(readFileSync(join(notAKey, 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(isRegistered(f, unknown)).toBe(true);
    expect(mentioning(console, 'AF-9999')).toEqual([]);
  });

  it('leaves a cancelled task alone while this dispatcher still has a session for it', async () => {
    const f = setup();
    const { key, path } = taskWithWorktree(f, 'Worker still alive');
    startConflictingMerge(f, path, key);
    // a worker that will not die: the cancel path asks to terminate it and nothing happens
    const { d, spawnCalls } = dispatcher(f, { terminateProcessTree: () => {} });
    await d.tick(); // tick 1: spawns the worker for the queued task
    expect(spawnCalls).toHaveLength(1);
    cancel(f, key);

    for (let i = 2; i <= 21; i++) await d.tick(); // tick 21 runs a pass

    expect(existsSync(path)).toBe(true);
    expect(isRegistered(f, path)).toBe(true);
    expect(mergeInProgress(path)).toBe(true);
  });

  it('runs on the first tick and next on the 21st', async () => {
    const f = setup();
    const { key, path } = taskWithWorktree(f, 'Cancelled after the first pass');
    block(f, key);
    const { d, console } = dispatcher(f);

    await d.tick(); // tick 1: blocked, left alone
    cancel(f, key);
    for (let i = 2; i <= 20; i++) {
      await d.tick();
      expect(existsSync(path)).toBe(true);
    }
    await d.tick(); // tick 21
    expect(existsSync(path)).toBe(false);
    expect(console.logs).toContain(removedLine(key));
  });

  it('logs a git failure for one worktree and still removes the others and polls the queue', async () => {
    const f = setup();
    const locked = taskWithWorktree(f, 'Locked worktree');
    git(f.clone, 'worktree', 'lock', locked.path); // `git worktree remove` refuses a locked worktree
    const fine = taskWithWorktree(f, 'Removable');
    cancel(f, locked.key);
    cancel(f, fine.key);
    const queued = seedQueued(f.core, 'ws', 'Waiting in the queue');
    const { d, console, spawnCalls } = dispatcher(f);

    await d.safeTick();

    expect(existsSync(locked.path)).toBe(true);
    expect(console.warnings.some((w) => w.includes(locked.key))).toBe(true);
    expect(existsSync(fine.path)).toBe(false);
    expect(console.logs).toContain(removedLine(fine.key));
    expect(console.errors.filter((e) => e.includes('tick failed'))).toEqual([]);
    expect(spawnCalls).toHaveLength(1);
    expect(JSON.stringify(spawnCalls[0]!.req)).toContain(queued);
  });
});
