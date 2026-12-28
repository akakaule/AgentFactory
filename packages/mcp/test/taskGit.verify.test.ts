import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import type { Core, GitAuth, RecordBaseCheckInput, RecordVerificationInput } from '@agentfactory/core';
import { makeClient, textOf } from './harness.js';
import { makeOwnedDir, removeAbandoned, runOnBase } from '../src/baseCheck.js';
import { StreamRedactor } from '../src/verify.js';
import { sanitizeVerifyEnv, verifyEnvForCommand, verifySecrets } from '../src/tools/taskGit.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const configValue = `Authorization: Basic ${Buffer.from('x-access-token:pat-123').toString('base64')}`;
const auth: GitAuth = { provider: 'github', remoteUrl: 'https://github.com/o/r.git', originUrl: 'https://github.com/o/r.git',
  configKey: 'http.https://github.com/o/r.git.extraheader', configValue };

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** One claimed task with a prepared worktree. The verify command is re-read on every call, so
 *  cases share a fixture and swap the command; each real repo + claim costs seconds on Windows. */
async function fixture(verifyTimeoutMs?: number) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'af-task-verify-')));
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@localhost');
  git(repo, 'commit', '--allow-empty', '-m', 'initial');
  const origin = join(repo, 'origin.git');
  git(repo, 'init', '--bare', origin);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-u', 'origin', 'main');
  const record = vi.fn<(key: string, input: RecordVerificationInput) => void>();
  const baseRecord = vi.fn<(key: string, input: RecordBaseCheckInput) => void>();
  const state: { reject: Error | null; rejectBase: Error | null; oldBoard: boolean } = { reject: null, rejectBase: null, oldBoard: false };
  const { core, client } = await makeClient(
    { defaultWorkspace: 'test', taskKey: 'AF-1', stage: 'implementation', workerLabel: 'worker',
      ...(verifyTimeoutMs !== undefined ? { verifyTimeoutMs } : {}) },
    (real: Core) => ({
      ...real,
      resolveGitAuth: () => auth,
      recordVerification: async (key: string, input: RecordVerificationInput) => {
        record(key, input);
        if (state.reject) throw state.reject;
        const stored = real.recordVerification(key, input);
        if (state.oldBoard) delete (stored as { base?: unknown }).base;
        return stored;
      },
      recordBaseCheck: async (key: string, input: RecordBaseCheckInput) => {
        baseRecord(key, input);
        if (state.rejectBase) throw state.rejectBase;
        return real.recordBaseCheck(key, input);
      },
    }),
  );
  core.createWorkspace({ name: 'test', repoPath: repo });
  const task = core.createTask({ workspace: 'test', title: 'Verify', spec: 's', acceptanceCriteria: 'a' });
  core.updateStatus(task.key, 'queued', 'human');
  const claim = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
  const call = (action: string) => client.callTool({ name: 'task_git', arguments: { action } });
  expect((await call('prepare')).isError).not.toBe(true);
  const verify = async (command: string) => {
    core.updateWorkspace('test', { verifyCommand: command });
    record.mockClear();
    const res = await call('verify');
    return { res, body: JSON.parse(textOf(res)) as Record<string, any> };
  };
  const dispose = async () => {
    await client.close();
    if (dirname(repo) !== realpathSync(tmpdir()) || !basename(repo).startsWith('af-task-verify-') || realpathSync(repo) !== repo) throw new Error('Unexpected temporary fixture path');
    rmSync(repo, { recursive: true, force: true });
  };
  return { core, state, worktree: join(repo, '.worktrees', task.key), verify, record, baseRecord, dispose, executionId: claim.executionId as string };
}

const recorded = (record: Fixture['record']): RecordVerificationInput => {
  expect(record).toHaveBeenCalledTimes(1);
  return record.mock.calls[0]![1];
};

// Real git + node subprocesses; slow on Windows under antivirus.
describe('task_git verify', { timeout: 180_000 }, () => {
  let f: Fixture;
  beforeAll(async () => { f = await fixture(); }, 180_000);
  afterAll(async () => { await f?.dispose(); });
  beforeEach(() => { f.state.reject = null; });

  it('records a failing command as failed with its exit code', async () => {
    const { res, body } = await f.verify('node -e "process.exit(1)"');
    expect(res.isError).not.toBe(true);
    expect(body.ok).toBe(true);
    expect(recorded(f.record)).toMatchObject({ status: 'failed', exitCode: 1, executionId: f.executionId, command: 'node -e "process.exit(1)"' });
    expect(f.core.latestVerification('AF-1', f.executionId)).toMatchObject({ status: 'failed', exitCode: 1 });
  });

  it('records a missing executable as errored', async () => {
    await f.verify('does-not-exist-xyz');
    expect(recorded(f.record).status).toBe('errored');
  });

  it('runs a compound command whose fallback recovers from a missing executable', async () => {
    await f.verify('does-not-exist-xyz || node -e "0"');
    expect(recorded(f.record)).toMatchObject({ status: 'passed', exitCode: 0 });
  });

  it('judges a compound command by its final exit code', async () => {
    await f.verify('node -e "0" && does-not-exist-xyz');
    expect(recorded(f.record).status).toBe('failed');
  });

  it("records a command that ran and exited with the shell's not-found code as failed", async () => {
    const reserved = process.platform === 'win32' ? 9009 : 127;
    await f.verify(`node -e "process.exit(${reserved})"`);
    expect(recorded(f.record)).toMatchObject({ status: 'failed', exitCode: reserved });
  });

  it('records a pass on a clean tree with the HEAD before and after', async () => {
    const head = git(f.worktree, 'rev-parse', 'HEAD');
    await f.verify('node -e "0"');
    const input = recorded(f.record);
    expect(input).toMatchObject({ status: 'passed', exitCode: 0, headBefore: head, headAfter: head, cleanBefore: true, cleanAfter: true, truncated: false });
    expect(Date.parse(input.startedAt!)).toBeLessThanOrEqual(Date.parse(input.finishedAt!));
  });

  it('keeps the tail of output past the 256 KiB cap', async () => {
    await f.verify(`node -e "process.stdout.write('x'.repeat(300*1024)+'LAST')"`);
    const input = recorded(f.record);
    expect(Buffer.byteLength(input.log, 'utf8')).toBeLessThanOrEqual(262144);
    expect(input.log.startsWith('[truncated]')).toBe(true);
    expect(input.log.endsWith('LAST')).toBe(true);
    expect(input.truncated).toBe(true);
  });

  it('redacts the resolved PAT, its header and URL userinfo from the log', async () => {
    await f.verify(`node -e "console.log('pat-123 https://x:secret@host')"`);
    const { log } = recorded(f.record);
    expect(log).not.toContain('pat-123');
    expect(log).not.toContain('secret');
    expect(log).toContain('[redacted]');
  });

  it('strips board/git secret env vars from verify child process and redacts them if printed', async () => {
    const saved = {
      AGENTFACTORY_TOKEN: process.env['AGENTFACTORY_TOKEN'],
      GH_TOKEN: process.env['GH_TOKEN'],
      GITHUB_TOKEN: process.env['GITHUB_TOKEN'],
      AZDO_PAT: process.env['AZDO_PAT'],
      AGENTFACTORY_GIT_PAT_TEST: process.env['AGENTFACTORY_GIT_PAT_TEST'],
      GIT_CONFIG_COUNT: process.env['GIT_CONFIG_COUNT'],
      GIT_CONFIG_KEY_0: process.env['GIT_CONFIG_KEY_0'],
      GIT_CONFIG_VALUE_0: process.env['GIT_CONFIG_VALUE_0'],
    };
    process.env['AGENTFACTORY_TOKEN'] = 'af-board-secret-999';
    process.env['GH_TOKEN'] = 'gh-cli-secret-888';
    process.env['GITHUB_TOKEN'] = 'gh-pat-secret-777';
    process.env['AZDO_PAT'] = 'azdo-pat-secret-666';
    process.env['AGENTFACTORY_GIT_PAT_TEST'] = 'git-pat-secret-555';
    process.env['GIT_CONFIG_COUNT'] = '1';
    process.env['GIT_CONFIG_KEY_0'] = 'http.https://example.com.extraheader';
    process.env['GIT_CONFIG_VALUE_0'] = 'Authorization: Basic aW5oZXJpdGVkOnNlY3JldA==';
    try {
      await f.verify(`node -e "console.log(JSON.stringify({ af: process.env.AGENTFACTORY_TOKEN, gh: process.env.GH_TOKEN, github: process.env.GITHUB_TOKEN, azdo: process.env.AZDO_PAT, gitPat: process.env.AGENTFACTORY_GIT_PAT_TEST, gitCnt: process.env.GIT_CONFIG_COUNT, gitVal: process.env.GIT_CONFIG_VALUE_0 })); console.log('echoed af-board-secret-999 gh-cli-secret-888 gh-pat-secret-777 azdo-pat-secret-666 git-pat-secret-555');"`);
      const { log } = recorded(f.record);
      expect(log).toContain('{}'); // none of the stripped env vars exist in the child
      expect(log).not.toContain('af-board-secret-999');
      expect(log).not.toContain('gh-cli-secret-888');
      expect(log).not.toContain('gh-pat-secret-777');
      expect(log).not.toContain('azdo-pat-secret-666');
      expect(log).not.toContain('git-pat-secret-555');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('redacts URL userinfo cut at the retention boundary when the rest of the output shrinks under redaction', async () => {
    // 300 KiB filler, a credential URL, then auth-header lines that redaction shrinks from 53 to 10 bytes:
    // a raw tail cut landing inside the URL must not leave its password in the stored log.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'af-task-verify-script-')));
    try {
      for (const offset of [13, 3]) {
        const script = join(dir, `emit-${offset}.js`);
        writeFileSync(script, [
          `const header = ${JSON.stringify(configValue)} + '\\n';`,
          `const after = ${256 * 1024 + 8 * 1024} - ${offset};`,
          `let rest = header.repeat(Math.floor(after / header.length));`,
          `rest += 'y'.repeat(after - rest.length);`,
          `process.stdout.write('x'.repeat(300 * 1024) + '\\nhttps://x:secret@host\\n' + rest);`,
        ].join('\n'));
        await f.verify(`node "${script}"`);
        const { log, truncated } = recorded(f.record);
        expect(truncated).toBe(true);
        expect(log).not.toContain('secret');
        expect(log).not.toContain('pat-123');
        expect(Buffer.byteLength(log, 'utf8')).toBeLessThanOrEqual(262144);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('returns ok:false when storing the record fails', async () => {
    f.state.reject = new Error('HTTP 500: board unavailable');
    const { res, body } = await f.verify('node -e "0"');
    expect(res.isError).toBe(true);
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain('500');
  });

  // Last: it leaves the tree dirty.
  it('records a tree the command dirtied as not clean afterwards', async () => {
    await f.verify(`node -e "require('fs').writeFileSync('new.txt','x')"`);
    expect(recorded(f.record)).toMatchObject({ status: 'passed', cleanBefore: true, cleanAfter: false });
  });
});

describe('task_git verify timeout', { timeout: 180_000 }, () => {
  it('records a run past the timeout as timed_out', async () => {
    const f = await fixture(1000);
    try {
      await f.verify('node -e "setTimeout(()=>{},5000)"');
      const input = recorded(f.record);
      expect(input.status).toBe('timed_out');
      expect(Date.parse(input.finishedAt!) - Date.parse(input.startedAt!)).toBeLessThan(4500);
    } finally { await f.dispose(); }
  });
});

/** Whether a failing verify command fails on the task's base commit too. `check.js` is the thing
 *  checked: it exits with the code in code.txt, so a commit decides its own result. */
describe('task_git verify on the base', { timeout: 180_000 }, () => {
  let f: Fixture;
  const VERIFY = 'node check.js';
  const commit = (message: string) => { git(f.worktree, 'add', '--all'); git(f.worktree, 'commit', '-m', message); };
  const leftovers = () => readdirSync(tmpdir()).filter((n) => n.startsWith(`af-base-${process.pid}-`));
  /** A fresh base commit on main with `files`, and the branch one failing commit ahead of it. */
  const base = (files: Record<string, string>) => {
    git(f.worktree, 'clean', '-ffdx');
    writeFileSync(join(f.worktree, '.gitignore'), 'out/\n');
    for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(f.worktree, name)), { recursive: true }); writeFileSync(join(f.worktree, name), text); }
    writeFileSync(join(f.worktree, 'n.txt'), String(Math.random()));
    commit('base');
    git(f.worktree, 'push', 'origin', 'HEAD:main');
    git(f.worktree, 'fetch', 'origin');
    const sha = git(f.worktree, 'rev-parse', 'HEAD');
    writeFileSync(join(f.worktree, 'code.txt'), '1');
    writeFileSync(join(f.worktree, 'branch.txt'), sha);
    commit('branch');
    return sha;
  };
  // A run leaves something built (out/), as a real one does.
  const CHECK = `const fs = require('fs'); fs.mkdirSync('out', { recursive: true }); fs.writeFileSync('out/o', ''); console.log('cwd=' + process.cwd()); process.exit(Number(fs.readFileSync('code.txt', 'utf8')));`;
  // One repository for all cases: every case starts from its own new base commit in a cleaned folder.
  beforeAll(async () => { f = await fixture(); }, 180_000);
  afterAll(async () => { await f?.dispose(); });
  beforeEach(() => { f.baseRecord.mockClear(); Object.assign(f.state, { rejectBase: null, oldBoard: false }); f.core.updateWorkspace('test', { baseInstallCommand: 'git --version' }); });
  afterEach(() => {
    rmSync(join(f.worktree, '..', '..', 'node_modules'), { recursive: true, force: true });
    expect(leftovers()).toEqual([]);
  });

  it('shows that the base passes, from a separate folder, and leaves the task folder alone', async () => {
    const sha = base({ 'check.js': CHECK, 'code.txt': '0' });
    const head = git(f.worktree, 'rev-parse', 'HEAD');
    const { body } = await f.verify(VERIFY);
    expect(body.verification).toMatchObject({ status: 'failed', base: { sha, outcome: 'passed', exitCode: 0 } });
    expect(body.verification.base.log).not.toContain(f.worktree);
    expect(git(f.worktree, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(f.worktree, 'status', '--porcelain')).toBe('');
    expect(git(f.worktree, 'worktree', 'list')).not.toContain('af-base-');
  });

  it('shows that the base fails too, runs it once, and reuses the result', async () => {
    const sha = base({ 'check.js': CHECK, 'code.txt': '3' });
    expect((await f.verify(VERIFY)).body.verification.base).toMatchObject({ sha, outcome: 'failed', exitCode: 3 });
    expect(f.baseRecord).toHaveBeenCalledTimes(1);
    expect((await f.verify(VERIFY)).body.verification.base).toMatchObject({ sha, outcome: 'failed', exitCode: 3 });
    expect(f.baseRecord).toHaveBeenCalledTimes(1);
  });

  it('a base folder without something the branch run had is "could not be run", never "fails too"', async () => {
    base({ '.gitignore': 'node_modules/\n.npm-cache/\nout/\n', 'check.js': `require('dep'); ${CHECK}`, 'code.txt': '1' });
    mkdirSync(join(f.worktree, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(f.worktree, 'node_modules', 'dep', 'index.js'), '');
    mkdirSync(join(f.worktree, '.npm-cache'));
    writeFileSync(join(f.worktree, '.npm-cache', 'x'), '');
    const { body } = await f.verify(VERIFY);
    expect(body.verification.base).toMatchObject({ outcome: 'not_run' });
    expect(body.verification.base.reason).toContain('node_modules/');
    expect(body.verification.base.reason).not.toContain('.npm-cache');
  });

  it('without an install command nothing is started on the base', async () => {
    const runs = join(f.worktree, '..', '..', 'runs.txt');
    base({ 'check.js': `require('fs').appendFileSync(${JSON.stringify(runs)}, 'x'); ${CHECK}`, 'code.txt': '0' });
    f.core.updateWorkspace('test', { baseInstallCommand: null });
    const { body } = await f.verify(VERIFY);
    expect(body.verification.base).toMatchObject({ outcome: 'not_run', exitCode: null, log: '' });
    expect(body.verification.base.reason).toContain('no install command');
    expect(readFileSync(runs, 'utf8')).toBe('x');
    rmSync(runs);
  });

  it('a file of the command that only the branch has is "could not be run", without a start', async () => {
    base({ 'check.js': CHECK, 'code.txt': '1' });
    writeFileSync(join(f.worktree, 'added.js'), 'process.exit(1)');
    commit('new entry');
    expect((await f.verify('node ./added.js')).body.verification.base)
      .toMatchObject({ outcome: 'not_run', exitCode: null, reason: 'the verify command needs what the base does not have: added.js' });
  });

  it('a script or a script\'s file that only the branch has is "could not be run"', async () => {
    base({ 'package.json': JSON.stringify({ scripts: { late: 'node late.js' } }), 'code.txt': '1' });
    writeFileSync(join(f.worktree, 'package.json'), JSON.stringify({ scripts: { late: 'node late.js', extra: 'node late.js' } }));
    writeFileSync(join(f.worktree, 'late.js'), 'process.exit(1)');
    commit('new script');
    for (const script of ['late', 'extra']) {
      expect((await f.verify(`npm run ${script}`)).body.verification.base).toMatchObject({ outcome: 'not_run', reason: 'what the verify command starts was not found' });
    }
  });

  it('a word like "test" is no path, also when the branch adds a folder of that name', async () => {
    base({ 'package.json': JSON.stringify({ scripts: { test: 'node check.js' } }), 'check.js': CHECK, 'code.txt': '1' });
    mkdirSync(join(f.worktree, 'test'));
    writeFileSync(join(f.worktree, 'test', 'new.js'), '');
    commit('new test folder');
    expect((await f.verify('npm test')).body.verification.base).toMatchObject({ outcome: 'failed', exitCode: 1 });
  });

  it('a failing test whose name says "missing script" is a failure', async () => {
    base({ 'check.js': `console.log('x handles a missing script\\nMissing script: is reported'); ${CHECK}`, 'code.txt': '1' });
    expect((await f.verify(VERIFY)).body.verification.base).toMatchObject({ outcome: 'failed', exitCode: 1 });
  });

  it('does not take over a result from another kind of computer', async () => {
    base({ 'check.js': CHECK, 'code.txt': '1' });
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
    Object.defineProperty(process, 'arch', { ...arch, value: 'other' });
    try { await f.verify(VERIFY); } finally { Object.defineProperty(process, 'arch', arch); }
    await f.verify(VERIFY);
    expect(f.baseRecord).toHaveBeenCalledTimes(2);
    expect(recorded(f.record).base!.setup).toEqual([`${process.platform}-${process.arch}`, 'out/']);
  });

  it('leaves the folder alone at the end when something is in it that we did not put there', async () => {
    base({ 'check.js': CHECK, 'code.txt': '0' });
    // The install command writes down the folder it ran in, so the test removes exactly that one.
    const made = join(f.worktree, '..', '..', 'made.txt');
    f.core.updateWorkspace('test', { baseInstallCommand: `node -e "const fs=require('fs'),dir=require('path').dirname(process.cwd());fs.writeFileSync('${made.replaceAll('\\', '/')}',dir);fs.writeFileSync('../notes.txt','keep')"` });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await f.verify(VERIFY);
      const left = readFileSync(made, 'utf8');
      expect(readFileSync(join(left, 'notes.txt'), 'utf8')).toBe('keep');
      expect(log.mock.calls.filter(([line]) => String(line).endsWith(left))).toHaveLength(1);
    } finally {
      log.mockRestore();
      if (existsSync(made)) rmSync(readFileSync(made, 'utf8'), { recursive: true, force: true });
      rmSync(made, { force: true });
      git(f.worktree, 'worktree', 'prune');
    }
  });

  it.each([['127'], ['126']])('exit code %s on the base is "could not be run"', async (code) => {
    base({ 'check.js': CHECK, 'code.txt': code });
    expect((await f.verify(VERIFY)).body.verification.base).toMatchObject({ outcome: 'not_run', exitCode: Number(code) });
  });

  it.each([
    ['changes a tracked file', `node -e "require('fs').writeFileSync('code.txt','9')"`],
    ['moves HEAD', 'git commit --allow-empty -m moved'],
  ])('an install command that %s is "could not be run"', async (_, install) => {
    base({ 'check.js': CHECK, 'code.txt': '0' });
    f.core.updateWorkspace('test', { baseInstallCommand: install });
    expect((await f.verify(VERIFY)).body.verification.base).toMatchObject({ outcome: 'not_run', reason: 'the install command changed the base folder' });
  });

  it('a verify command that changes the base folder shows nothing, not even a pass', async () => {
    base({ 'check.js': `const c = require('fs'); if (c.readFileSync('code.txt', 'utf8') === '0') c.writeFileSync('n.txt', 'changed'); ${CHECK}`, 'code.txt': '0' });
    expect((await f.verify(VERIFY)).body.verification.base).toMatchObject({ outcome: 'not_run', reason: 'the verify command changed the base folder' });
  });

  it('a verify command whose own install breaks on the base proves nothing, also on a first run', async () => {
    base({ 'check.js': `if (require('fs').readFileSync('code.txt', 'utf8') === '2') process.exit(2); ${CHECK}`, 'code.txt': '2' });
    const { body } = await f.verify(VERIFY);
    expect(body.verification.base).toMatchObject({ outcome: 'not_run', reason: 'missing in the base folder: out/' });
  });

  it('a Dagger command, which brings its own setup, can show that the base fails too', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'af-fake-dagger-'));
    const dagger = join(bin, process.platform === 'win32' ? 'dagger.cmd' : 'dagger');
    writeFileSync(dagger, process.platform === 'win32' ? '@node check.js\r\n' : '#!/bin/sh\nexec node check.js\n', { mode: 0o755 });
    try {
      base({ 'check.js': `process.exit(Number(require('fs').readFileSync('code.txt', 'utf8')));`, 'code.txt': '5' });
      expect((await f.verify(`"${dagger}" call ci`)).body.verification.base).toMatchObject({ outcome: 'failed', exitCode: 5 });
    } finally { rmSync(bin, { recursive: true, force: true }); }
  });

  it('packages the branch run found in a parent folder count as missing setup', async () => {
    base({ 'check.js': `require('dep'); ${CHECK}`, 'code.txt': '1' });
    const parent = join(f.worktree, '..', '..', 'node_modules', 'dep');
    mkdirSync(parent, { recursive: true });
    writeFileSync(join(parent, 'index.js'), '');
    expect((await f.verify(VERIFY)).body.verification.base).toMatchObject({ outcome: 'not_run' });
  });

  it('an ignored folder of a package that only the branch has does not count as missing', async () => {
    base({ '.gitignore': 'dist/\nout/\n', 'check.js': CHECK, 'code.txt': '1' });
    mkdirSync(join(f.worktree, 'packages', 'new', 'dist'), { recursive: true });
    writeFileSync(join(f.worktree, 'packages', 'new', 'dist', 'o.js'), '');
    writeFileSync(join(f.worktree, 'packages', 'new', 'package.json'), '{}');
    commit('new package');
    expect((await f.verify(VERIFY)).body.verification.base).toMatchObject({ outcome: 'failed' });
  });

  it('runs the install command first, only on the base, with secrets redacted and stripped', async () => {
    const install = `node -e "require('fs').mkdirSync('node_modules/dep',{recursive:true});require('fs').writeFileSync('node_modules/dep/index.js','console.log(String(process.env.NPM_TOKEN)+String.fromCharCode(32)+String(process.env.AGENTFACTORY_TOKEN)+String.fromCharCode(32)+[112,97,116].map(c=>String.fromCharCode(c)).join(String())+String(-123))')"`;
    base({ '.gitignore': 'node_modules/\nout/\n', 'check.js': `require('dep'); ${CHECK}`, 'code.txt': '4' });
    mkdirSync(join(f.worktree, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(f.worktree, 'node_modules', 'dep', 'index.js'), 'console.log(process.env.NPM_TOKEN)');
    f.core.updateWorkspace('test', { baseInstallCommand: install });
    vi.stubEnv('AGENTFACTORY_TOKEN', 'af-board-secret-999');
    vi.stubEnv('NPM_TOKEN', 'npm-secret-777');
    try {
      const { body } = await f.verify(VERIFY);
      expect(body.verification.base).toMatchObject({ outcome: 'failed', exitCode: 4 });
      expect(body.verification.base.log).toContain('[redacted] undefined [redacted]');
      expect(JSON.stringify(f.core.latestVerification('AF-1', f.executionId))).not.toContain('npm-secret-777');
      expect(git(f.worktree, 'status', '--porcelain')).toBe('');
      expect(recorded(f.record).base).toMatchObject({ installCommand: install });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([['node -e "process.exit(7)"', 'exit code 7'], ['no-such-installer-xyz', 'could not be started']])(
    'a failed install (%s) is "could not be run"', async (install, reason) => {
      base({ 'check.js': CHECK, 'code.txt': '1' });
      f.core.updateWorkspace('test', { baseInstallCommand: install });
      const { body } = await f.verify(VERIFY);
      expect(body.verification.base).toMatchObject({ outcome: 'not_run' });
      expect(body.verification.base.reason).toContain('install command');
      expect(body.verification.base.reason).toContain(reason);
    });

  it('takes the merged main commit as base after main was merged in', async () => {
    base({ 'check.js': CHECK, 'code.txt': '0' });
    const repo = join(f.worktree, '..', '..');
    git(repo, 'fetch', 'origin');
    git(repo, 'checkout', '--detach', 'origin/main');
    writeFileSync(join(repo, 'main.txt'), 'x');
    git(repo, 'add', 'main.txt');
    git(repo, 'commit', '-m', 'main moves on');
    git(repo, 'push', 'origin', 'HEAD:main');
    const merged = git(repo, 'rev-parse', 'HEAD');
    git(f.worktree, 'merge', '--no-edit', merged);
    expect((await f.verify(VERIFY)).body.verification.base).toMatchObject({ sha: merged, outcome: 'passed' });
  });

  it('does not run the base for a pass, a command that cannot start, or a dirty tree', async () => {
    base({ 'check.js': CHECK, 'code.txt': '0' });
    await f.verify('node -e "0"');
    await f.verify('does-not-exist-xyz');
    writeFileSync(join(f.worktree, 'dirty.txt'), 'x');
    expect((await f.verify(VERIFY)).body.verification.status).toBe('failed');
    expect(f.baseRecord).not.toHaveBeenCalled();
  });

  it('does not run the base against a board that does not know base results', async () => {
    base({ 'check.js': CHECK, 'code.txt': '0' });
    f.state.oldBoard = true;
    const { body } = await f.verify(VERIFY);
    expect(body).toMatchObject({ ok: true, verification: { status: 'failed' } });
    expect(f.baseRecord).not.toHaveBeenCalled();
  });

  it('stores a base folder that cannot be prepared as "could not be run"', async () => {
    base({ 'check.js': CHECK, 'code.txt': '0', '.gitattributes': 'large.bin filter=broken', 'large.bin': 'x' });
    git(f.worktree, 'config', 'filter.broken.clean', 'cat');
    git(f.worktree, 'config', 'filter.broken.smudge', 'exit 1');
    git(f.worktree, 'config', 'filter.broken.required', 'true');
    const { body } = await f.verify(VERIFY).finally(() => git(f.worktree, 'config', '--remove-section', 'filter.broken'));
    expect(body.verification.base).toMatchObject({ outcome: 'not_run' });
    expect(body.verification.base.reason).toContain('could not be prepared');
  });

  it('keeps the branch result when storing the base result fails', async () => {
    base({ 'check.js': CHECK, 'code.txt': '0' });
    f.state.rejectBase = new Error('HTTP 500');
    const { res, body } = await f.verify(VERIFY);
    expect(res.isError).not.toBe(true);
    expect(body.verification).toMatchObject({ status: 'failed', baseError: 'HTTP 500' });
    expect(f.core.latestVerification('AF-1', f.executionId)).toMatchObject({ status: 'failed', base: { outcome: null } });
  });
});

describe('makeOwnedDir', () => {
  it('makes a folder only this user can open', () => {
    const mkdir = vi.spyOn(fs, 'mkdirSync');
    syncBuiltinESMExports();
    try {
      const dir = makeOwnedDir('af-base-0-');
      const mode = statSync(dir).mode & 0o777;
      rmSync(dir, { recursive: true });
      expect(mkdir).toHaveBeenCalledWith(dir, { mode: 0o700 });
      if (process.platform !== 'win32') expect(mode).toBe(0o700);
    } finally { mkdir.mockRestore(); syncBuiltinESMExports(); }
  });
});

describe('removeAbandoned', () => {
  it('removes only a folder our marker proves, never follows a link, and names the rest once', () => {
    const temp = realpathSync.native(tmpdir());
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    const victim = mkdtempSync(join(temp, 'af-victim-'));
    writeFileSync(join(victim, 'work.txt'), 'keep');
    const made = (pid: number) => { const dir = makeOwnedDir(`af-base-${pid}-`); mkdirSync(join(dir, 'tree')); return dir; };
    const plain = (id: string) => join(temp, `af-base-${dead}-${id}`);

    const left = made(dead);
    writeFileSync(join(left, 'tree', 'dirty.txt'), 'x');
    symlinkSync(victim, join(left, 'tree', 'linked'), 'junction');
    const live = made(process.ppid);
    const treeIsLink = makeOwnedDir(`af-base-${dead}-`);
    symlinkSync(victim, join(treeIsLink, 'tree'), 'junction');
    const extra = made(dead);
    writeFileSync(join(extra, 'notes.txt'), 'keep');
    const stranger = plain('0123456789ab');
    mkdirSync(join(stranger, 'tree'), { recursive: true });
    writeFileSync(join(stranger, 'tree', 'work.txt'), 'keep');
    const copied = plain('0123456789ac'); // a marker of another folder
    mkdirSync(copied);
    copyFileSync(join(live, 'agentfactory-base.json'), join(copied, 'agentfactory-base.json'));
    const link = plain('0123456789ad');
    writeFileSync(join(victim, 'agentfactory-base.json'), JSON.stringify({ path: link, id: '0123456789ad' }));
    symlinkSync(victim, link, 'junction');
    const backup = plain('backup-files');
    mkdirSync(backup);
    const kept = [live, treeIsLink, extra, stranger, copied, link, backup];
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      removeAbandoned();
      removeAbandoned();
      expect(existsSync(left)).toBe(false);
      expect(kept.filter((p) => !existsSync(p))).toEqual([]);
      expect([join(victim, 'work.txt'), join(stranger, 'tree', 'work.txt'), join(extra, 'notes.txt')].map((p) => readFileSync(p, 'utf8'))).toEqual(['keep', 'keep', 'keep']);
      const lines = log.mock.calls.map(([line]) => String(line));
      expect(kept.map((p) => lines.filter((line) => line.endsWith(p)).length)).toEqual([0, 1, 1, 1, 1, 1, 1]);
    } finally {
      log.mockRestore();
      for (const p of [link, join(treeIsLink, 'tree')]) if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(p);
      for (const p of [...kept, left, victim]) rmSync(p, { recursive: true, force: true });
    }
  });
});

describe('task_git verify on the base, out of time', { timeout: 180_000 }, () => {
  it('gives the install command its own limit, apart from the verify command\'s', async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-task-verify-install-')));
    const run = (installMs: number, installTimeoutMs?: number, folder = dir) => runOnBase({ command: 'node -e "process.exit(1)"', env: process.env, timeoutMs: 2500, dir: folder, setup: [],
      installCommand: `node -e "setTimeout(()=>{},${installMs})"`, git: async (_dir, args) => (args[0] === 'rev-parse' ? 'b' : ''), baseSha: 'b', headSha: 'h', ...(installTimeoutMs ? { installTimeoutMs } : {}) });
    try {
      expect(await run(3500)).toMatchObject({ outcome: 'failed', exitCode: 1 });
      expect(await run(3500, 500)).toMatchObject({ outcome: 'not_run', reason: 'the install command ran out of time' });
      symlinkSync(dir, `${dir}-link`, 'junction');
      expect(await run(0, undefined, `${dir}-link`)).toMatchObject({ outcome: 'not_run', reason: 'the install command changed the base folder' });
      unlinkSync(`${dir}-link`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not start a base run that cannot finish in the time left', async () => {
    const f = await fixture(6000);
    try {
      f.core.updateWorkspace('test', { baseInstallCommand: 'git --version' });
      const { body } = await f.verify('node -e "setTimeout(()=>process.exit(1),3500)"');
      expect(body.verification).toMatchObject({ status: 'failed', base: { outcome: 'not_run' } });
      expect(body.verification.base.reason).toContain('not enough time left');
    } finally { await f.dispose(); }
  });
});

describe('sanitizeVerifyEnv / verifySecrets', () => {
  it('strips all credential env vars and GIT_CONFIG_* while preserving unrelated env', () => {
    const clean = sanitizeVerifyEnv({
      PATH: '/usr/bin',
      NODE_ENV: 'test',
      AGENTFACTORY_TOKEN: 'tok',
      GH_TOKEN: 'gh',
      GITHUB_TOKEN: 'gh2',
      GITHUB_TOKEN_SHOP: 'gh3',
      AZDO_PAT: 'ado',
      AZDO_PAT_SHOP: 'ado2',
      AGENTFACTORY_GIT_PAT: 'gp1',
      AGENTFACTORY_GIT_PAT_WS: 'gp2',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.x.extraheader',
      GIT_CONFIG_VALUE_0: 'Authorization: Basic abc',
    });
    expect(clean).toEqual({ PATH: '/usr/bin', NODE_ENV: 'test' });
  });

  it('collects board, host, and Dagger Cloud token env vars in verifySecrets while preserving DAGGER_CLOUD_TOKEN in sanitizeVerifyEnv', () => {
    const raw = {
      AGENTFACTORY_TOKEN: 'af-tok',
      GH_TOKEN: 'gh-tok',
      GITHUB_TOKEN: 'github-tok',
      AZDO_PAT: 'azdo-tok',
      AGENTFACTORY_GIT_PAT_X: 'git-pat',
      DAGGER_CLOUD_TOKEN: 'dgr-cloud-tok',
      DOCKER_HOST: 'npipe:////./pipe/docker_engine',
      PATH: '/usr/bin',
    };
    const secrets = verifySecrets(undefined, raw);
    expect(secrets).toEqual(expect.arrayContaining(['af-tok', 'gh-tok', 'github-tok', 'azdo-tok', 'git-pat', 'dgr-cloud-tok']));
    expect(secrets).not.toContain('/usr/bin');
    const clean = sanitizeVerifyEnv(raw);
    expect(clean['DAGGER_CLOUD_TOKEN']).toBe('dgr-cloud-tok');
    expect(clean['DOCKER_HOST']).toBe('npipe:////./pipe/docker_engine');
    expect(clean['GITHUB_TOKEN']).toBeUndefined();
  });

  it('collects every variable whose name says it is a credential', () => {
    const named = { NPM_TOKEN: 'npm-1', NODE_AUTH_TOKEN: 'node-1', DB_PASSWORD: 'pass-1', MY_SECRET: 'secr-1', api_key: 'keys-1', npm_config__authToken: 'auth-1' };
    expect(verifySecrets(undefined, { ...named, TOKENS: 'no-1', MONKEY: 'no-2' }).sort()).toEqual(Object.values(named).sort());
  });

  it('adds non-interactive defaults only for Dagger verify commands without overriding explicit exports', () => {
    const base = { PATH: '/usr/bin', NO_COLOR: '0' };
    expect(verifyEnvForCommand(base, 'npm test')).toBe(base);
    expect(verifyEnvForCommand(base, 'dagger --progress=plain call ci')).toEqual({
      PATH: '/usr/bin',
      NO_COLOR: '0',
      DAGGER_NO_NAG: '1',
      DO_NOT_TRACK: '1',
    });
  });

  // A repository, a claim, a worktree and a second worktree for the snapshot, all with real git.
  it('runs clean Dagger verification from an isolated snapshot of HEAD without gitignored worktree files', { timeout: 60_000 }, async () => {
    const f = await fixture();
    const binDir = realpathSync(mkdtempSync(join(tmpdir(), 'af-fake-dagger-')));
    try {
      // Commit .gitignore and create a gitignored file in the live worktree.
      writeFileSync(join(f.worktree, '.gitignore'), 'local-ignored.txt\n');
      git(f.worktree, 'add', '.gitignore');
      git(f.worktree, 'commit', '-m', 'chore: ignore local file');
      writeFileSync(join(f.worktree, 'local-ignored.txt'), 'must-not-be-visible-to-dagger\n');

      // Fake dagger executable that prints cwd and whether local-ignored.txt exists.
      const fakeDagger = process.platform === 'win32' ? join(binDir, 'dagger.cmd') : join(binDir, 'dagger');
      if (process.platform === 'win32') {
        writeFileSync(fakeDagger, '@echo off\r\nnode -e "const fs=require(\'fs\'); console.log(JSON.stringify({cwd:process.cwd(), hasIgnored:fs.existsSync(\'local-ignored.txt\'), noColor:process.env.NO_COLOR}));"\r\n');
      } else {
        writeFileSync(fakeDagger, '#!/bin/sh\nnode -e "const fs=require(\'fs\'); console.log(JSON.stringify({cwd:process.cwd(), hasIgnored:fs.existsSync(\'local-ignored.txt\'), noColor:process.env.NO_COLOR}));"\n', { mode: 0o755 });
      }

      const { body } = await f.verify(`"${fakeDagger}" --progress=plain call ci`);
      expect(body.ok).toBe(true);
      const input = recorded(f.record);
      expect(input).toMatchObject({ status: 'passed', exitCode: 0, cleanBefore: true, cleanAfter: true });
      const parsed = JSON.parse(input.log.trim()) as { cwd: string; hasIgnored: boolean; noColor: string };
      expect(parsed.cwd.toLowerCase()).not.toBe(f.worktree.toLowerCase());
      expect(parsed.hasIgnored).toBe(false);
      expect(parsed.noColor).toBe('1');
      // Snapshot directory must be cleaned up after verification completes.
      expect(existsSync(parsed.cwd)).toBe(false);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
      await f.dispose();
    }
  });
});

describe('StreamRedactor', () => {
  it('redacts secrets and URL userinfo split across chunks, wherever the chunks break', () => {
    const text = 'x'.repeat(20_000) + ' https://x:secret@host pat-123 ' + 'y'.repeat(20_000);
    for (const size of [1, 7, 4096, 9000]) {
      const r = new StreamRedactor(['pat-123']);
      let out = '';
      for (let i = 0; i < text.length; i += size) out += r.push(text.slice(i, i + size));
      out += r.end();
      expect(out).not.toContain('secret');
      expect(out).not.toContain('pat-123');
      expect(out).toBe(text.replace('x:secret', '[redacted]').replace('pat-123', '[redacted]'));
    }
  });
});
