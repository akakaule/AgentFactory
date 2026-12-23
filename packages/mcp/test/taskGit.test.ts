import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { makeClient, textOf } from './harness.js';
import { classifyDiffCheck, formatLeftoverMarkers } from '../src/tools/taskGit.js';

const clients: Array<Awaited<ReturnType<typeof makeClient>>['client']> = [];
const repos: string[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const repo of repos.splice(0)) {
    if (dirname(repo) !== realpathSync(tmpdir()) || !basename(repo).startsWith('af-task-git-') || realpathSync(repo) !== repo) throw new Error('Unexpected temporary fixture path');
    // Windows refuses while a git process of the case, or a virus scanner, still has a file open.
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
async function fixture() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'af-task-git-')));
  repos.push(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@localhost');
  git(repo, 'commit', '--allow-empty', '-m', 'initial');
  const origin = join(repo, 'origin.git');
  git(repo, 'init', '--bare', origin);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-u', 'origin', 'main');
  const { core, client } = await makeClient({ defaultWorkspace: 'test', taskKey: 'AF-1', stage: 'implementation', workerLabel: 'worker' });
  clients.push(client);
  core.createWorkspace({ name: 'test', repoPath: repo });
  const task = core.createTask({ workspace: 'test', title: 'Git lifecycle', spec: 's', acceptanceCriteria: 'a' });
  core.updateStatus(task.key, 'queued', 'human');
  const claim = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
  const call = (action: string, extra = {}) => client.callTool({ name: 'task_git', arguments: { action, ...extra } });
  return { repo, origin, core, client, claim, call, worktree: join(repo, '.worktrees', task.key) };
}

// Real git subprocesses: on Windows with antivirus scanning temp dirs each call costs ~0.5s,
// so the longer lifecycle cases take 30-80s alone and more under full-suite load.
describe('task-scoped Git lifecycle', { timeout: 180_000 }, () => {
  it('inspects preserved changes and refuses a dirty merge', async () => {
    const { call, worktree } = await fixture();
    await call('prepare');
    writeFileSync(join(worktree, 'unknown.txt'), 'preserve me');
    const status = JSON.parse(textOf(await call('status')));
    expect(status.files).toContainEqual({ status: '??', path: 'unknown.txt' });
    expect(JSON.parse(textOf(await call('log'))).commits).not.toHaveLength(0);
    expect(JSON.parse(textOf(await call('diff'))).untracked).toContain('unknown.txt');
    expect((await call('merge_default')).isError).toBe(true);
    expect(readFileSync(join(worktree, 'unknown.txt'), 'utf8')).toBe('preserve me');
  });

  it('returns conflicts, resumes an interrupted merge, and publishes without force', async () => {
    const { repo, origin, call, worktree, core } = await fixture();
    writeFileSync(join(repo, 'shared.txt'), 'base\n');
    git(repo, 'add', 'shared.txt'); git(repo, 'commit', '-m', 'base'); git(repo, 'push');
    await call('prepare');
    writeFileSync(join(worktree, 'shared.txt'), 'task\n');
    await call('commit', { message: 'feat: task change' });
    await call('push');
    writeFileSync(join(repo, 'shared.txt'), 'main\n');
    git(repo, 'add', 'shared.txt'); git(repo, 'commit', '-m', 'main change'); git(repo, 'push');
    const merged = JSON.parse(textOf(await call('merge_default')));
    expect(merged.mergeState).toBe('conflicts');
    expect(merged.conflicts).toEqual(['shared.txt']);
    expect((await call('continue_merge', { message: 'merge: main' })).isError).toBe(true);
    expect((await call('push')).isError).toBe(true);
    expect((await call('cleanup')).isError).toBe(true);
    expect((await call('commit', { message: 'fix: bypass' })).isError).toBe(true);
    expect((await call('prepare')).isError).not.toBe(true);
    expect(JSON.parse(textOf(await call('status'))).mergeHead).toBe(merged.targetSha);
    writeFileSync(join(worktree, 'shared.txt'), 'resolved\n');
    expect((await call('continue_merge', { message: 'merge: reconcile main' })).isError).not.toBe(true);
    expect(git(worktree, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
    expect((await call('push')).isError).not.toBe(true);
    expect(git(origin, 'rev-parse', core.getTask('AF-1').branch!)).toBe(git(worktree, 'rev-parse', 'HEAD'));
    core.updateStatus('AF-1', 'blocked', 'agent');
    for (const action of ['status', 'diff', 'log', 'merge_default', 'continue_merge']) expect((await call(action)).isError).toBe(true);
  });

  /** A published task branch whose merge_default conflicts on shared.txt; returns the pre-merge HEAD. */
  async function conflictingMerge(f: Awaited<ReturnType<typeof fixture>>) {
    const { repo, call, worktree } = f;
    writeFileSync(join(repo, 'shared.txt'), 'base\n');
    git(repo, 'add', 'shared.txt'); git(repo, 'commit', '-m', 'base'); git(repo, 'push');
    await call('prepare');
    writeFileSync(join(worktree, 'shared.txt'), 'task\n');
    await call('commit', { message: 'feat: task change' });
    await call('push');
    writeFileSync(join(repo, 'shared.txt'), 'main\n');
    git(repo, 'add', 'shared.txt'); git(repo, 'commit', '-m', 'main change'); git(repo, 'push');
    const before = git(worktree, 'rev-parse', 'HEAD');
    expect(JSON.parse(textOf(await call('merge_default'))).mergeState).toBe('conflicts');
    return before;
  }
  const mergeHeadPath = (worktree: string) => resolve(worktree, git(worktree, 'rev-parse', '--git-path', 'MERGE_HEAD'));

  it('aborts a conflicting merge back to the pre-merge HEAD', async () => {
    const f = await fixture();
    const before = await conflictingMerge(f);
    const result = await f.call('abort_merge');
    expect(result.isError).not.toBe(true);
    const payload = JSON.parse(textOf(result));
    expect(payload).toMatchObject({ action: 'abort_merge', ok: true, mergeState: 'aborted' });
    expect(git(f.worktree, 'rev-parse', 'HEAD')).toBe(before);
    expect(existsSync(mergeHeadPath(f.worktree))).toBe(false);
    const status = JSON.parse(textOf(await f.call('status')));
    expect(status.mergeHead).toBeNull();
    expect(status.files).toEqual([]);
    expect(status.conflicts).toEqual([]);
  });

  it('refuses abort_merge with no merge in progress', async () => {
    const { call, worktree } = await fixture();
    await call('prepare');
    writeFileSync(join(worktree, 'keep.txt'), 'untouched');
    const before = git(worktree, 'rev-parse', 'HEAD');
    const result = await call('abort_merge');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('No merge is in progress; inspect status before aborting.');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(before);
    expect(readFileSync(join(worktree, 'keep.txt'), 'utf8')).toBe('untouched');
  });

  it('cleans up a published worktree after abort_merge', async () => {
    const f = await fixture();
    await conflictingMerge(f);
    expect((await f.call('abort_merge')).isError).not.toBe(true);
    expect((await f.call('cleanup')).isError).not.toBe(true);
    expect(existsSync(f.worktree)).toBe(false);
  });

  it('refuses abort_merge after the claim is lost and keeps the merge open', async () => {
    const f = await fixture();
    await conflictingMerge(f);
    f.core.updateStatus('AF-1', 'blocked', 'agent');
    expect((await f.call('abort_merge')).isError).toBe(true);
    expect(existsSync(mergeHeadPath(f.worktree))).toBe(true);
  }, 90_000);

  it('advertises abort_merge next to continue_merge', async () => {
    const { client } = await fixture();
    const tool = (await client.listTools()).tools.find(t => t.name === 'task_git')!;
    const action = (tool.inputSchema.properties as Record<string, { enum?: string[] }>)['action'];
    expect(action?.enum).toContain('abort_merge');
    expect(tool.description).toMatch(/continue_merge[^.]*abort_merge/);
  });

  it('merges a clean default-branch update idempotently', async () => {
    const { repo, call, worktree } = await fixture();
    await call('prepare');
    writeFileSync(join(repo, 'new.txt'), 'main update');
    git(repo, 'add', 'new.txt'); git(repo, 'commit', '-m', 'main update'); git(repo, 'push');
    expect(JSON.parse(textOf(await call('merge_default'))).mergeState).toBe('merged');
    const head = git(worktree, 'rev-parse', 'HEAD');
    expect((await call('merge_default')).isError).not.toBe(true);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(worktree, 'new.txt'), 'utf8')).toBe('main update');
  });
  it('routes the pinned worker protocol through task_git', async () => {
    const { claim } = await fixture();
    expect(claim.protocol.setup.join('\n')).toContain('task_git');
    expect(claim.protocol.finish.join('\n')).toContain('task_git');
    expect(claim.protocol.setup.join('\n')).not.toContain('git worktree add');
  });

  it('prepares a missing persisted branch, commits only its worktree, publishes and removes it', async () => {
    const { repo, origin, worktree, call, core } = await fixture();
    const branch = core.getTask('AF-1').branch!;
    writeFileSync(join(repo, 'root-dirty.txt'), 'preserve root work');
    expect((await call('prepare')).isError).not.toBe(true);
    expect((await call('prepare')).isError).not.toBe(true); // retry preserves work
    writeFileSync(join(worktree, 'change.txt'), 'task change');
    writeFileSync(join(worktree, '.gitignore'), 'node_modules/\n');
    mkdirSync(join(worktree, 'node_modules'));
    writeFileSync(join(worktree, 'node_modules', 'cache.txt'), 'ignored build artifact');
    expect((await call('cleanup')).isError).toBe(true);
    expect((await call('commit', { message: 'fix: task change' })).isError).not.toBe(true);
    expect(git(worktree, 'ls-tree', '--name-only', 'HEAD').split(/\r?\n/)).toEqual(['.gitignore', 'change.txt']);
    expect((await call('cleanup')).isError).toBe(true); // unpublished commits survive
    expect((await call('push')).isError).not.toBe(true);
    expect(git(origin, 'rev-parse', branch)).toBe(git(worktree, 'rev-parse', 'HEAD'));
    expect((await call('cleanup')).isError).not.toBe(true);
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(join(repo, 'root-dirty.txt'))).toBe(true);
    expect(git(repo, 'branch', '--show-current')).toBe('main');
    // A fresh clone/retry may have only the published ref; preserve its commits.
    const published = git(origin, 'rev-parse', branch);
    git(repo, 'branch', '-D', branch);
    expect((await call('prepare')).isError).not.toBe(true);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(published);
  });

  it('rejects a lost claim and a worktree switched to another branch', async () => {
    const { core, call, worktree } = await fixture();
    expect((await call('prepare')).isError).not.toBe(true);
    git(worktree, 'checkout', '-b', 'other');
    expect((await call('prepare')).isError).toBe(true);
    expect((await call('commit', { message: 'bad commit' })).isError).toBe(true);
    expect((await call('cleanup')).isError).toBe(true);
    core.updateStatus('AF-1', 'blocked', 'agent');
    expect((await call('prepare')).isError).toBe(true);
    core.updateStatus('AF-1', 'queued', 'human');
    core.claimNextTask({ workspace: 'test', claimedBy: 'different-worker' });
    expect((await call('prepare')).isError).toBe(true);
  });

  it('recreates a cleaned worktree on its published branch while preserving leftover files', async () => {
    const { call, worktree, core } = await fixture();
    expect((await call('prepare')).isError).not.toBe(true);
    writeFileSync(join(worktree, 'change.txt'), 'submitted work');
    expect((await call('commit', { message: 'fix: submitted work' })).isError).not.toBe(true);
    const submitted = git(worktree, 'rev-parse', 'HEAD');
    expect((await call('push')).isError).not.toBe(true);
    expect((await call('cleanup')).isError).not.toBe(true);
    mkdirSync(join(worktree, 'node_modules'), { recursive: true });
    writeFileSync(join(worktree, 'node_modules', 'cache.txt'), 'late cache write');
    writeFileSync(join(worktree, 'notes.txt'), 'preserve unknown files too');
    const result = await call('prepare');
    expect(result.isError).not.toBe(true);
    const restored = JSON.parse(textOf(result));
    expect(dirname(restored.preservedPath)).toBe(dirname(worktree));
    expect(readFileSync(join(restored.preservedPath, 'notes.txt'), 'utf8')).toBe('preserve unknown files too');
    expect(readFileSync(join(restored.preservedPath, 'node_modules', 'cache.txt'), 'utf8')).toBe('late cache write');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(submitted);
    expect(git(worktree, 'branch', '--show-current')).toBe(core.getTask('AF-1').branch);
    expect((await call('prepare')).isError).not.toBe(true);
  });

  it('refuses to relocate a registered worktree whose Git marker is missing', async () => {
    const { call, worktree } = await fixture();
    expect((await call('prepare')).isError).not.toBe(true);
    rmSync(join(worktree, '.git'));
    writeFileSync(join(worktree, 'notes.txt'), 'keep in place');
    expect((await call('prepare')).isError).toBe(true);
    expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('keep in place');
  });

  it('refuses a worktree parent redirected outside its assigned location', async () => {
    const { repo, call } = await fixture();
    const outside = join(repo, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(repo, '.worktrees'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = await call('prepare');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('symlink or junction');
    expect(existsSync(join(outside, 'AF-1'))).toBe(false);
  });

  /** conflictingMerge, with the default branch also bringing whitespace findings in files the task never touched. */
  async function conflictWithIncomingWhitespace(f: Awaited<ReturnType<typeof fixture>>) {
    const { repo, call, worktree } = f;
    writeFileSync(join(repo, 'shared.txt'), 'base\n');
    git(repo, 'add', 'shared.txt'); git(repo, 'commit', '-m', 'base'); git(repo, 'push');
    await call('prepare');
    writeFileSync(join(worktree, 'shared.txt'), 'task\n');
    await call('commit', { message: 'feat: task change' });
    await call('push');
    writeFileSync(join(repo, 'shared.txt'), 'main\n');
    writeFileSync(join(repo, 'ws.txt'), 'trailing  \n');
    writeFileSync(join(repo, 'eof.txt'), 'text\n\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'main change'); git(repo, 'push');
    const before = git(worktree, 'rev-parse', 'HEAD');
    const merged = JSON.parse(textOf(await call('merge_default')));
    expect(merged.mergeState).toBe('conflicts');
    return { before, targetSha: merged.targetSha as string };
  }

  it('continue_merge tolerates whitespace findings the default branch brings in', async () => {
    const f = await fixture();
    await conflictWithIncomingWhitespace(f);
    writeFileSync(join(f.worktree, 'shared.txt'), 'resolved\n');
    const result = await f.call('continue_merge', { message: 'merge: reconcile main' });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(JSON.parse(textOf(result)).mergeState).toBe('merged');
    expect(git(f.worktree, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
  }, 90_000);

  it('continue_merge refuses a leftover marker in an unstaged resolution and names it', async () => {
    const f = await fixture();
    const { before, targetSha } = await conflictWithIncomingWhitespace(f);
    writeFileSync(join(f.worktree, 'shared.txt'), 'resolved\n<<<<<<< HEAD\n');
    const result = await f.call('continue_merge', { message: 'merge: reconcile main' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('leftover conflict marker');
    expect(textOf(result)).toContain('shared.txt:2');
    expect(git(f.worktree, 'rev-parse', 'HEAD')).toBe(before);
    expect(JSON.parse(textOf(await f.call('status'))).mergeHead).toBe(targetSha);
    writeFileSync(join(f.worktree, 'shared.txt'), 'resolved\n');
    expect((await f.call('continue_merge', { message: 'merge: reconcile main' })).isError).not.toBe(true);
    expect(git(f.worktree, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
  }, 90_000);

  it('continue_merge refuses a leftover marker the worker staged by hand', async () => {
    const f = await fixture();
    const { before, targetSha } = await conflictWithIncomingWhitespace(f);
    writeFileSync(join(f.worktree, 'shared.txt'), 'resolved\n<<<<<<< HEAD\n');
    git(f.worktree, 'add', 'shared.txt');
    const result = await f.call('continue_merge', { message: 'merge: reconcile main' });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain('leftover conflict marker');
    expect(text).toContain('shared.txt:2');
    expect(text).not.toContain('ws.txt');
    expect(text).not.toContain('eof.txt');
    expect(git(f.worktree, 'rev-parse', 'HEAD')).toBe(before);
    expect(JSON.parse(textOf(await f.call('status'))).mergeHead).toBe(targetSha);
  }, 90_000);

  it('continue_merge lists at most 20 leftover markers and counts the rest', async () => {
    const f = await fixture();
    await conflictingMerge(f);
    writeFileSync(join(f.worktree, 'shared.txt'), Array.from({ length: 25 }, () => '<<<<<<< HEAD\n').join(''));
    const result = await f.call('continue_merge', { message: 'merge: reconcile main' });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    const listed = text.match(/^shared\.txt:\d+$/gm);
    expect(listed).toEqual(Array.from({ length: 20 }, (_, i) => `shared.txt:${i + 1}`));
    expect(text).toContain('and 5 more');
  }, 90_000);

  describe.skipIf(process.platform === 'win32')('with a failing check command', () => {
    // Resolved lazily: vitest runs a skipped describe's body at collection time, and Windows may lack `sh`.
    let realGit: string | undefined;
    let savedPath: string | undefined;
    afterEach(() => { if (savedPath !== undefined) { process.env['PATH'] = savedPath; savedPath = undefined; } });
    /** Put a `git` on PATH that runs `onCheck` for any `--check` call and the real git otherwise. */
    function stubCheck(repo: string, onCheck: string) {
      realGit ??= execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const dir = join(repo, '.stub-bin');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'git'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "--check" ]; then\n${onCheck}\nfi; done\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
      savedPath = process.env['PATH'];
      process.env['PATH'] = `${dir}:${savedPath ?? ''}`;
    }
    async function expectRefused(f: Awaited<ReturnType<typeof fixture>>, before: string, targetSha: string) {
      const result = await f.call('continue_merge', { message: 'merge: reconcile main' });
      expect(result.isError).toBe(true);
      if (savedPath !== undefined) { process.env['PATH'] = savedPath; savedPath = undefined; }
      expect(git(f.worktree, 'rev-parse', 'HEAD')).toBe(before);
      expect(JSON.parse(textOf(await f.call('status'))).mergeHead).toBe(targetSha);
      return textOf(result);
    }

    it('fails with git\'s stderr when the check exits with another code', async () => {
      const f = await fixture();
      const { before, targetSha } = await conflictWithIncomingWhitespace(f);
      writeFileSync(join(f.worktree, 'shared.txt'), 'resolved\n');
      stubCheck(f.repo, 'echo "fatal: stub index file corrupt" >&2; exit 128');
      expect(await expectRefused(f, before, targetSha)).toContain('fatal: stub index file corrupt');
    }, 90_000);

    it('fails, with the process error, when a check dies after printing whitespace findings', async () => {
      const f = await fixture();
      const { before, targetSha } = await conflictWithIncomingWhitespace(f);
      writeFileSync(join(f.worktree, 'shared.txt'), 'resolved\n');
      stubCheck(f.repo, 'printf "ws.txt:1: trailing whitespace.\\n+trailing  \\n"; kill -KILL $$');
      const text = await expectRefused(f, before, targetSha);
      expect(text).toContain('Command failed');
      expect(text).not.toContain('leftover conflict marker');
    }, 90_000);
  });

  it('does not expose Git mutations to an unpinned server or planning worker', async () => {
    for (const opts of [{}, { defaultWorkspace: 'test', taskKey: 'AF-1', workerLabel: 'worker', stage: 'plan' as const }]) {
      const { client } = await makeClient(opts);
      clients.push(client);
      expect((await client.listTools()).tools.map(t => t.name)).not.toContain('task_git');
    }
  });
});

describe('classifyDiffCheck', () => {
  const ws = 'ws.txt:1: trailing whitespace.\n+trailing  \n';
  const marker = 'shared.txt:2: leftover conflict marker\n+<<<<<<< HEAD\n';
  const ended = (over: Record<string, unknown>) => Object.assign(new Error('Command failed: git diff --check'), { code: 2, signal: null, killed: false, stdout: '', stderr: '' }, over);

  it('passes a clean exit and whitespace-only findings', () => {
    expect(classifyDiffCheck(null)).toEqual({ status: 'pass' });
    expect(classifyDiffCheck(ended({ stdout: ws + 'eof.txt:2: new blank line at EOF.\n' }))).toEqual({ status: 'pass' });
  });

  it('collects marker locations in git order', () => {
    expect(classifyDiffCheck(ended({ stdout: marker + ws + 'a b.txt:7: leftover conflict marker\n' })))
      .toEqual({ status: 'markers', locations: ['shared.txt:2', 'a b.txt:7'] });
  });

  it('treats every other ending as a command failure, whatever is on stdout', () => {
    for (const over of [
      { code: 128, stderr: 'fatal: bad index\n', stdout: ws },
      { code: null, signal: 'SIGKILL', stdout: ws },
      { code: 2, signal: 'SIGTERM', killed: true, stdout: ws },
      { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: 'stdout maxBuffer length exceeded', stdout: ws },
      { code: 'ENOENT', message: 'spawn git ENOENT' },
      { code: 2, stdout: '' },
      { code: 2, stdout: '+only content\n' },
    ]) expect(classifyDiffCheck(ended(over)).status).toBe('failed');
  });

  it('reports stderr, falling back to the process error message', () => {
    expect(classifyDiffCheck(ended({ code: 128, stderr: 'fatal: bad index\n' }))).toEqual({ status: 'failed', detail: 'fatal: bad index\n' });
    expect(classifyDiffCheck(ended({ code: 'ENOENT', message: 'spawn git ENOENT' }))).toEqual({ status: 'failed', detail: 'spawn git ENOENT' });
    expect(classifyDiffCheck(ended({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: 'stdout maxBuffer length exceeded', stdout: ws })))
      .toEqual({ status: 'failed', detail: 'stdout maxBuffer length exceeded' });
  });

  it('formats at most 20 locations and counts the rest', () => {
    const text = formatLeftoverMarkers(Array.from({ length: 25 }, (_, i) => `f.txt:${i + 1}`));
    expect(text).toContain('leftover conflict marker');
    expect(text.match(/^f\.txt:\d+$/gm)).toHaveLength(20);
    expect(text).toMatch(/and 5 more/);
    expect(formatLeftoverMarkers(['f.txt:1'])).not.toMatch(/more/);
  });
});
