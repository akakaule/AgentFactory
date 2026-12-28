import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server, type Socket } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchRemoteRef, GitError } from '../src/git.js';

// An origin that accepts the connection and never answers: the fetch must give up on its own
// instead of hanging the reviewer's tick (or a board request) forever.
describe('fetchRemoteRef against a hung origin', () => {
  let server: Server | null = null;
  const sockets: Socket[] = [];
  let repo: string | null = null;
  afterEach(() => {
    for (const s of sockets) s.destroy();
    server?.close();
    if (repo) rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows frees the killed git's cwd handle a moment later
  });

  it('times out with a GitError instead of hanging', async () => {
    server = createServer((s) => { sockets.push(s); });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    repo = mkdtempSync(join(tmpdir(), 'af-fetch-timeout-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', `http://127.0.0.1:${port}/repo.git`], { cwd: repo });

    const started = Date.now();
    await expect(fetchRemoteRef(repo, 'feature/x', { timeoutMs: 1500 })).rejects.toThrow(GitError);
    await expect(fetchRemoteRef(repo, 'feature/x', { timeoutMs: 1500 })).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it('ends what git started as well', async () => {
    repo = mkdtempSync(join(tmpdir(), 'af-fetch-tree-'));
    const pidFile = join(repo, 'helper.pid');
    writeFileSync(join(repo, 'helper.cjs'), `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', repo], { cwd: repo });
    const posix = (p: string) => `'${p.replaceAll('\\', '/')}'`;
    execFileSync('git', ['config', 'remote.origin.uploadpack', `${posix(process.execPath)} ${posix(join(repo, 'helper.cjs'))}`], { cwd: repo });
    await expect(fetchRemoteRef(repo, 'feature/x', { timeoutMs: 4000 })).rejects.toThrow(/timed out/);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const alive = () => {
      try { process.kill(pid, 0); } catch { return false; }
      // In a container nobody may collect an ended process: it stays as a zombie, which still answers.
      try { return !/^State:\s*Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return process.platform !== 'linux'; }
    };
    try {
      for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
      expect(alive()).toBe(false);
    } finally {
      if (alive()) process.kill(pid);
    }
  }, 30_000);
});
