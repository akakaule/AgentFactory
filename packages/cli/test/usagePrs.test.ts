import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runUsagePrsCli } from '../src/usagePrs.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const USAGE_HEADER =
  'repo,repo_source,branch,model,utc_day,engine,responses,input_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cache_write_unknown_tokens,output_tokens,total_tokens,unpriced_tokens,list_price_equivalent_usd,repo_unknown_reason';

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('usage:prs CLI', () => {
  it('prints help and exits 0', async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((s: string) => { logs.push(String(s)); });
    try {
      expect(await runUsagePrsCli(['--help'])).toBe(0);
      expect(logs.join('\n')).toContain('--repos');
      expect(logs.join('\n')).toContain('--in');
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects missing/invalid --repos and --in inside a git work tree', async () => {
    const base = makeTempDir('af-cli-prs-err-');
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });

    const errs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((s: string) => { errs.push(String(s)); });
    try {
      expect(await runUsagePrsCli(['--in', base])).toBe(1);
      expect(await runUsagePrsCli(['--repos', 'badrepo', '--in', base])).toBe(1);
      expect(await runUsagePrsCli(['--repos', '../evil/repo', '--in', base])).toBe(1);
      expect(await runUsagePrsCli(['--repos', 'acme/demo,ACME/DEMO', '--in', base])).toBe(1);
      expect(await runUsagePrsCli(['--repos', 'acme/demo', '--in', repo], { runGh: async () => '' })).toBe(1);
      expect(errs.join('\n')).toMatch(/git work tree/i);
      expect(existsSync(join(repo, 'usage-by-pr.csv'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('runs end-to-end with fake gh, writes usage-by-pr.csv, and prints report', async () => {
    const dir = makeTempDir('af-cli-prs-e2e-');
    writeFileSync(
      join(dir, 'usage.csv'),
      [
        USAGE_HEADER,
        'github.com/acme/demo,file,feat/a,m1,2026-12-15,claude,1,500,0,0,0,0,0,500,0,0.500000,',
        'github.com/acme/demo,inferred,main,m1,2026-12-15,codex,1,200,0,0,0,0,0,200,0,0.200000,',
      ].join('\n') + '\n',
      'utf8',
    );

    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((s: string) => { logs.push(String(s)); });
    try {
      const code = await runUsagePrsCli(['--repos', 'acme/demo', '--in', dir], {
        runGh: async () =>
          JSON.stringify({
            number: 7,
            title: 'Demo feature',
            state: 'closed',
            author: 'alice',
            created_at: '2026-12-14T10:00:00Z',
            merged_at: '2026-12-15T12:00:00Z',
            closed_at: '2026-12-15T12:00:00Z',
            head_ref: 'feat/a',
            head_repo: 'acme/demo',
          }) + '\n',
      });
      expect(code).toBe(0);
    } finally {
      spy.mockRestore();
    }

    const out = logs.join('\n');
    expect(out).toContain('acme/demo');
    expect(out).toContain('#7');
    expect(out).toContain('Demo feature');
    expect(out).toContain('matched by branch');
    expect(out).toContain('Control sum');
    expect(existsSync(join(dir, 'usage-by-pr.csv'))).toBe(true);
  });
});
