import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runUsageCli } from '../src/usage.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('usage CLI', () => {
  it('prints help and exits 0', async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((s: string) => { logs.push(String(s)); });
    try {
      expect(await runUsageCli(['--help'])).toBe(0);
      expect(logs.join('\n')).toContain('--since');
      expect(logs.join('\n')).toContain('--prices');
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects invalid dates and --out inside a git work tree', async () => {
    const base = makeTempDir('af-cli-usage-err-');
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });

    const errs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((s: string) => { errs.push(String(s)); });
    try {
      expect(await runUsageCli(['--since', 'not-a-date', '--out', join(base, 'out')])).toBe(1);
      expect(await runUsageCli(['--since', '2026-12-20', '--until', '2026-12-10', '--out', join(base, 'out')])).toBe(1);
      expect(
        await runUsageCli(['--out', join(repo, 'reports')], {
          claudeDir: join(base, 'empty-c'),
          codexSessionsDir: join(base, 'empty-s'),
          codexArchivedDir: join(base, 'empty-a'),
          antigravityDir: join(base, 'empty-agy'),
        }),
      ).toBe(1);
      expect(errs.join('\n')).toMatch(/git work tree/i);
      expect(existsSync(join(repo, 'reports'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('runs end-to-end, writes the three CSV files, and prints required caveats', async () => {
    const base = makeTempDir('af-cli-usage-e2e-');
    const codexSess = join(base, 'codex-s');
    const outDir = join(base, 'out');
    mkdirSync(codexSess, { recursive: true });

    writeFileSync(
      join(codexSess, 'rollout-1.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: {
            session_id: 'cli-s1',
            cwd: base,
            source: 'cli',
            git: { repository_url: 'https://github.com/acme/cli-demo.git', branch: 'main' },
          },
        }),
        JSON.stringify({
          type: 'token_usage_record',
          timestamp: '2026-12-15T10:00:00.000Z',
          payload: {
            response_id: 'cli-r1',
            model: 'demo-model',
            usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 30 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((s: string) => { logs.push(String(s)); });
    try {
      const code = await runUsageCli(['--since', '2026-12-15', '--until', '2026-12-15', '--out', outDir], {
        claudeDir: join(base, 'empty-c'),
        codexSessionsDir: codexSess,
        codexArchivedDir: join(base, 'empty-a'),
        antigravityDir: join(base, 'empty-agy'),
      });
      expect(code).toBe(0);
    } finally {
      spy.mockRestore();
    }

    const out = logs.join('\n');
    expect(out).toContain('github.com/acme/cli-demo');
    expect(out).toMatch(/list price equivalent/i);
    expect(out).toMatch(/not money spent/i);
    expect(out).toMatch(/board/i);
    expect(out).toMatch(/Antigravity/i);
    expect(out).toMatch(/undocumented/i);
    expect(out).toContain('1.6.3');
    expect(existsSync(join(outDir, 'usage.csv'))).toBe(true);
    expect(existsSync(join(outDir, 'active-sessions.csv'))).toBe(true);
    expect(existsSync(join(outDir, 'read-counts.csv'))).toBe(true);
  });
});
