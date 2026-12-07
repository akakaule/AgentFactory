import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTaskCheckout } from '../src/git.js';
import { ValidationError } from '../src/errors.js';

// Throwaway clones with a local bare origin — no network, no user repository.
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const KEY = 'AF-7';
const BRANCH = 'feature/AF-7-thing';
const roots: string[] = [];

/** A clone with one pushed base commit, and (unless `bare`) the task's worktree on its branch with one commit. */
function fixture(opts: { worktree?: boolean } = {}): { root: string; clone: string; origin: string; worktree: string; head: string | null } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-checkout-')));
  roots.push(root);
  const origin = join(root, 'origin.git');
  const clone = join(root, 'clone');
  git(root, 'init', '--bare', origin);
  git(root, 'clone', origin, clone);
  writeFileSync(join(clone, 'a.txt'), 'one\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-m', 'base');
  git(clone, 'push', 'origin', 'HEAD:main');
  const worktree = join(clone, '.worktrees', KEY);
  let head: string | null = null;
  if (opts.worktree !== false) {
    git(clone, 'worktree', 'add', worktree, '-b', BRANCH);
    writeFileSync(join(worktree, 'a.txt'), 'two\n');
    git(worktree, 'commit', '-am', 'work');
    head = git(worktree, 'rev-parse', 'HEAD');
  }
  return { root, clone, origin, worktree, head };
}

const hasBranch = (repo: string, branch: string): boolean => {
  try { git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`); return true; } catch { return false; }
};

afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort on Windows */ }
  }
});

describe('removeTaskCheckout', () => {
  it('removes a dirty worktree and its unpushed branch, reporting the head and what was discarded', { timeout: 60_000 }, async () => {
    const f = fixture();
    writeFileSync(join(f.worktree, 'a.txt'), 'uncommitted\n');
    writeFileSync(join(f.worktree, 'new.txt'), 'untracked\n');

    const result = await removeTaskCheckout(f.clone, KEY, BRANCH);

    expect(result).toEqual({ worktree: 'removed', branch: 'deleted', headSha: f.head, uncommittedFiles: 2, error: null });
    expect(existsSync(f.worktree)).toBe(false);
    expect(hasBranch(f.clone, BRANCH)).toBe(false);
    expect(git(f.clone, 'worktree', 'list', '--porcelain')).not.toContain('.worktrees');
  });

  it('leaves the branch on origin alone', { timeout: 60_000 }, async () => {
    const f = fixture();
    git(f.worktree, 'push', 'origin', BRANCH);

    await removeTaskCheckout(f.clone, KEY, BRANCH);

    expect(git(f.clone, 'ls-remote', '--heads', 'origin', `refs/heads/${BRANCH}`)).toContain(f.head!);
    expect(hasBranch(f.clone, BRANCH)).toBe(false);
  });

  it('is a no-op when neither the worktree nor the branch exists', { timeout: 60_000 }, async () => {
    const f = fixture({ worktree: false });
    expect(await removeTaskCheckout(f.clone, KEY, BRANCH))
      .toEqual({ worktree: 'absent', branch: 'absent', headSha: null, uncommittedFiles: 0, error: null });
  });

  it('deletes the branch when the worktree was already removed', { timeout: 60_000 }, async () => {
    const f = fixture();
    git(f.clone, 'worktree', 'remove', f.worktree);

    expect(await removeTaskCheckout(f.clone, KEY, BRANCH))
      .toEqual({ worktree: 'absent', branch: 'deleted', headSha: f.head, uncommittedFiles: 0, error: null });
  });

  it('prunes a registration whose directory was deleted by hand, then deletes the branch', { timeout: 60_000 }, async () => {
    const f = fixture();
    rmSync(f.worktree, { recursive: true, force: true });

    const result = await removeTaskCheckout(f.clone, KEY, BRANCH);

    expect(result).toMatchObject({ worktree: 'absent', branch: 'deleted', error: null });
    expect(git(f.clone, 'worktree', 'list', '--porcelain')).not.toContain('.worktrees');
  });

  it('refuses a branch that is not this task\'s feature branch, and touches nothing', { timeout: 60_000 }, async () => {
    const f = fixture();
    git(f.clone, 'branch', 'teammate/pr-head');

    await expect(removeTaskCheckout(f.clone, KEY, 'teammate/pr-head')).rejects.toBeInstanceOf(ValidationError);
    await expect(removeTaskCheckout(f.clone, KEY, 'feature/AF-70-other')).rejects.toBeInstanceOf(ValidationError);
    await expect(removeTaskCheckout(f.clone, '../AF-7', BRANCH)).rejects.toBeInstanceOf(ValidationError);
    expect(hasBranch(f.clone, 'teammate/pr-head')).toBe(true);
    expect(existsSync(f.worktree)).toBe(true);
    expect(hasBranch(f.clone, BRANCH)).toBe(true);
  });

  it('reports, and does not force, a branch that is checked out in the main checkout', { timeout: 60_000 }, async () => {
    const f = fixture({ worktree: false });
    git(f.clone, 'checkout', '-b', BRANCH);
    const head = git(f.clone, 'rev-parse', 'HEAD');

    const result = await removeTaskCheckout(f.clone, KEY, BRANCH);

    expect(result).toMatchObject({ worktree: 'absent', branch: 'failed', headSha: head });
    expect(result.error).toMatch(/branch/i);
    expect(hasBranch(f.clone, BRANCH)).toBe(true);
  });

  it('leaves a directory that is not a registered worktree in place', { timeout: 60_000 }, async () => {
    const f = fixture({ worktree: false });
    mkdirSync(f.worktree, { recursive: true });
    writeFileSync(join(f.worktree, 'notes.txt'), 'someone put this here\n');

    const result = await removeTaskCheckout(f.clone, KEY, BRANCH);

    expect(result).toMatchObject({ worktree: 'skipped', branch: 'absent' });
    expect(result.error).toMatch(/not a registered worktree/i);
    expect(existsSync(join(f.worktree, 'notes.txt'))).toBe(true);
  });

  it('does not delete through a link that points outside the worktree', { timeout: 60_000 }, async () => {
    const f = fixture();
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'must survive\n');
    // A junction on Windows (no privilege needed), a directory symlink elsewhere.
    symlinkSync(outside, join(f.worktree, 'linked'), 'junction');

    const result = await removeTaskCheckout(f.clone, KEY, BRANCH);

    expect(result.worktree).toBe('removed');
    expect(existsSync(f.worktree)).toBe(false);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  });
});
