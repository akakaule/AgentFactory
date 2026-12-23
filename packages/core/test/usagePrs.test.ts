import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatPrUsageReport,
  generatePrUsageReport,
  verifyControlSums,
  type GhRunner,
} from '../src/usage/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const USAGE_HEADER =
  'repo,repo_source,branch,model,utc_day,engine,responses,input_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cache_write_unknown_tokens,output_tokens,total_tokens,unpriced_tokens,list_price_equivalent_usd,repo_unknown_reason';

type CsvRowInput = {
  repo: string;
  repoSource: 'file' | 'inferred' | 'unknown';
  branch: string;
  model?: string;
  utcDay: string;
  engine: 'claude' | 'codex' | 'antigravity';
  total: number;
  unpriced?: number;
  usd?: string;
  unknownReason?: string;
};

function writeUsageCsv(dir: string, rows: CsvRowInput[], header = USAGE_HEADER): void {
  const esc = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const lines = [
    header,
    ...rows.map((r) =>
      [
        esc(r.repo), r.repoSource, esc(r.branch), r.model ?? 'm1', r.utcDay, r.engine,
        '1', String(r.total), '0', '0', '0', '0', '0',
        String(r.total), String(r.unpriced ?? 0), r.usd ?? '', r.unknownReason ?? '',
      ].join(','),
    ),
  ];
  writeFileSync(join(dir, 'usage.csv'), lines.join('\n') + '\n', 'utf8');
}

type FakePr = {
  number: number;
  title: string;
  state: 'open' | 'closed';
  author: string | null;
  created_at: string;
  merged_at: string | null;
  closed_at: string | null;
  head_ref: string;
  head_repo: string | null;
};

function fakeGh(byRepo: Record<string, FakePr[]>): { runner: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: GhRunner = async (args) => {
    calls.push(args);
    const endpoint = args.find((a) => a.startsWith('repos/')) ?? '';
    const match = /^repos\/([^/]+\/[^/]+)\/pulls\?/.exec(endpoint);
    const key = match ? match[1]!.toLowerCase() : '';
    const list = byRepo[key];
    if (!list) throw new Error(`unexpected repo ${endpoint}`);
    return list.map((pr) => JSON.stringify(pr)).join('\n') + (list.length ? '\n' : '');
  };
  return { runner, calls };
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('usage:prs core', () => {
  it('matches all groups, proves conservation across every row, tracks inferred and probably also, and never turns unpriced into $0', async () => {
    const dir = makeTempDir('af-usage-prs-');
    const rows: CsvRowInput[] = [
      // Repo acme/alpha (mixed case in CSV vs CLI)
      // PR #10 (merged 2026-12-15): work before created, on merge day, across 3 engines (antigravity unpriced)
      { repo: 'github.com/Acme/Alpha', repoSource: 'file', branch: 'feat/one', utcDay: '2026-12-11', engine: 'claude', total: 1000, usd: '1.250000' },
      { repo: 'github.com/Acme/Alpha', repoSource: 'inferred', branch: 'feat/one', utcDay: '2026-12-15', engine: 'codex', total: 500, usd: '0.500000' },
      { repo: 'github.com/Acme/Alpha', repoSource: 'file', branch: 'feat/one', utcDay: '2026-12-14', engine: 'antigravity', total: 300, unpriced: 300, usd: '' },
      // PR #10 after merge day -> after the merge
      { repo: 'github.com/Acme/Alpha', repoSource: 'file', branch: 'feat/one', utcDay: '2026-12-16', engine: 'claude', total: 200, usd: '0.200000' },
      // PR #11 (open, all unpriced) -> matched by branch, listPriceUsd must stay null ("unpriced")
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'feat/open', utcDay: '2026-12-20', engine: 'codex', total: 400, unpriced: 400, usd: '' },
      // Exact branch case check: Feat/Open !== feat/open -> branch without pull request
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'Feat/Open', utcDay: '2026-12-20', engine: 'claude', total: 111, usd: '0.111000' },
      // Fork-only PR branch -> branch without pull request (fork never matches)
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'feat/fork-only', utcDay: '2026-12-12', engine: 'claude', total: 120, usd: '0.120000' },
      // Missing head.repo PR branch -> branch without pull request
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'feat/deleted-fork', utcDay: '2026-12-12', engine: 'claude', total: 130, usd: '0.130000' },
      // Same branch with 1 same-repo PR (#12, closed without merge on 2026-12-14) + 1 fork PR (#13) -> matches #12 (fork ignored!)
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'feat/fork-and-local', utcDay: '2026-12-14', engine: 'claude', total: 140, usd: '0.140000' },
      // Same branch with 2 same-repo PRs (#14, #15) -> not clear
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'feat/ambig', utcDay: '2026-12-13', engine: 'claude', total: 250, usd: '0.250000' },
      // main, master, detached -> on main or detached
      { repo: 'github.com/acme/alpha', repoSource: 'inferred', branch: 'main', utcDay: '2026-12-12', engine: 'claude', total: 600, usd: '0.600000' },
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'master', utcDay: '2026-12-12', engine: 'codex', total: 50, usd: '0.050000' },
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'detached', utcDay: '2026-12-12', engine: 'claude', total: 60, usd: '0.060000' },
      // unknown branch -> not clear
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'unknown', utcDay: '2026-12-12', engine: 'claude', total: 70, usd: '0.070000' },
      // Repo acme/beta
      { repo: 'github.com/acme/beta', repoSource: 'file', branch: 'fix/beta', utcDay: '2026-12-18', engine: 'claude', total: 800, usd: '0.800000' },
      // Unnamed repo -> unlisted summary only
      { repo: 'github.com/other/unlisted', repoSource: 'file', branch: 'main', utcDay: '2026-12-12', engine: 'claude', total: 900, usd: '0.900000' },
      // Missing folder matching PR #10 uniquely across named repos -> probably also (and stays in unlisted, never added to alpha!)
      { repo: 'unknown repository (missing_folder: C:\\gone\\wt)', repoSource: 'unknown', branch: 'feat/one', utcDay: '2026-12-13', engine: 'claude', total: 777, usd: '0.777000', unknownReason: 'missing_folder' },
      // Missing folder matching PR #21 (only probably also, 0 matched tokens) with unpriced tokens
      { repo: 'unknown repository (missing_folder: C:\\gone\\wt2)', repoSource: 'unknown', branch: 'feat/only-gone', utcDay: '2026-12-15', engine: 'antigravity', total: 333, unpriced: 333, usd: '', unknownReason: 'missing_folder' },
      // Missing folder matching branch present in BOTH alpha and beta -> ambiguous, NOT probably also
      { repo: 'unknown repository (missing_folder: C:\\gone\\wt3)', repoSource: 'unknown', branch: 'feat/shared-name', utcDay: '2026-12-15', engine: 'claude', total: 444, usd: '0.444000', unknownReason: 'missing_folder' },
      // Missing folder AFTER merge day of PR #10 -> NOT probably also
      { repo: 'unknown repository (missing_folder: C:\\gone\\wt4)', repoSource: 'unknown', branch: 'feat/one', utcDay: '2026-12-18', engine: 'claude', total: 55, usd: '0.055000', unknownReason: 'missing_folder' },
      // Non-missing_folder unknown reason with matching branch -> NEVER probably also
      { repo: 'unknown repository (network_path: \\\\srv\\share)', repoSource: 'unknown', branch: 'feat/one', utcDay: '2026-12-13', engine: 'claude', total: 88, usd: '0.088000', unknownReason: 'network_path' },
    ];
    writeUsageCsv(dir, rows);

    const { runner, calls } = fakeGh({
      'acme/alpha': [
        { number: 10, title: 'Feature, "one"\nwith\x1b[31m ctrl\x07', state: 'closed', author: 'alice', created_at: '2026-12-12T08:00:00Z', merged_at: '2026-12-15T18:00:00Z', closed_at: '2026-12-15T18:00:00Z', head_ref: 'feat/one', head_repo: 'Acme/Alpha' },
        { number: 11, title: 'Open work', state: 'open', author: 'bob', created_at: '2026-12-19T10:00:00Z', merged_at: null, closed_at: null, head_ref: 'feat/open', head_repo: 'acme/alpha' },
        { number: 12, title: 'Closed unmerged', state: 'closed', author: null, created_at: '2026-12-10T10:00:00Z', merged_at: null, closed_at: '2026-12-14T12:00:00Z', head_ref: 'feat/fork-and-local', head_repo: 'acme/alpha' },
        { number: 13, title: 'Fork duplicate branch', state: 'open', author: 'ext', created_at: '2026-12-10T10:00:00Z', merged_at: null, closed_at: null, head_ref: 'feat/fork-and-local', head_repo: 'ext/alpha' },
        { number: 14, title: 'Ambig 1', state: 'closed', author: 'alice', created_at: '2026-12-01T00:00:00Z', merged_at: '2026-12-02T00:00:00Z', closed_at: '2026-12-02T00:00:00Z', head_ref: 'feat/ambig', head_repo: 'acme/alpha' },
        { number: 15, title: 'Ambig 2', state: 'open', author: 'alice', created_at: '2026-12-13T00:00:00Z', merged_at: null, closed_at: null, head_ref: 'feat/ambig', head_repo: 'acme/alpha' },
        { number: 16, title: 'Fork only', state: 'open', author: 'ext', created_at: '2026-12-12T00:00:00Z', merged_at: null, closed_at: null, head_ref: 'feat/fork-only', head_repo: 'ext/alpha' },
        { number: 17, title: 'Deleted fork', state: 'closed', author: 'ext', created_at: '2026-12-12T00:00:00Z', merged_at: null, closed_at: '2026-12-13T00:00:00Z', head_ref: 'feat/deleted-fork', head_repo: null },
        { number: 18, title: 'Shared A', state: 'open', author: 'alice', created_at: '2026-12-10T00:00:00Z', merged_at: null, closed_at: null, head_ref: 'feat/shared-name', head_repo: 'acme/alpha' },
        { number: 19, title: 'Unused PR', state: 'open', author: 'alice', created_at: '2026-12-10T00:00:00Z', merged_at: null, closed_at: null, head_ref: 'feat/never-used', head_repo: 'acme/alpha' },
      ],
      'acme/beta': [
        { number: 20, title: 'Beta fix', state: 'closed', author: 'bob', created_at: '2026-12-17T00:00:00Z', merged_at: '2026-12-18T00:00:00Z', closed_at: '2026-12-18T00:00:00Z', head_ref: 'fix/beta', head_repo: 'acme/beta' },
        { number: 21, title: 'Only missing folder', state: 'open', author: 'carol', created_at: '2026-12-14T00:00:00Z', merged_at: null, closed_at: null, head_ref: 'feat/only-gone', head_repo: 'acme/beta' },
        { number: 22, title: 'Shared B', state: 'open', author: 'bob', created_at: '2026-12-10T00:00:00Z', merged_at: null, closed_at: null, head_ref: 'feat/shared-name', head_repo: 'acme/beta' },
      ],
    });

    const res = await generatePrUsageReport({ repos: ['acme/alpha', 'acme/beta'], inDir: dir, runGh: runner });

    // Verify gh called once per named repo with --hostname github.com, READ --method GET, --paginate, --jq, sort=created&direction=asc&per_page=100
    expect(calls).toHaveLength(2);
    for (const args of calls) {
      expect(args).toContain('api');
      expect(args).toContain('--hostname');
      expect(args).toContain('github.com');
      expect(args).toContain('--method');
      expect(args).toContain('GET');
      expect(args).toContain('--paginate');
      expect(args).toContain('--jq');
      expect(args.some((a) => a.includes('state=all&sort=created&direction=asc&per_page=100'))).toBe(true);
      expect(args).not.toContain('--slurp');
    }

    const alpha = res.repos.find((r) => r.repo === 'acme/alpha')!;
    const beta = res.repos.find((r) => r.repo === 'acme/beta')!;

    // Alpha PR matches
    const pr10 = alpha.prs.find((p) => p.number === 10)!;
    expect(pr10.state).toBe('merged');
    expect(pr10.createdDay).toBe('2026-12-12');
    expect(pr10.mergedOrClosedDay).toBe('2026-12-15');
    expect(pr10.tokens).toBe(1800);
    expect(pr10.unpricedTokens).toBe(300);
    expect(pr10.listPriceUsd).toBeCloseTo(1.75, 6);
    expect(pr10.byEngine.claude.listPriceUsd).toBeCloseTo(1.25, 6);
    expect(pr10.byEngine.codex.listPriceUsd).toBeCloseTo(0.5, 6);
    expect(pr10.byEngine.antigravity.tokens).toBe(300);
    expect(pr10.byEngine.antigravity.unpricedTokens).toBe(300);
    expect(pr10.byEngine.antigravity.listPriceUsd).toBeNull();
    expect(pr10.afterMerge).toEqual({ tokens: 200, unpricedTokens: 0, listPriceUsd: 0.2 });
    expect(pr10.probablyAlso).toEqual({ tokens: 777, unpricedTokens: 0, listPriceUsd: 0.777 });

    const pr11 = alpha.prs.find((p) => p.number === 11)!;
    expect(pr11.state).toBe('open');
    expect(pr11.mergedOrClosedDay).toBe('');
    expect(pr11.tokens).toBe(400);
    expect(pr11.unpricedTokens).toBe(400);
    expect(pr11.listPriceUsd).toBeNull();

    const pr12 = alpha.prs.find((p) => p.number === 12)!;
    expect(pr12.state).toBe('closed');
    expect(pr12.author).toBe('unknown');
    expect(pr12.tokens).toBe(140);

    // Unused PR #19 must not appear
    expect(alpha.prs.some((p) => p.number === 19)).toBe(false);

    // Alpha non-PR groups
    const g = (name: string) => alpha.groups.find((x) => x.group === name)!;
    expect(g('on main or detached').tokens).toBe(710); // 600 + 50 + 60
    expect(g('after the merge').tokens).toBe(200);
    expect(g('branch without pull request').tokens).toBe(361); // 111 + 120 + 130
    expect(g('not clear').tokens).toBe(320); // 250 + 70

    // Inferred tokens tracked for alpha (500 + 600 = 1100), 0 for beta
    expect(alpha.inferredTokens).toBe(1100);
    expect(beta.inferredTokens).toBe(0);

    // Beta PR #21 appears with 0 matched tokens and 333 unpriced probablyAlso tokens
    const pr21 = beta.prs.find((p) => p.number === 21)!;
    expect(pr21.tokens).toBe(0);
    expect(pr21.listPriceUsd).toBeNull();
    expect(pr21.probablyAlso).toEqual({ tokens: 333, unpricedTokens: 333, listPriceUsd: null });

    // Conservation proof: EVERY input row counted exactly once; parts == repo total; repos + unlisted == all rows
    const expectedTotalTokens = rows.reduce((s, r) => s + r.total, 0);
    expect(res.totalInputRows).toBe(rows.length);
    expect(res.totalInputTokens).toBe(expectedTotalTokens);
    expect(res.repos.reduce((s, r) => s + r.matchedRows, 0) + res.unlistedRows).toBe(rows.length);
    expect(res.repos.reduce((s, r) => s + r.total.tokens, 0) + res.unlistedTokens).toBe(expectedTotalTokens);
    for (const repoRep of res.repos) {
      const sumTokens =
        repoRep.prs.reduce((s, p) => s + p.tokens, 0) +
        repoRep.groups.reduce((s, x) => s + x.tokens, 0);
      expect(sumTokens).toBe(repoRep.expected.tokens);
      expect(repoRep.total.tokens).toBe(repoRep.expected.tokens);
    }
    // Hand-written totals checked against BOTH summed parts and reported totals (Alpha: 3,931 / 700 / 3.481000; Beta: 800 / 0 / 0.800000; Beta #20: 800 / 0 / 0.800000)
    const sumRepo = (repoRep: typeof alpha) => {
      const items = [...repoRep.prs, ...repoRep.groups];
      return {
        tokens: items.reduce((s, x) => s + x.tokens, 0),
        unpriced: items.reduce((s, x) => s + x.unpricedTokens, 0),
        usd: items.reduce((s, x) => s + (x.listPriceUsd ?? 0), 0),
      };
    };
    const alphaParts = sumRepo(alpha);
    expect(alphaParts.tokens).toBe(3931);
    expect(alphaParts.unpriced).toBe(700);
    expect(alphaParts.usd.toFixed(6)).toBe('3.481000');
    expect(alpha.total.tokens).toBe(3931);
    expect(alpha.total.unpricedTokens).toBe(700);
    expect(alpha.total.listPriceUsd!.toFixed(6)).toBe('3.481000');
    expect(alpha.expected.tokens).toBe(3931);
    expect(alpha.expected.unpricedTokens).toBe(700);
    expect(alpha.expected.listPriceUsd!.toFixed(6)).toBe('3.481000');

    const betaParts = sumRepo(beta);
    expect(betaParts.tokens).toBe(800);
    expect(betaParts.unpriced).toBe(0);
    expect(betaParts.usd.toFixed(6)).toBe('0.800000');
    expect(beta.total.tokens).toBe(800);
    expect(beta.total.unpricedTokens).toBe(0);
    expect(beta.total.listPriceUsd!.toFixed(6)).toBe('0.800000');
    expect(beta.expected.tokens).toBe(800);
    expect(beta.expected.unpricedTokens).toBe(0);
    expect(beta.expected.listPriceUsd!.toFixed(6)).toBe('0.800000');
    const pr20 = beta.prs.find((p) => p.number === 20)!;
    expect(pr20.tokens).toBe(800);
    expect(pr20.unpricedTokens).toBe(0);
    expect(pr20.listPriceUsd!.toFixed(6)).toBe('0.800000');

    expect(res.unlistedRows).toBe(6);
    expect(res.unlistedTokens).toBe(900 + 777 + 333 + 444 + 55 + 88);
    expect(res.probablyAlsoTotal).toEqual({ tokens: 1110, unpricedTokens: 333, listPriceUsd: 0.777 });

    // Terminal output checks: sanitized title, no "confirmed", "matched by branch", inferred count, unpriced never $0.00, '*' on partial control sum, After Merge column
    const terminal = formatPrUsageReport(res);
    expect(terminal).toContain('matched by branch');
    expect(terminal.toLowerCase()).not.toContain('confirmed');
    expect(terminal).not.toContain('\x1b');
    expect(terminal).not.toContain('\x07');
    expect(terminal).toContain('Feature, "one" with[31m ctrl');
    expect(terminal).toContain('1,100'); // inferred tokens for alpha
    expect(terminal).toContain('unpriced');
    expect(terminal).not.toMatch(/Open work[^\n]*\$0\.00/);
    expect(terminal).toContain('After Merge');
    expect(terminal).toContain('200 ($0.20)');
    expect(terminal).toContain('probably also');
    expect(terminal).toContain('$3.481000* == $3.481000*');
    expect(terminal).toContain('$0.800000 == $0.800000');

    // CSV written beside usage.csv with cleaned+quoted title, per-engine unpriced columns, after_merge columns, and no "confirmed"
    const csvPath = join(dir, 'usage-by-pr.csv');
    expect(existsSync(csvPath)).toBe(true);
    const csv = readFileSync(csvPath, 'utf8');
    const csvHeader = csv.split('\n')[0]!;
    expect(csvHeader).toContain('claude_unpriced_tokens,codex_unpriced_tokens,antigravity_unpriced_tokens');
    expect(csvHeader).toContain('after_merge_tokens,after_merge_list_price_usd,after_merge_unpriced_tokens');
    expect(csv).toContain('matched by branch');
    expect(csv.toLowerCase()).not.toContain('confirmed');
    expect(csv).toContain('"Feature, ""one"" with[31m ctrl"');
    expect(csv).not.toContain('\x1b');
    expect(csv).not.toContain('\x07');
    expect(csv).toContain(',1.250000,0.500000,unpriced,0,0,300,200,0.200000,0,777,0.777000,0');
    expect(csv).toContain(',unpriced,');
  });

  it('rejects usage.csv written by an older version without repo_unknown_reason and writes nothing', async () => {
    const dir = makeTempDir('af-usage-prs-old-');
    const oldHeader = USAGE_HEADER.replace(',repo_unknown_reason', '');
    writeFileSync(
      join(dir, 'usage.csv'),
      `${oldHeader}\ngithub.com/acme/alpha,file,main,m1,2026-12-12,claude,1,100,0,0,0,0,0,100,0,0.100000\n`,
      'utf8',
    );
    const { runner } = fakeGh({ 'acme/alpha': [] });
    await expect(generatePrUsageReport({ repos: ['acme/alpha'], inDir: dir, runGh: runner })).rejects.toThrow(
      /run npm run usage again/i,
    );
    expect(existsSync(join(dir, 'usage-by-pr.csv'))).toBe(false);
  });

  it('aborts and writes nothing on gh error, invalid JSON line, or missing required PR field', async () => {
    const dir = makeTempDir('af-usage-prs-gherr-');
    writeUsageCsv(dir, [
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'main', utcDay: '2026-12-12', engine: 'claude', total: 100, usd: '0.100000' },
    ]);

    await expect(
      generatePrUsageReport({ repos: ['acme/alpha'], inDir: dir, runGh: async () => { throw new Error('gh failed'); } }),
    ).rejects.toThrow(/gh failed/i);
    expect(existsSync(join(dir, 'usage-by-pr.csv'))).toBe(false);

    await expect(
      generatePrUsageReport({ repos: ['acme/alpha'], inDir: dir, runGh: async () => '{"number":1}\nnot-json\n' }),
    ).rejects.toThrow(/invalid/i);
    expect(existsSync(join(dir, 'usage-by-pr.csv'))).toBe(false);

    await expect(
      generatePrUsageReport({
        repos: ['acme/alpha'],
        inDir: dir,
        runGh: async () => JSON.stringify({ number: 1, title: 'Missing head_ref', state: 'open', author: 'a', created_at: '2026-12-12T00:00:00Z', merged_at: null, closed_at: null, head_repo: 'acme/alpha' }) + '\n',
      }),
    ).rejects.toThrow(/missing|invalid/i);
    expect(existsSync(join(dir, 'usage-by-pr.csv'))).toBe(false);

    const dupPr = JSON.stringify({ number: 5, title: 'Dup', state: 'open', author: 'a', created_at: '2026-12-12T00:00:00Z', merged_at: null, closed_at: null, head_ref: 'feat/dup', head_repo: 'acme/alpha' });
    await expect(
      generatePrUsageReport({ repos: ['acme/alpha'], inDir: dir, runGh: async () => `${dupPr}\n${dupPr}\n` }),
    ).rejects.toThrow(/duplicate/i);
    expect(existsSync(join(dir, 'usage-by-pr.csv'))).toBe(false);
  });

  it('lists a PR with only after-merge usage without double-counting it', async () => {
    const dir = makeTempDir('af-usage-prs-after-only-');
    writeUsageCsv(dir, [
      { repo: 'github.com/acme/gamma', repoSource: 'file', branch: 'feat/merged-early', utcDay: '2026-12-15', engine: 'claude', total: 450, usd: '0.450000' },
    ]);
    const { runner } = fakeGh({
      'acme/gamma': [
        { number: 30, title: 'Merged early', state: 'closed', author: 'alice', created_at: '2026-12-08T00:00:00Z', merged_at: '2026-12-09T00:00:00Z', closed_at: '2026-12-09T00:00:00Z', head_ref: 'feat/merged-early', head_repo: 'acme/gamma' },
      ],
    });
    const res = await generatePrUsageReport({ repos: ['acme/gamma'], inDir: dir, runGh: runner });
    const gamma = res.repos[0]!;
    expect(gamma.prs).toHaveLength(1);
    expect(gamma.prs[0]!.number).toBe(30);
    expect(gamma.prs[0]!.tokens).toBe(0);
    expect(gamma.prs[0]!.afterMerge).toEqual({ tokens: 450, unpricedTokens: 0, listPriceUsd: 0.45 });
    expect(gamma.groups.find((g) => g.group === 'after the merge')!.tokens).toBe(450);
    expect(gamma.total.tokens).toBe(450);
    expect(gamma.expected.tokens).toBe(450);
    expect(formatPrUsageReport(res)).toContain('450 ($0.45)');
  });

  it('fails control sum check when tokens or 6th-decimal price do not match', async () => {
    const dir = makeTempDir('af-usage-prs-ctrl-');
    writeUsageCsv(dir, [
      { repo: 'github.com/acme/alpha', repoSource: 'file', branch: 'main', utcDay: '2026-12-12', engine: 'claude', total: 100, usd: '0.123456' },
    ]);
    const { runner } = fakeGh({ 'acme/alpha': [] });
    const res = await generatePrUsageReport({ repos: ['acme/alpha'], inDir: dir, runGh: runner, writeFiles: false });

    expect(() => verifyControlSums(res)).not.toThrow();

    const badTokens = structuredClone(res);
    badTokens.repos[0]!.expected.tokens += 1;
    expect(() => verifyControlSums(badTokens)).toThrow(/control sum/i);

    const badPrice = structuredClone(res);
    badPrice.repos[0]!.expected.listPriceUsd = 0.123457;
    expect(() => verifyControlSums(badPrice)).toThrow(/control sum/i);
  });

  it('refuses --in inside a git work tree', async () => {
    const base = makeTempDir('af-usage-prs-git-');
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    writeUsageCsv(repo, []);
    const { runner } = fakeGh({ 'acme/alpha': [] });
    await expect(generatePrUsageReport({ repos: ['acme/alpha'], inDir: repo, runGh: runner })).rejects.toThrow(/git work tree/i);
  });
});
