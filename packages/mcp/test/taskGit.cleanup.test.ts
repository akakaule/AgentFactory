import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const coreHooks = vi.hoisted(() => ({ beforeClear: null as ((dir: string) => void) | null }));
vi.mock('@agentfactory/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agentfactory/core')>();
  return {
    ...actual,
    clearLinkResidue: (dir: string) => {
      coreHooks.beforeClear?.(dir);
      return actual.clearLinkResidue(dir);
    },
  };
});

import { makeClient, textOf } from './harness.js';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';
const clients: Array<Awaited<ReturnType<typeof makeClient>>['client']> = [];
const temps: string[] = [];
const children: ChildProcess[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function holdCwd(dir: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setTimeout(() => {}, 30000);'], {
    cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.stdout!.once('data', () => resolve());
  });
  return child;
}

afterEach(async () => {
  coreHooks.beforeClear = null;
  for (const child of children.splice(0)) {
    if (child.exitCode === null && !child.killed) {
      child.kill();
      await new Promise<void>((r) => child.once('exit', () => r()));
    }
  }
  for (const client of clients.splice(0)) await client.close();
  for (const dir of temps.splice(0)) {
    if (dirname(dir) !== realpathSync(tmpdir()) || !basename(dir).startsWith('af-task-cleanup-') || realpathSync(dir) !== dir) {
      throw new Error('Unexpected temporary fixture path');
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'af-task-cleanup-')));
  temps.push(base);
  const repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@localhost');
  mkdirSync(join(repo, 'packages', 'core'), { recursive: true });
  writeFileSync(join(repo, 'packages', 'core', 'index.js'), 'export const x = 1;\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'initial');
  const origin = join(base, 'origin.git');
  git(base, 'init', '--bare', origin);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-u', 'origin', 'main');
  const { core, client } = await makeClient({ defaultWorkspace: 'test', taskKey: 'AF-1', stage: 'implementation', workerLabel: 'worker' });
  clients.push(client);
  core.createWorkspace({ name: 'test', repoPath: repo });
  const task = core.createTask({ workspace: 'test', title: 'Cleanup links', spec: 's', acceptanceCriteria: 'a' });
  core.updateStatus(task.key, 'queued', 'human');
  await client.callTool({ name: 'get_next_task', arguments: {} });
  const call = (action: string, extra = {}) => client.callTool({ name: 'task_git', arguments: { action, ...extra } });
  const worktree = join(repo, '.worktrees', task.key);
  expect((await call('prepare')).isError).not.toBe(true);
  writeFileSync(join(worktree, 'change.txt'), 'task work\n');
  expect((await call('commit', { message: 'fix: task work' })).isError).not.toBe(true);
  expect((await call('push')).isError).not.toBe(true);
  return { base, repo, worktree, call };
}

describe('task_git cleanup link residue', { timeout: 180_000 }, () => {
  it('removes workspace links left by git worktree remove so next prepare leaves no preserved folder', async () => {
    const { worktree, call } = await fixture();
    const scope = join(worktree, 'node_modules', '@agentfactory');
    mkdirSync(scope, { recursive: true });
    symlinkSync(join(worktree, 'packages', 'core'), join(scope, 'core'), linkType);

    const cleaned = await call('cleanup');
    expect(cleaned.isError).not.toBe(true);
    expect(JSON.parse(textOf(cleaned)).note).toBeUndefined();
    expect(existsSync(worktree)).toBe(false);

    const reprepared = await call('prepare');
    expect(reprepared.isError).not.toBe(true);
    expect(JSON.parse(textOf(reprepared)).preservedPath).toBeUndefined();
  });

  it('removes a link to a living folder outside without touching its contents', async () => {
    const { base, worktree, call } = await fixture();
    const outside = join(base, 'outside-live');
    mkdirSync(outside);
    writeFileSync(join(outside, 'precious.txt'), 'do not touch');
    const scope = join(worktree, 'node_modules', '@agentfactory');
    mkdirSync(scope, { recursive: true });
    symlinkSync(outside, join(scope, 'live'), linkType);

    const cleaned = await call('cleanup');
    expect(cleaned.isError).not.toBe(true);
    expect(JSON.parse(textOf(cleaned)).note).toBeUndefined();
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(outside)).toBe(true);
    expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('do not touch');
  });

  it('keeps ok true and reports a note when a leftover file prevents removing the folder', async () => {
    const { worktree, call } = await fixture();
    const scope = join(worktree, 'node_modules', '@agentfactory');
    mkdirSync(scope, { recursive: true });
    symlinkSync(join(worktree, 'packages', 'core'), join(scope, 'core'), linkType);
    coreHooks.beforeClear = (dir) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'late-cache.txt'), 'keep me');
    };

    const cleaned = await call('cleanup');
    expect(cleaned.isError).not.toBe(true);
    const body = JSON.parse(textOf(cleaned));
    expect(body.ok).toBe(true);
    expect(body.note).toMatch(/unused folder stayed behind.*nothing needs to be done/i);
    expect(readFileSync(join(worktree, 'late-cache.txt'), 'utf8')).toBe('keep me');
  });

  it.skipIf(process.platform !== 'win32')('refuses cleanly and keeps the folder when it is in use on Windows', async () => {
    const { worktree, call } = await fixture();
    const scope = join(worktree, 'node_modules', '@agentfactory');
    mkdirSync(scope, { recursive: true });
    await holdCwd(scope);

    const cleaned = await call('cleanup');
    expect(cleaned.isError).toBe(true);
    expect(existsSync(scope)).toBe(true);
  });
});
