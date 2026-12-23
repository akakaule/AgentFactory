import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { initGitRepo, addBranchWithChange, cleanupRepo, gitIn } from './helpers/gitFixtures.js';

/** Each of these cases runs a dozen or more real git processes. */
const REAL_GIT = { timeout: 60_000 };

describe('GET /api/tasks/:key/diff', () => {
  let core: ReturnType<typeof openCore>;
  let app: ReturnType<typeof buildApp>;
  const dirs: string[] = [];
  const track = (dir: string) => { dirs.push(dir); return dir; };

  beforeEach(() => {
    core = openCore(':memory:');
    app = buildApp(core);
  });
  afterEach(() => { while (dirs.length) cleanupRepo(dirs.pop()!); });

  /** Task in the given workspace, driven to in_review with the given links. */
  const submittedTask = (workspace: string, links: { kind: 'branch' | 'pr'; label: string; url: string }[]) => {
    const task = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A', workspace });
    core.updateStatus(task.key, 'queued', 'human');
    core.claimNextTask({ workspace });
    core.submitResult(task.key, { summary: 'done', links });
    return task;
  };

  it('returns branch, baseRef and the merge-base diff', REAL_GIT, async () => {
    const dir = track(initGitRepo());
    addBranchWithChange(dir, 'task/AF-1', 'feature.txt', 'agent work\n');
    core.createWorkspace({ name: 'fix', repoPath: dir });
    const task = submittedTask('fix', [{ kind: 'branch', label: 'task/AF-1', url: 'http://example.com/b' }]);

    const res = await app.request(`/api/tasks/${task.key}/diff`);
    expect(res.status).toBe(200);
    const body = await res.json() as { branch: string; baseRef: string; diff: string; commits: number };
    expect(body.branch).toBe('task/AF-1');
    expect(body.baseRef).toBe('main');
    expect(body.diff).toContain('+agent work');
    expect(body.commits).toBe(1);
  });

  it('uses the last branch link when several were submitted', REAL_GIT, async () => {
    const dir = track(initGitRepo());
    addBranchWithChange(dir, 'task/AF-1', 'first.txt', 'first attempt\n');
    addBranchWithChange(dir, 'task/AF-1-v2', 'second.txt', 'second attempt\n');
    core.createWorkspace({ name: 'fix', repoPath: dir });
    const task = submittedTask('fix', [
      { kind: 'branch', label: 'task/AF-1', url: 'http://example.com/b1' },
      { kind: 'branch', label: 'task/AF-1-v2', url: 'http://example.com/b2' },
    ]);

    const body = await (await app.request(`/api/tasks/${task.key}/diff`)).json() as { branch: string; diff: string };
    expect(body.branch).toBe('task/AF-1-v2');
    expect(body.diff).toContain('second.txt');
    expect(body.diff).not.toContain('first.txt');
  });

  it('decorated branch label (annotation suffix) resolves the diff against the bare ref', REAL_GIT, async () => {
    const dir = track(initGitRepo());
    addBranchWithChange(dir, 'task/AF-1', 'feature.txt', 'agent work\n');
    core.createWorkspace({ name: 'fix', repoPath: dir });
    const label = 'task/AF-1 (PR 4703 source — conflict fix pushed here)';
    const task = submittedTask('fix', [{ kind: 'branch', label, url: 'http://example.com/b' }]);

    const res = await app.request(`/api/tasks/${task.key}/diff`);
    expect(res.status).toBe(200);
    const body = await res.json() as { branch: string; diff: string };
    expect(body.branch).toBe(label);            // the UI still shows the full decorated label
    expect(body.diff).toContain('+agent work'); // …but the diff resolved against the clean ref
  });

  it('unknown task → 404 JSON', async () => {
    const res = await app.request('/api/tasks/AF-9999/diff');
    expect(res.status).toBe(404);
    expect((await res.json() as { message: string }).message).toMatch(/AF-9999/);
  });

  it('task without a branch link → 404 JSON', REAL_GIT, async () => {
    const dir = track(initGitRepo());
    core.createWorkspace({ name: 'fix', repoPath: dir });
    const task = submittedTask('fix', [{ kind: 'pr', label: 'PR #1', url: 'http://example.com/pr/1' }]);

    const res = await app.request(`/api/tasks/${task.key}/diff`);
    expect(res.status).toBe(404);
    expect((await res.json() as { message: string }).message).toMatch(/branch link/);
  });

  it('branch link whose branch is gone → 404', REAL_GIT, async () => {
    const dir = track(initGitRepo());
    core.createWorkspace({ name: 'fix', repoPath: dir });
    const task = submittedTask('fix', [{ kind: 'branch', label: 'task/AF-gone', url: 'http://example.com/b' }]);

    expect((await app.request(`/api/tasks/${task.key}/diff`)).status).toBe(404);
  });

  /** A repo whose `origin` (a local bare repo) holds `branch`, pushed and then deleted locally —
   *  what a worker leaves behind once it pushed and removed its worktree + branch. */
  const pushedAndDeletedLocally = (branch: string) => {
    const dir = track(initGitRepo());
    const origin = track(mkdtempSync(join(tmpdir(), 'af-origin-')));
    gitIn(origin, 'init', '--bare', '-b', 'main');
    gitIn(dir, 'remote', 'add', 'origin', origin);
    gitIn(dir, 'push', '-q', 'origin', 'main');
    addBranchWithChange(dir, branch, 'feature.txt', 'pushed work\n');
    gitIn(dir, 'push', '-q', 'origin', branch);
    gitIn(dir, 'branch', '-D', branch);
    return dir;
  };

  it('a pushed branch whose local copy is gone diffs from origin', REAL_GIT, async () => {
    const dir = pushedAndDeletedLocally('feature/AF-9-pushed');
    core.createWorkspace({ name: 'pushed', repoPath: dir });
    const task = submittedTask('pushed', [{ kind: 'branch', label: 'feature/AF-9-pushed', url: 'http://example.com/b' }]);

    const res = await app.request(`/api/tasks/${task.key}/diff`);
    expect(res.status).toBe(200);
    const body = await res.json() as { branch: string; diff: string };
    expect(body.branch).toBe('feature/AF-9-pushed');
    expect(body.diff).toContain('+pushed work');
  });

  it('fetches the branch from origin when not even the remote-tracking ref is here', REAL_GIT, async () => {
    const dir = pushedAndDeletedLocally('feature/AF-10-fetched');
    gitIn(dir, 'update-ref', '-d', 'refs/remotes/origin/feature/AF-10-fetched');
    core.createWorkspace({ name: 'fetched', repoPath: dir });
    const task = submittedTask('fetched', [{ kind: 'branch', label: 'feature/AF-10-fetched', url: 'http://example.com/b' }]);

    const res = await app.request(`/api/tasks/${task.key}/diff`);
    expect(res.status).toBe(200);
    expect((await res.json() as { diff: string }).diff).toContain('+pushed work');
  });

  it('a branch gone locally and on origin is still a 404', REAL_GIT, async () => {
    const dir = pushedAndDeletedLocally('feature/AF-11-other');
    core.createWorkspace({ name: 'gone', repoPath: dir });
    const task = submittedTask('gone', [{ kind: 'branch', label: 'feature/AF-11-missing', url: 'http://example.com/b' }]);

    const res = await app.request(`/api/tasks/${task.key}/diff`);
    expect(res.status).toBe(404);
    expect((await res.json() as { message: string }).message).toMatch(/feature\/AF-11-missing/);
  });

  it('workspace repoPath that is not a git repo → 422', async () => {
    const dir = track(mkdtempSync(join(tmpdir(), 'af-norepo-')));
    core.createWorkspace({ name: 'fix', repoPath: dir });
    const task = submittedTask('fix', [{ kind: 'branch', label: 'task/AF-1', url: 'http://example.com/b' }]);

    const res = await app.request(`/api/tasks/${task.key}/diff`);
    expect(res.status).toBe(422);
    expect((await res.json() as { message: string }).message).toMatch(/not a git repository/);
  });

  it('hostile branch label → 400, never reaches git', REAL_GIT, async () => {
    const dir = track(initGitRepo());
    core.createWorkspace({ name: 'fix', repoPath: dir });
    const task = submittedTask('fix', [{ kind: 'branch', label: '--output=evil', url: 'http://example.com/b' }]);

    expect((await app.request(`/api/tasks/${task.key}/diff`)).status).toBe(400);
  });
});
