import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Socket, type AddressInfo } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { GitTimeoutError, remoteBranchHead, revisionDiff } from '../src/git.js';

// A throwaway clone with a local bare origin — no network, no user repository.
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

let root: string;
let clone: string;
let first: string;
let base: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'af-rev-'));
  const origin = join(root, 'origin.git');
  clone = join(root, 'clone');
  git(root, 'init', '--bare', origin);
  git(root, 'clone', origin, clone);
  writeFileSync(join(clone, 'a.txt'), 'one\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-m', 'base');
  git(clone, 'push', 'origin', 'HEAD:main');
  base = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-b', 'feature/x');
  writeFileSync(join(clone, 'a.txt'), 'two\n');
  git(clone, 'commit', '-am', 'first');
  git(clone, 'push', 'origin', 'feature/x');
  first = git(clone, 'rev-parse', 'HEAD');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Real git is slow to start on Windows. Not for the hanging origin below: that one checks a deadline.
const REAL_GIT = { timeout: 12_000 };

describe('remoteBranchHead', REAL_GIT, () => {
  it('reads the branch head on origin and sees a later push', { timeout: 30000 }, async () => {
    expect(await remoteBranchHead(clone, 'feature/x')).toEqual({ headSha: first, error: null });
    writeFileSync(join(clone, 'a.txt'), 'three\n');
    git(clone, 'commit', '-am', 'second');
    git(clone, 'push', 'origin', 'feature/x');
    const second = git(clone, 'rev-parse', 'HEAD');
    expect(await remoteBranchHead(clone, 'feature/x')).toEqual({ headSha: second, error: null });
  });

  it('reports, rather than throws, a branch missing on origin or an unreachable origin', async () => {
    expect(await remoteBranchHead(clone, 'feature/missing')).toMatchObject({ headSha: null, error: expect.stringMatching(/not on origin/) });
    const lonely = join(root, 'lonely');
    git(root, 'init', lonely);
    expect(await remoteBranchHead(lonely, 'feature/x')).toMatchObject({ headSha: null, error: 'origin unreachable' });
    expect(await remoteBranchHead(clone, '--upload-pack=evil')).toMatchObject({ headSha: null });
  });
  it('passes auth extraheader via GIT_CONFIG_* env vars (actually sent on HTTP request, without -c argv)', async () => {
    let seenAuth: string | undefined;
    const server = createHttpServer((req, res) => {
      seenAuth = req.headers['authorization'];
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/r.git`;
    try {
      await remoteBranchHead(clone, 'feature/x', {
        remoteUrl: url,
        configKey: `http.${url}.extraheader`,
        configValue: 'Authorization: Basic dGVzdDpzZWNyZXQ=',
      }, { timeoutMs: 5000 });
      expect(seenAuth).toBe('Basic dGVzdDpzZWNyZXQ=');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe('remoteBranchHead against a hanging origin', () => {
  it('gives up after its timeout and reports the origin as timed out, never hanging the caller', async () => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => { sockets.push(socket); }); // accepts, never answers
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    try {
      const started = Date.now();
      const head = await remoteBranchHead(clone, 'feature/x', { remoteUrl: `http://127.0.0.1:${port}/r.git`, configKey: 'http.extraheader', configValue: 'Authorization: Basic eA==' }, { timeoutMs: 500 });
      expect(head).toEqual({ headSha: null, error: 'origin timed out' });
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe('revisionDiff', REAL_GIT, () => {
  it('reproduces the submitted snapshot after the branch moved on', async () => {
    const d = await revisionDiff(clone, base, first);
    expect(d).toMatchObject({ headSha: first, baseSha: base, commits: 1 });
    expect(d.diff).toContain('+two');
    expect(d.diff).not.toContain('three');
  });

  it('refuses non-SHA input and unknown commits', async () => {
    await expect(revisionDiff(clone, 'main', first)).rejects.toThrow(/full commit SHAs/);
    await expect(revisionDiff(clone, base, 'f'.repeat(40))).rejects.toThrow(/not in the board's repository/);
  });
});

describe('revisionDiff with a deadline', REAL_GIT, () => {
  it('says that time ran out, not that the commits are missing', async () => {
    const late = revisionDiff(clone, base, first, { deadline: Date.now() - 1 });
    await expect(late).rejects.toBeInstanceOf(GitTimeoutError);
    expect((await revisionDiff(clone, base, first, { deadline: Date.now() + 10_000 })).diff).toContain('+two');
  });
});
