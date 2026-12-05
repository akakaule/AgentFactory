/**
 * Real-git proof of the re-claim setup commands for a task whose local checkout is gone — the
 * state a cancelled task is left in once its worktree and local branch were removed.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, execSync } from 'node:child_process';
import { mkdtempSync, rmSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildProtocol } from '../src/protocol.js';
import { resolveWorktreeBase } from '../src/git.js';

const IDENT = ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main'];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', [...IDENT, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const KEY = 'AF-5';
const BRANCH = 'feature/AF-5-a';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort on Windows */ }
  }
});

/** A clone of a bare origin with `main` pushed; the main checkout then moves to an unrelated local branch. */
function fixture(): { clone: string; mainHead: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-reclaim-')));
  roots.push(root);
  const clone = join(root, 'clone');
  git(root, 'init', '--bare', join(root, 'origin.git'));
  git(root, 'clone', join(root, 'origin.git'), clone);
  writeFileSync(join(clone, 'a.txt'), 'base\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-m', 'base');
  git(clone, 'push', 'origin', 'HEAD:main');
  git(clone, 'fetch', 'origin');
  const mainHead = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-b', 'someone/elses-work');
  writeFileSync(join(clone, 'a.txt'), 'unrelated\n');
  git(clone, 'commit', '-am', 'unrelated local work');
  return { clone, mainHead };
}

/** Run the git commands of a re-claim's setup in the repository, as a worker's shell would. */
async function runReclaimSetup(clone: string): Promise<string> {
  const base = (await resolveWorktreeBase(clone)) ?? undefined;
  const protocol = buildProtocol({ stage: 'implementation', repoPath: clone, key: KEY, branch: BRANCH, branchCreated: false, ...(base ? { base } : {}) });
  for (const command of protocol.setup.filter((c) => c.startsWith('git '))) execSync(command, { cwd: clone, stdio: 'pipe' });
  return join(clone, '.worktrees', KEY);
}

describe('re-claim setup after the local checkout was removed', () => {
  it('restores a pushed branch with its commits from origin', { timeout: 120_000 }, async () => {
    const { clone } = fixture();
    const first = join(clone, '.worktrees', KEY);
    git(clone, 'worktree', 'add', first, '-b', BRANCH, 'origin/main');
    writeFileSync(join(first, 'a.txt'), 'task work\n');
    git(first, 'commit', '-am', 'task work');
    git(first, 'push', '-u', 'origin', BRANCH);
    const pushed = git(first, 'rev-parse', 'HEAD');
    git(clone, 'worktree', 'remove', '--force', first);
    git(clone, 'branch', '-D', BRANCH);

    const worktree = await runReclaimSetup(clone);

    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(pushed);
    expect(git(worktree, 'branch', '--show-current')).toBe(BRANCH);
  });

  it('starts a branch that exists nowhere from the default branch, not from the main checkout', { timeout: 120_000 }, async () => {
    const { clone, mainHead } = fixture();

    const worktree = await runReclaimSetup(clone);

    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(mainHead);
    expect(git(worktree, 'branch', '--show-current')).toBe(BRANCH);
  });
});
