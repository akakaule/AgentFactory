import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSubmission, authConfigEnv } from '../src/git.js';
import { makeClient, textOf } from './harness.js';

const BRANCH = 'feature/AF-1-test';
const KEY = 'AF-1';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
const showRefHelp = spawnSync('git', ['show-ref', '-h'], { encoding: 'utf8' });
const HAS_SHOW_REF_EXISTS = `${showRefHelp.stdout ?? ''}${showRefHelp.stderr ?? ''}`.includes('--exists');

const temps: string[] = [];
function mkTemp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

/** A repo with one commit on main and a `${BRANCH}` branch checked out. */
function initRepo(): string {
  const dir = mkTemp('af-guard-');
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'commit', '--allow-empty', '-m', 'init');
  git(dir, 'checkout', '-b', BRANCH);
  git(dir, 'commit', '--allow-empty', '-m', 'work');
  return dir;
}

/** Add a bare origin and return its path. */
function addOrigin(repo: string): string {
  const bare = mkTemp('af-origin-');
  git(bare, 'init', '--bare', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', bare);
  return bare;
}

// Real git subprocesses (~0.5s each on Windows under antivirus); the 5s default is too tight
// once other git-heavy suites run alongside.
const GIT_SUITE = { timeout: 60_000 };

beforeEach(() => { temps.length = 0; });
afterEach(() => {
  for (const d of temps.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* worktree locks on Windows — best effort */ }
  }
});

describe('checkSubmission — passing states', GIT_SUITE, () => {
  it('accepts a fully-pushed branch with no surviving worktree', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'push', '-u', 'origin', BRANCH);
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(true);
  });
});

describe('checkSubmission — rejecting states', GIT_SUITE, () => {
  it('rejects a branch missing on origin with a push command', async () => {
    const repo = initRepo();
    addOrigin(repo); // branch never pushed
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain(`git push -u origin ${BRANCH}`);
  });

  it('rejects when local and origin heads differ, naming both short SHAs and advising fetch before push', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'push', '-u', 'origin', BRANCH);
    const remoteSha = git(repo, 'rev-parse', BRANCH).trim();
    git(repo, 'commit', '--allow-empty', '-m', 'newer, unpushed'); // local ahead of origin
    const localSha = git(repo, 'rev-parse', BRANCH).trim();
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('differ');
    expect(res.message).toContain(localSha.slice(0, 7));
    expect(res.message).toContain(remoteSha.slice(0, 7));
    expect(res.message).toContain('git fetch origin');
    expect(res.message).toContain('never force');
    expect(res.message).toContain(`git push origin ${BRANCH}`);
  });

  it('rejects a surviving .worktrees/<key> with a remove command', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'push', '-u', 'origin', BRANCH);
    // a worktree the worker forgot to remove
    git(repo, 'worktree', 'add', join(repo, '.worktrees', KEY), '-b', 'feature/AF-1-leftover');
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('git worktree remove');
    expect(res.message).toContain(`.worktrees/${KEY}`);
  });
});

describe('checkSubmission — origin variants', GIT_SUITE, () => {
  it('with no origin remote: enforces the worktree check, skips push checks', async () => {
    const repo = initRepo(); // no origin at all
    // clean (no worktree) → accepted even though nothing is pushed
    expect((await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY })).ok).toBe(true);

    // but a surviving worktree is still caught
    git(repo, 'worktree', 'add', join(repo, '.worktrees', KEY), '-b', 'feature/AF-1-leftover');
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('git worktree remove');
  });

  it('fails closed when origin is configured but unreachable', async () => {
    const repo = initRepo();
    git(repo, 'remote', 'add', 'origin', join(tmpdir(), 'af-does-not-exist-xyz.git'));
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message?.toLowerCase()).toContain('unreachable');
    // git's own reason rides along (redacted), so a 400/401 is distinguishable from a network outage
    expect(res.message).toContain('does not appear to be a git repository');
  });

  it('fails closed with a timeout when origin accepts the connection but never answers', async () => {
    const { createServer } = await import('node:net');
    const sockets: import('node:net').Socket[] = [];
    const server = createServer((s) => { sockets.push(s); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const repo = initRepo();
      git(repo, 'remote', 'add', 'origin', `http://127.0.0.1:${(server.address() as { port: number }).port}/repo.git`);
      const started = Date.now();
      const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY, remoteTimeoutMs: 1500 });
      expect(res.ok).toBe(false);
      expect(res.message).toContain('timed out');
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      for (const s of sockets) s.destroy();
      server.close();
    }
  });

  it('resets an inherited extraheader before adding the resolved PAT via GIT_CONFIG_* env vars (no -c argv)', () => {
    // The dispatcher injects the workspace PAT into the worker env as GIT_CONFIG_* http.<url>.extraheader;
    // the MCP server inherits it. Adding a second value makes git send two Authorization headers and
    // GitHub answers 400 "Duplicate header" — which the guard used to report as "unreachable".
    const auth = { provider: 'github' as const, remoteUrl: 'https://github.com/o/r.git', originUrl: 'https://github.com/o/r.git', configKey: 'http.https://github.com/o/r.git.extraheader', configValue: 'Authorization: Basic Zm9v==' };
    expect(authConfigEnv(auth, {})).toEqual({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://github.com/o/r.git.extraheader',
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'http.https://github.com/o/r.git.extraheader',
      GIT_CONFIG_VALUE_1: 'Authorization: Basic Zm9v==',
    });
    expect(authConfigEnv(auth, { GIT_CONFIG_COUNT: '1' })).toEqual({
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_1: 'http.https://github.com/o/r.git.extraheader',
      GIT_CONFIG_VALUE_1: '',
      GIT_CONFIG_KEY_2: 'http.https://github.com/o/r.git.extraheader',
      GIT_CONFIG_VALUE_2: 'Authorization: Basic Zm9v==',
    });
  });

  it('with auth, verifies against auth.remoteUrl (not the literal origin) + carries the extraheader', async () => {
    const repo = initRepo();
    addOrigin(repo); // origin A — the branch is NEVER pushed here
    const bareB = mkTemp('af-auth-origin-');
    git(bareB, 'init', '--bare', '-b', 'main');
    git(repo, 'push', bareB, BRANCH); // push the branch to B only (the managed-auth target)
    // a well-formed extraheader arg (base64 with '=' padding, to prove `-c name=value` splits on the first '=')
    const auth = { provider: 'azdo' as const, remoteUrl: bareB, configKey: 'http.x.extraheader', configValue: 'Authorization: Basic Zm9v==' };

    // Without auth: the check targets origin A (no branch) → blocked with the push command.
    expect((await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY })).ok).toBe(false);
    // With auth: the check targets auth.remoteUrl (B, which has the branch at the local sha) → accepted,
    // and git tolerates the injected `-c http.x.extraheader=...` (unused for a local transport).
    expect((await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY, auth })).ok).toBe(true);
  });
});

describe('checkSubmission — degradation (skips, never blocks)', GIT_SUITE, () => {
  it('skips a null branch (legacy claim)', async () => {
    const repo = initRepo();
    expect((await checkSubmission({ repoPath: repo, branch: null, key: KEY })).ok).toBe(true);
  });

  it('skips a relative repoPath', async () => {
    expect((await checkSubmission({ repoPath: '.', branch: BRANCH, key: KEY })).ok).toBe(true);
  });

  it('skips a missing repoPath', async () => {
    const missing = join(tmpdir(), 'af-absent-dir-zzz');
    expect((await checkSubmission({ repoPath: missing, branch: BRANCH, key: KEY })).ok).toBe(true);
  });

  it('skips a directory that is not a git repository', async () => {
    const dir = mkTemp('af-nongit-');
    expect((await checkSubmission({ repoPath: dir, branch: BRANCH, key: KEY })).ok).toBe(true);
  });
});

describe('submit_result tool — guardrail wiring (integration)', GIT_SUITE, () => {
  /** Repo with main + a reachable bare origin, but no feature branch yet. */
  function mainOnlyRepoWithOrigin(): string {
    const dir = mkTemp('af-int-');
    git(dir, 'init', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'commit', '--allow-empty', '-m', 'init');
    addOrigin(dir);
    return dir;
  }

  it('blocks submit until the branch is pushed, then accepts; task stays in_progress while blocked', async () => {
    const repo = mainOnlyRepoWithOrigin();
    const { client, core } = await makeClient();
    core.createWorkspace({ name: 'wt', repoPath: repo });
    const t = core.createTask({ title: 'Wire it up', spec: 's', acceptanceCriteria: 'a', workspace: 'wt' });
    core.updateStatus(t.key, 'queued', 'human');

    const claimed = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: { workspace: 'wt' } })));
    const branch: string = claimed.protocol.branch;

    // nothing pushed → blocked, task unchanged
    const blocked = await client.callTool({ name: 'submit_result', arguments: { key: t.key, summary: 'done', links: [] } });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toContain(`git push -u origin ${branch}`);
    expect(core.getTask(t.key).status).toBe('in_progress');

    // push the server-named branch → accepted, task advances
    git(repo, 'branch', branch);
    git(repo, 'push', '-u', 'origin', branch);
    const ok = await client.callTool({ name: 'submit_result', arguments: { key: t.key, summary: 'done', links: [] } });
    expect(ok.isError).toBeFalsy();
    expect(core.getTask(t.key).status).toBe('in_review');
  });

  it('doc-stage submits bypass the git guardrails entirely (nothing pushed, still accepted)', async () => {
    const repo = mainOnlyRepoWithOrigin(); // origin exists, nothing pushed — would block an implementation submit
    const { client, core } = await makeClient();
    core.createWorkspace({ name: 'wt', repoPath: repo });
    const t = core.createTask({ title: 'Doc task', spec: 'raw', stage: 'description', workspace: 'wt' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();

    const res = await client.callTool({
      name: 'submit_result',
      arguments: { key: t.key, summary: 'described', spec: 'polished', acceptanceCriteria: '- ok' },
    });
    expect(res.isError).toBeFalsy();
    expect(core.getTask(t.key).status).toBe('in_review');
  });
});

describe('checkSubmission — resolves the handed-over revision (AF-148)', GIT_SUITE, () => {
  it('returns the pushed head on origin and its merge-base with the default branch', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'push', 'origin', 'main');
    git(repo, 'push', '-u', 'origin', BRANCH);
    git(repo, 'fetch', 'origin');
    const head = git(repo, 'rev-parse', BRANCH).trim();
    const base = git(repo, 'rev-parse', 'main').trim();
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res).toMatchObject({ ok: true, revision: { headSha: head, baseSha: base, source: 'origin' } });
  });

  it('without an origin the revision is the local branch head', async () => {
    const repo = initRepo();
    const head = git(repo, 'rev-parse', BRANCH).trim();
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res).toMatchObject({ ok: true, revision: { headSha: head, source: 'local' } });
  });

  it('a skipped guard (no branch) resolves no revision', async () => {
    const res = await checkSubmission({ repoPath: '', branch: null, key: KEY });
    expect(res).toEqual({ ok: true });
  });

  it('does not falsely match a different remote branch that merely ends with the branch name', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'push', 'origin', 'main');
    // Push under a nested prefix `nested/<BRANCH>`, NOT `refs/heads/<BRANCH>`.
    git(repo, 'push', 'origin', `${BRANCH}:refs/heads/nested/${BRANCH}`);
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain(`branch ${BRANCH} is not on origin`);
  });
});

describe('checkSubmission — failed git probes refuse (fail closed)', GIT_SUITE, () => {
  it('refuses when git worktree list fails (a leftover worktree must not slip through)', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'push', '-u', 'origin', BRANCH);
    git(repo, 'worktree', 'add', join(repo, '.worktrees', KEY), '-b', 'feature/AF-1-leftover');
    // Invalid worktree-only config breaks `git worktree list` while git-dir, remote, ls-remote, and rev-parse still succeed.
    git(repo, 'config', 'worktree.guessRemote', 'notabool');
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('git worktree list');
    expect(res.message).toContain('worktree.guessremote');
    expect(res.message).toContain('submit_result');
  });

  it('refuses when git remote fails (push checks must not be skipped) and advises plain git remote', async () => {
    const repo = initRepo();
    addOrigin(repo); // branch is never pushed
    // Invalid remote-only config breaks `git remote` while git-dir and worktree list still succeed.
    git(repo, 'config', 'remote.origin.mirror', 'notabool');
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('git remote');
    expect(res.message).not.toContain('git remote -v');
    expect(res.message).toContain('remote.origin.mirror');
    expect(res.message).toContain('submit_result');
  });

  it('refuses when git rev-parse fails on the local branch (an older head on origin must not pass)', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'push', '-u', 'origin', BRANCH);
    git(repo, 'commit', '--allow-empty', '-m', 'newer, unpushed');
    git(repo, 'checkout', 'main');
    // Corrupt packed-refs breaks `git rev-parse` (exit 128) while git-dir, worktree list, remote, and ls-remote still succeed.
    writeFileSync(join(repo, '.git', 'packed-refs'), 'corrupt-line\n');
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('git rev-parse');
    expect(res.message).toContain('packed-refs');
    expect(res.message).toContain('submit_result');
  });

  it('refuses when the local branch ref is broken (exit 1 with warning on stderr)', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'push', '-u', 'origin', BRANCH);
    git(repo, 'checkout', 'main');
    writeFileSync(join(repo, '.git', 'refs', 'heads', ...BRANCH.split('/')), 'not-a-sha\n');
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('git rev-parse');
    expect(res.message).toContain('broken ref');
  });

  it('still accepts a branch deleted locally after push and cleanup (clean exit 1, empty stderr)', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'push', '-u', 'origin', BRANCH);
    const pushedSha = git(repo, 'rev-parse', BRANCH).trim();
    git(repo, 'checkout', 'main');
    git(repo, 'branch', '-D', BRANCH);
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res).toEqual({ ok: true, revision: { headSha: pushedSha, baseSha: null, source: 'origin' } });
  });

  it('accepts a branch deleted locally despite a harmless stderr warning when git has show-ref --exists, else refuses', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'push', '-u', 'origin', BRANCH);
    const pushedSha = git(repo, 'rev-parse', BRANCH).trim();
    git(repo, 'checkout', 'main');
    git(repo, 'branch', '-D', BRANCH);
    git(repo, 'config', 'core.fsync', 'bogus'); // emits `warning: ignoring unknown core.fsync component 'bogus'` on stderr
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    if (HAS_SHOW_REF_EXISTS) {
      expect(res).toEqual({ ok: true, revision: { headSha: pushedSha, baseSha: null, source: 'origin' } });
    } else {
      expect(res.ok).toBe(false);
      expect(res.message).toContain('git rev-parse');
      expect(res.message).toContain("ignoring unknown core.fsync component 'bogus'");
    }
  });

  it('refuses a repository with a corrupt config instead of skipping it as not a git repository', async () => {
    const repo = initRepo();
    addOrigin(repo); // branch never pushed
    writeFileSync(join(repo, '.git', 'config'), '[broken\n');
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('git rev-parse --git-dir');
    expect(res.message).toContain('bad config line');
    expect(res.message).toContain('submit_result');
  });

  it('refuses a repository whose .git/HEAD is missing instead of skipping it as not a git repository', async () => {
    const repo = initRepo();
    addOrigin(repo); // branch never pushed
    unlinkSync(join(repo, '.git', 'HEAD'));
    const res = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('git rev-parse --git-dir');
    expect(res.message).toContain('submit_result');
  });

  it('refuses a subfolder workspace when an ancestor repository has a broken .git/HEAD', async () => {
    const repo = initRepo();
    addOrigin(repo); // branch never pushed
    const sub = join(repo, 'packages', 'sub');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(repo, '.git', 'HEAD'), 'broken\n');
    const res = await checkSubmission({ repoPath: sub, branch: BRANCH, key: KEY });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('git rev-parse --git-dir');
    expect(res.message).toContain('submit_result');
  });

  it('redacts case-insensitive URL credentials and Bearer tokens from git stderr in refusal messages', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'config', 'remote.origin.mirror', 'HTTPS://user:top-secret-token@example.com/org/repo.git');
    const urlRes = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(urlRes.ok).toBe(false);
    expect(urlRes.message).toContain('HTTPS://[redacted]@example.com/org/repo.git');
    expect(urlRes.message).not.toContain('top-secret-token');

    git(repo, 'config', 'remote.origin.mirror', 'Bearer secret-bearer-tok');
    const bearerRes = await checkSubmission({ repoPath: repo, branch: BRANCH, key: KEY });
    expect(bearerRes.ok).toBe(false);
    expect(bearerRes.message).toContain('Bearer [redacted]');
    expect(bearerRes.message).not.toContain('secret-bearer-tok');
  });

  it('managed task_git worker: unequal SHAs advise task_git (not shell git fetch), then pass after push + cleanup', async () => {
    const repo = initRepo();
    addOrigin(repo);
    git(repo, 'checkout', 'main');
    git(repo, 'push', 'origin', 'main');
    const { client, core } = await makeClient({ defaultWorkspace: 'wt', workerLabel: 'w1', taskKey: 'AF-1', stage: 'implementation' });
    core.createWorkspace({ name: 'wt', repoPath: repo });
    const t = core.createTask({ title: 'Managed flow', spec: 's', acceptanceCriteria: 'a', workspace: 'wt' });
    core.updateStatus(t.key, 'queued', 'human');

    const claimed = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: { workspace: 'wt' } })));
    const branch: string = claimed.protocol.branch;
    const worktree: string = claimed.protocol.worktree;

    expect((await client.callTool({ name: 'task_git', arguments: { action: 'prepare' } })).isError).toBeFalsy();
    writeFileSync(join(worktree, 'work.txt'), 'one\n');
    expect((await client.callTool({ name: 'task_git', arguments: { action: 'commit', message: 'feat: one' } })).isError).toBeFalsy();
    expect((await client.callTool({ name: 'task_git', arguments: { action: 'push' } })).isError).toBeFalsy();
    const remoteSha = git(worktree, 'rev-parse', 'HEAD').trim();

    // Advance local branch ahead of origin so heads differ.
    writeFileSync(join(worktree, 'work.txt'), 'two\n');
    expect((await client.callTool({ name: 'task_git', arguments: { action: 'commit', message: 'feat: two' } })).isError).toBeFalsy();
    const localSha = git(worktree, 'rev-parse', 'HEAD').trim();

    const blocked = await client.callTool({ name: 'submit_result', arguments: { key: t.key, summary: 'done', links: [] } });
    expect(blocked.isError).toBe(true);
    const msg = textOf(blocked);
    expect(msg).toContain(branch);
    expect(msg).toContain('differ');
    expect(msg).toContain(localSha.slice(0, 7));
    expect(msg).toContain(remoteSha.slice(0, 7));
    expect(msg).toContain('task_git');
    expect(msg).toContain('never force');
    expect(msg).not.toContain('git fetch origin');

    expect((await client.callTool({ name: 'task_git', arguments: { action: 'push' } })).isError).toBeFalsy();
    expect((await client.callTool({ name: 'task_git', arguments: { action: 'cleanup' } })).isError).toBeFalsy();
    const ok = await client.callTool({ name: 'submit_result', arguments: { key: t.key, summary: 'done', links: [] } });
    expect(ok.isError).toBeFalsy();
    expect(core.getTask(t.key).status).toBe('in_review');
  });
});
