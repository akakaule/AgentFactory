import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIVE_WINDOW_MS,
  formatTerminalReport,
  generateUsageReport,
  isInsideGitWorkTree,
  normalizeRepoUrl,
} from '../src/usage/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string, originUrl: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', originUrl], { cwd: dir, stdio: 'ignore' });
}

function writeJsonl(filePath: string, lines: (string | Record<string, unknown>)[], trailingNewline = true): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  const body = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + (trailingNewline ? '\n' : '');
  writeFileSync(filePath, body, 'utf8');
}

function claudeLine(opts: {
  ts: string;
  cwd: string;
  branch: string;
  sessionId: string;
  msgId: string;
  reqId: string;
  model: string;
  input: number;
  cacheRead?: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  cacheWriteTotal?: number;
  omitCacheCreation?: boolean;
  output: number;
  stopReason?: string | null;
  promptText?: string;
}): Record<string, unknown> {
  const cw5 = opts.cacheWrite5m ?? 0;
  const cw1 = opts.cacheWrite1h ?? 0;
  const cwTotal = opts.cacheWriteTotal ?? (cw5 + cw1);
  const usage: Record<string, unknown> = {
    input_tokens: opts.input,
    cache_read_input_tokens: opts.cacheRead ?? 0,
    cache_creation_input_tokens: cwTotal,
    output_tokens: opts.output,
  };
  if (!opts.omitCacheCreation && (cw5 > 0 || cw1 > 0)) {
    usage.cache_creation = { ephemeral_5m_input_tokens: cw5, ephemeral_1h_input_tokens: cw1 };
  }
  return {
    type: 'assistant',
    timestamp: opts.ts,
    cwd: opts.cwd,
    gitBranch: opts.branch,
    sessionId: opts.sessionId,
    requestId: opts.reqId,
    message: {
      id: opts.msgId,
      model: opts.model,
      stop_reason: opts.stopReason === undefined ? 'end_turn' : opts.stopReason,
      content: opts.promptText ? [{ type: 'text', text: opts.promptText }] : [],
      usage,
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('normalizeRepoUrl', () => {
  it('strips user, credentials, query, and fragment before parsing and normalizes hosts', () => {
    expect(
      normalizeRepoUrl('https://alice:notrealpass@github.com/acme/demo.git?ref=main#section'),
    ).toBe('github.com/acme/demo');
    expect(
      normalizeRepoUrl('https://bob:demo99@dev.azure.com/contoso/My%20Proj/_git/api?v=1#top'),
    ).toBe('dev.azure.com/contoso/My Proj/api');
    expect(
      normalizeRepoUrl('https://contoso.visualstudio.com/DefaultCollection/Proj/_git/web.git'),
    ).toBe('dev.azure.com/contoso/Proj/web');
    expect(
      normalizeRepoUrl('git@ssh.dev.azure.com:v3/contoso/Proj/web.git'),
    ).toBe('dev.azure.com/contoso/Proj/web');
    expect(
      normalizeRepoUrl('https://user:pass@gitlab.example.org:8443/team/sub/repo.git?a=1#b'),
    ).toBe('gitlab.example.org/team/sub/repo');
    expect(normalizeRepoUrl('git@github.com:acme/demo.git')).toBe('github.com/acme/demo');
    expect(normalizeRepoUrl('C:\\local\\repo')).toBeNull();
  });
});

describe('usage report core', () => {
  it('refuses an output directory inside a git work tree', async () => {
    const base = makeTempDir('af-usage-refuse-');
    const repo = join(base, 'repo');
    initGitRepo(repo, 'https://github.com/acme/alpha.git');

    expect(isInsideGitWorkTree(repo)).toBe(true);
    expect(isInsideGitWorkTree(join(repo, 'nested', 'new-out'))).toBe(true);
    expect(isInsideGitWorkTree(join(base, 'outside-out'))).toBe(false);

    await expect(
      generateUsageReport({
        outDir: join(repo, 'out'),
        claudeDir: join(base, 'empty-claude'),
        codexSessionsDir: join(base, 'empty-codex-s'),
        codexArchivedDir: join(base, 'empty-codex-a'),
        antigravityDir: join(base, 'empty-agy'),
      }),
    ).rejects.toThrow(/git work tree/i);
  });

  it('handles Claude dedupe, streaming progress vs conflicts, branch changes, removed worktrees, gone unrelated folders, network paths, and non-leakage', async () => {
    const base = makeTempDir('af-usage-claude-');
    const repoA = join(base, 'alpha');
    const unrelatedRepo = join(base, 'unrelated');
    initGitRepo(repoA, 'https://alice:notrealpass@github.com/acme/alpha.git');
    initGitRepo(unrelatedRepo, 'https://github.com/acme/unrelated.git');

    const claudeDir = join(base, 'claude-projects');
    const outDir = join(base, 'out');
    const goneWt1 = join(repoA, '.worktrees', 'task-one');
    const goneWt2 = join(repoA, '.claude', 'worktrees', 'task-two');
    const goneUnderUnrelated = join(unrelatedRepo, 'deleted-subfolder');

    writeJsonl(
      join(claudeDir, 'proj-a', 'sess1.jsonl'),
      [
        { type: 'user', message: { content: 'SECRET_PROMPT_CANARY_98765' } },
        // Exact repeat in same file
        claudeLine({
          ts: '2026-12-10T10:00:00.000Z', cwd: repoA, branch: 'main',
          sessionId: 's1', msgId: 'm1', reqId: 'r1', model: 'model-a',
          input: 100, cacheRead: 200, cacheWrite5m: 50, output: 40,
          promptText: 'SECRET_ANSWER_CANARY_54321',
        }),
        claudeLine({
          ts: '2026-12-10T10:00:01.000Z', cwd: repoA, branch: 'main',
          sessionId: 's1', msgId: 'm1', reqId: 'r1', model: 'model-a',
          input: 100, cacheRead: 200, cacheWrite5m: 50, output: 40,
        }),
        // Normal streaming progress (stop_reason null -> end_turn, growing output) => NO conflict
        claudeLine({
          ts: '2026-12-10T10:02:00.000Z', cwd: repoA, branch: 'feat/widgets',
          sessionId: 's1', msgId: 'm2', reqId: 'r2', model: 'model-a',
          input: 150, cacheRead: 0, output: 10, stopReason: null,
        }),
        claudeLine({
          ts: '2026-12-10T10:02:02.000Z', cwd: repoA, branch: 'feat/widgets',
          sessionId: 's1', msgId: 'm2', reqId: 'r2', model: 'model-a',
          input: 150, cacheRead: 0, output: 90, stopReason: 'end_turn',
        }),
        // Real conflict: two finalized responses with differing output => higher output wins + conflict
        claudeLine({
          ts: '2026-12-10T10:03:00.000Z', cwd: repoA, branch: 'HEAD',
          sessionId: 's1', msgId: 'm3', reqId: 'r3', model: 'model-a',
          input: 50, output: 30, stopReason: 'end_turn',
        }),
        claudeLine({
          ts: '2026-12-10T10:03:01.000Z', cwd: repoA, branch: 'HEAD',
          sessionId: 's1', msgId: 'm3', reqId: 'r3', model: 'model-a',
          input: 50, output: 70, stopReason: 'end_turn',
        }),
        // <synthetic> must be skipped
        claudeLine({
          ts: '2026-12-10T10:04:00.000Z', cwd: repoA, branch: 'main',
          sessionId: 's1', msgId: 'm-syn', reqId: 'r-syn', model: '<synthetic>',
          input: 9999, output: 9999,
        }),
        // Removed worktrees (both patterns) -> inferred github.com/acme/alpha
        claudeLine({
          ts: '2026-12-10T10:05:00.000Z', cwd: goneWt1, branch: 'feat/wt1',
          sessionId: 's2', msgId: 'm4', reqId: 'r4', model: 'model-a',
          input: 20, output: 10,
        }),
        claudeLine({
          ts: '2026-12-10T10:06:00.000Z', cwd: goneWt2, branch: 'feat/wt2',
          sessionId: 's3', msgId: 'm5', reqId: 'r5', model: 'model-a',
          input: 30, output: 15,
        }),
        // Gone folder below unrelated repo -> unknown repository (NOT unrelated!)
        claudeLine({
          ts: '2026-12-10T10:07:00.000Z', cwd: goneUnderUnrelated, branch: 'main',
          sessionId: 's4', msgId: 'm6', reqId: 'r6', model: 'model-a',
          input: 40, output: 20,
        }),
        // Network paths -> never touched, unknown repository (network_path)
        claudeLine({
          ts: '2026-12-10T10:08:00.000Z', cwd: '\\\\fileserver\\share\\proj', branch: 'main',
          sessionId: 's5', msgId: 'm7', reqId: 'r7', model: 'model-a',
          input: 10, output: 5,
        }),
        // Bad mid-file JSON line with canary
        '{"broken": "SECRET_BADLINE_CANARY_11111"',
        // Half trailing line without newline
        '{"type":"assistant","partial":"SECRET_HALFLINE_CANARY_22222"',
      ],
      false,
    );

    // Cross-file exact repeat of (m1, r1) should be dropped and make no second session
    writeJsonl(join(claudeDir, 'proj-a', 'sess1-copy.jsonl'), [
      claudeLine({
        ts: '2026-12-10T10:00:00.000Z', cwd: repoA, branch: 'main',
        sessionId: 's1-dup-file', msgId: 'm1', reqId: 'r1', model: 'model-a',
        input: 100, cacheRead: 200, cacheWrite5m: 50, output: 40,
      }),
    ]);

    const res = await generateUsageReport({
      outDir,
      claudeDir,
      codexSessionsDir: join(base, 'no-codex-s'),
      codexArchivedDir: join(base, 'no-codex-a'),
      antigravityDir: join(base, 'no-agy'),
    });

    expect(res.readCounts.responsesCounted).toBe(7);
    expect(res.readCounts.repeatsDropped).toBe(4); // m1 same-file, m2 streaming, m3 conflict, m1 cross-file
    expect(res.readCounts.conflicts).toBe(1);      // only m3
    expect(res.readCounts.badLines).toBe(1);
    expect(res.readCounts.incompleteFiles).toBe(1);
    expect(res.readCounts.unknownRepoResponses).toBe(2); // goneUnderUnrelated + network path

    // Ensure unrelatedRepo was NEVER attributed as a repository
    expect(res.byRepo.some((r) => r.repo === 'github.com/acme/unrelated')).toBe(false);
    // Ensure alpha includes repoA + both removed worktrees and is marked inferred
    const alphaRows = res.usageRows.filter((r) => r.repo === 'github.com/acme/alpha');
    expect(alphaRows.length).toBe(5); // main, feat/widgets, detached, feat/wt1, feat/wt2
    expect(alphaRows.every((r) => r.repoSource === 'inferred')).toBe(true);
    expect(alphaRows.some((r) => r.branch === 'detached')).toBe(true);
    // Unknown repos include short folder hint (at most 3 parts below drive/root) and repo_unknown_reason column
    expect(res.byRepo.some((r) => r.repo.startsWith('unknown repository (missing_folder: '))).toBe(true);
    expect(res.byRepo.some((r) => r.repo.startsWith('unknown repository (network_path: '))).toBe(true);
    expect(alphaRows.every((r) => r.repoUnknownReason === '')).toBe(true);
    expect(res.usageRows.some((r) => r.repoUnknownReason === 'missing_folder')).toBe(true);
    expect(res.usageRows.some((r) => r.repoUnknownReason === 'network_path')).toBe(true);

    const usageCsvLines = readFileSync(join(outDir, 'usage.csv'), 'utf8').trim().split('\n');
    expect(usageCsvLines[0]!.endsWith(',list_price_equivalent_usd,repo_unknown_reason')).toBe(true);
    expect(usageCsvLines.some((l) => l.includes('github.com/acme/alpha') && l.endsWith(','))).toBe(true);
    expect(usageCsvLines.some((l) => l.endsWith(',missing_folder'))).toBe(true);
    expect(usageCsvLines.some((l) => l.endsWith(',network_path'))).toBe(true);

    // Non-leakage across terminal output and all 3 CSVs
    const terminal = formatTerminalReport(res);
    const allText = [
      terminal,
      readFileSync(join(outDir, 'usage.csv'), 'utf8'),
      readFileSync(join(outDir, 'active-sessions.csv'), 'utf8'),
      readFileSync(join(outDir, 'read-counts.csv'), 'utf8'),
    ].join('\n');
    for (const canary of [
      'SECRET_PROMPT_CANARY_98765',
      'SECRET_ANSWER_CANARY_54321',
      'SECRET_BADLINE_CANARY_11111',
      'SECRET_HALFLINE_CANARY_22222',
      'notrealpass',
    ]) {
      expect(allText).not.toContain(canary);
    }
  });

  it('handles Codex records, legacy token_count, copied beginnings, mixed sessions, zst and cut zst files', async () => {
    const base = makeTempDir('af-usage-codex-');
    const repoB = join(base, 'beta');
    initGitRepo(repoB, 'https://github.com/acme/beta.git');

    const codexSess = join(base, 'codex-sessions');
    const codexArch = join(base, 'codex-archived');
    const outDir = join(base, 'out');
    mkdirSync(join(codexSess, '2026', '12'), { recursive: true });
    mkdirSync(codexArch, { recursive: true });

    // File 1: modern file with BOTH token_usage_record and token_count -> counts records only
    writeJsonl(join(codexSess, '2026', '12', 'rollout-modern.jsonl'), [
      {
        type: 'session_meta',
        payload: {
          session_id: 'codex-s1',
          cwd: repoB,
          source: 'exec',
          git: { repository_url: 'https://user:pass@dev.azure.com/org/Proj/_git/svc', branch: 'main' },
        },
      },
      { type: 'turn_context', payload: { model: 'codex-m1' } },
      {
        type: 'token_usage_record',
        timestamp: '2026-12-11T08:00:00.000Z',
        payload: {
          response_id: 'resp-1',
          model: 'codex-m1',
          usage: {
            input_tokens: 1000,
            cached_input_tokens: 400,
            cache_write_input_tokens: 100,
            output_tokens: 200,
            reasoning_output_tokens: 50,
            total_tokens: 1200,
          },
        },
      },
      {
        type: 'event_msg',
        timestamp: '2026-12-11T08:00:01.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, total_tokens: 1200 },
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, total_tokens: 1200 },
          },
        },
      },
    ]);

    // File 2 (.jsonl.zst inside sessions/**): repeats resp-1 + adds resp-2
    const file2Content = [
      {
        type: 'session_meta',
        payload: {
          session_id: 'codex-s1',
          cwd: repoB,
          source: 'exec',
          git: { repository_url: 'https://dev.azure.com/org/Proj/_git/svc', branch: 'main' },
        },
      },
      {
        type: 'token_usage_record',
        timestamp: '2026-12-11T08:00:00.000Z',
        payload: {
          response_id: 'resp-1',
          model: 'codex-m1',
          usage: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 100, output_tokens: 200 },
        },
      },
      {
        type: 'token_usage_record',
        timestamp: '2026-12-11T08:02:00.000Z',
        payload: {
          response_id: 'resp-2',
          model: 'codex-m1',
          usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 50 },
        },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n';
    writeFileSync(join(codexSess, '2026', '12', 'rollout-modern-2.jsonl.zst'), zstdCompressSync(Buffer.from(file2Content)));

    // File 3 (mixed session id: same codex-s1, legacy token_count only -> reported as notCountedEvents)
    writeJsonl(join(codexSess, '2026', '12', 'rollout-mixed-legacy.jsonl'), [
      {
        type: 'session_meta',
        payload: {
          session_id: 'codex-s1',
          cwd: repoB,
          source: 'exec',
          git: { repository_url: 'https://dev.azure.com/org/Proj/_git/svc', branch: 'main' },
        },
      },
      { type: 'turn_context', payload: { model: 'codex-m1' } },
      {
        type: 'event_msg',
        timestamp: '2026-12-11T08:05:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100, total_tokens: 600 },
            total_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100, total_tokens: 600 },
          },
        },
      },
    ]);

    // File 4 (archived_sessions .jsonl.zst): legacy token_count only, missing git -> inferred from cwd
    const sharedFirstEvent = {
      type: 'event_msg',
      timestamp: '2026-12-11T09:00:00.000Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 40, total_tokens: 240 },
          total_token_usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 40, total_tokens: 240 },
        },
      },
    };
    const file4Content = [
      { type: 'session_meta', payload: { session_id: 'codex-legacy-1', cwd: repoB, source: 'cli' } },
      { type: 'turn_context', payload: { model: 'codex-old' } },
      { type: 'event_msg', timestamp: '2026-12-11T08:59:59.000Z', payload: { type: 'token_count', info: null } },
      sharedFirstEvent,
      // Duplicate unchanged total_tokens -> skipped
      { ...sharedFirstEvent, timestamp: '2026-12-11T09:00:05.000Z' },
      // Delta mismatch conflict (total jumps by 500 while last is 100)
      {
        type: 'event_msg',
        timestamp: '2026-12-11T09:01:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 80, cached_input_tokens: 20, output_tokens: 20, total_tokens: 100 },
            total_token_usage: { input_tokens: 600, cached_input_tokens: 70, output_tokens: 140, total_tokens: 740 },
          },
        },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n';
    writeFileSync(join(codexArch, 'rollout-legacy-a.jsonl.zst'), zstdCompressSync(Buffer.from(file4Content)));

    // File 5: copied beginning from File 4 + one new valid event -> sharedFirstEvent counted once!
    writeJsonl(join(codexSess, '2026', '12', 'rollout-legacy-b.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'codex-legacy-2', cwd: repoB, source: 'cli' } },
      { type: 'turn_context', payload: { model: 'codex-old' } },
      sharedFirstEvent,
      {
        type: 'event_msg',
        timestamp: '2026-12-11T09:02:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30, total_tokens: 150 },
            total_token_usage: { input_tokens: 320, cached_input_tokens: 70, output_tokens: 70, total_tokens: 390 },
          },
        },
      },
    ]);

    // File 6: cut/truncated zstd file (valid frame 1 + truncated frame 2) -> frame 1 kept, incompleteFiles++
    const frame1Text = [
      {
        type: 'session_meta',
        payload: {
          session_id: 'codex-cut',
          cwd: repoB,
          source: { subagent: { parent: 'p1' } },
          git: { repository_url: 'https://github.com/acme/beta.git', branch: 'feat/cut' },
        },
      },
      {
        type: 'token_usage_record',
        timestamp: '2026-12-11T10:00:00.000Z',
        payload: {
          response_id: 'resp-cut-ok',
          model: 'codex-m1',
          usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 25 },
        },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n';
    const frame2Text = JSON.stringify({
      type: 'token_usage_record',
      timestamp: '2026-12-11T10:01:00.000Z',
      payload: {
        response_id: 'resp-cut-lost',
        model: 'codex-m1',
        usage: { input_tokens: 999, cached_input_tokens: 0, output_tokens: 999 },
      },
    }) + '\n';
    const frame1 = zstdCompressSync(Buffer.from(frame1Text));
    const frame2 = zstdCompressSync(Buffer.from(frame2Text));
    writeFileSync(
      join(codexSess, '2026', '12', 'rollout-cut.jsonl.zst'),
      Buffer.concat([frame1, frame2.subarray(0, Math.max(4, Math.floor(frame2.length / 2)))]),
    );

    const res = await generateUsageReport({
      outDir,
      claudeDir: join(base, 'no-claude'),
      codexSessionsDir: codexSess,
      codexArchivedDir: codexArch,
      antigravityDir: join(base, 'no-agy'),
    });

    // Counted: resp-1 (500in, 400cr, 100cwu, 200out), resp-2 (200in, 100cr, 50out),
    // legacy sharedFirstEvent once (150in, 50cr, 40out), legacy mismatch (60in, 20cr, 20out),
    // legacy-b new event (100in, 20cr, 30out), resp-cut-ok (100in, 25out) => 6 responses!
    expect(res.readCounts.responsesCounted).toBe(6);
    expect(res.readCounts.notCountedEvents).toBe(1); // File 3's token_count for codex-s1
    expect(res.readCounts.conflicts).toBe(1);        // File 4's delta mismatch
    expect(res.readCounts.incompleteFiles).toBe(1);  // File 6 cut zstd
    expect(res.totals.input).toBe(500 + 200 + 150 + 60 + 100 + 100);
    expect(res.totals.cacheRead).toBe(400 + 100 + 50 + 20 + 20);
    expect(res.totals.cacheWriteUnknown).toBe(100);
    expect(res.totals.output).toBe(200 + 50 + 40 + 20 + 30 + 25);

    const svcRow = res.usageRows.find((r) => r.repo === 'dev.azure.com/org/Proj/svc');
    expect(svcRow?.repoSource).toBe('file');
    const inferredBeta = res.usageRows.find((r) => r.repo === 'github.com/acme/beta' && r.model === 'codex-old');
    expect(inferredBeta?.repoSource).toBe('inferred');
  });

  it('prices Claude 5m/1h, Codex inclusive counters, unknown cache-write fallback rule, unpriced models, and exact sums by hand', async () => {
    const base = makeTempDir('af-usage-price-');
    const repo = join(base, 'gamma');
    initGitRepo(repo, 'https://github.com/acme/gamma.git');

    const claudeDir = join(base, 'claude');
    const codexSess = join(base, 'codex');
    const outDir = join(base, 'out');
    const pricesPath = join(base, 'prices.json');

    writeFileSync(
      pricesPath,
      JSON.stringify({
        asOf: '2026-12-01',
        models: {
          'claude-test': { input: 3, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6, output: 15 },
          'codex-test': { input: 2, cacheRead: 0.5, cacheWrite5m: 2.5, output: 10 },
        },
      }),
    );

    writeJsonl(join(claudeDir, 'p', 'c.jsonl'), [
      // Known 5m and 1h lifetimes: 0.1*3 + 0.4*0.3 + 0.2*3.75 + 0.1*6 + 0.05*15 = 2.52
      claudeLine({
        ts: '2026-12-12T12:00:00.000Z', cwd: repo, branch: 'main',
        sessionId: 'cs1', msgId: 'cm1', reqId: 'cr1', model: 'claude-test',
        input: 100_000, cacheRead: 400_000, cacheWrite5m: 200_000, cacheWrite1h: 100_000, output: 50_000,
      }),
      // Unknown cache write lifetime on model WITH cacheWrite1h -> cacheWriteUnknown (100_000) is UNPRICED!
      // Priced part: 0.1*3 + 0.01*15 = 0.45; unpricedTokens = 100_000
      claudeLine({
        ts: '2026-12-12T12:05:00.000Z', cwd: repo, branch: 'main',
        sessionId: 'cs1', msgId: 'cm2', reqId: 'cr2', model: 'claude-test',
        input: 100_000, cacheWriteTotal: 100_000, omitCacheCreation: true, output: 10_000,
      }),
      // Unpriced model -> null price, all 15_000 tokens unpriced
      claudeLine({
        ts: '2026-12-12T12:06:00.000Z', cwd: repo, branch: 'main',
        sessionId: 'cs1', msgId: 'cm3', reqId: 'cr3', model: 'mystery-model',
        input: 10_000, output: 5_000,
      }),
    ]);

    // Codex inclusive counters: input=500k (cached=200k, cache_write=100k => uncached=200k), output=80k (reasoning=30k)
    // codex-test has NO cacheWrite1h => cacheWriteUnknown uses cacheWrite5m (2.5)
    // Hand math: 0.2*2 + 0.2*0.5 + 0.1*2.5 + 0.08*10 = 1.55
    writeJsonl(join(codexSess, '2026', '12', 'rollout-p.jsonl'), [
      {
        type: 'session_meta',
        payload: {
          session_id: 'xs1', cwd: repo, source: 'cli',
          git: { repository_url: 'https://github.com/acme/gamma.git', branch: 'main' },
        },
      },
      {
        type: 'token_usage_record',
        timestamp: '2026-12-12T12:10:00.000Z',
        payload: {
          response_id: 'xr1',
          model: 'codex-test',
          usage: {
            input_tokens: 500_000,
            cached_input_tokens: 200_000,
            cache_write_input_tokens: 100_000,
            output_tokens: 80_000,
            reasoning_output_tokens: 30_000,
          },
        },
      },
    ]);

    const res = await generateUsageReport({
      outDir,
      pricesPath,
      claudeDir,
      codexSessionsDir: codexSess,
      codexArchivedDir: join(base, 'no-arch'),
      antigravityDir: join(base, 'no-agy'),
    });

    expect(res.priceAsOf).toBe('2026-12-01');
    const claudeRow = res.usageRows.find((r) => r.model === 'claude-test')!;
    const codexRow = res.usageRows.find((r) => r.model === 'codex-test')!;
    const unpricedRow = res.usageRows.find((r) => r.model === 'mystery-model')!;

    expect(claudeRow.listPriceUsd).toBeCloseTo(2.97, 9);
    expect(claudeRow.unpricedTokens).toBe(100_000);
    expect(codexRow.listPriceUsd).toBeCloseTo(1.55, 9);
    expect(codexRow.unpricedTokens).toBe(0);
    expect(unpricedRow.listPriceUsd).toBeNull();
    expect(unpricedRow.unpricedTokens).toBe(15_000);

    // Exact sum invariant across usageRows, byRepo, byRepoBranch, and totals
    const sumField = (rows: typeof res.usageRows, fn: (r: (typeof res.usageRows)[number]) => number) =>
      rows.reduce((a, r) => a + fn(r), 0);
    expect(sumField(res.usageRows, (r) => r.input)).toBe(res.totals.input);
    expect(sumField(res.usageRows, (r) => r.cacheRead)).toBe(res.totals.cacheRead);
    expect(sumField(res.usageRows, (r) => r.cacheWrite5m)).toBe(res.totals.cacheWrite5m);
    expect(sumField(res.usageRows, (r) => r.cacheWrite1h)).toBe(res.totals.cacheWrite1h);
    expect(sumField(res.usageRows, (r) => r.cacheWriteUnknown)).toBe(res.totals.cacheWriteUnknown);
    expect(sumField(res.usageRows, (r) => r.output)).toBe(res.totals.output);
    expect(sumField(res.usageRows, (r) => r.total)).toBe(res.totals.total);
    expect(sumField(res.usageRows, (r) => r.unpricedTokens)).toBe(res.totals.unpricedTokens);
    expect(res.totals.unpricedTokens).toBe(115_000);
    expect(res.totals.listPriceUsd).toBeCloseTo(4.52, 9);
    expect(res.byRepo.reduce((a, r) => a + r.total, 0)).toBe(res.totals.total);
    expect(res.byRepoBranch.reduce((a, r) => a + r.total, 0)).toBe(res.totals.total);

    // Verify usage.csv rows also sum to totals
    const csvRows = readFileSync(join(outDir, 'usage.csv'), 'utf8').trim().split('\n').slice(1);
    const csvTotalTokens = csvRows.reduce((sum, line) => sum + Number(line.split(',')[13]), 0);
    const csvUnpriced = csvRows.reduce((sum, line) => sum + Number(line.split(',')[14]), 0);
    expect(csvTotalTokens).toBe(res.totals.total);
    expect(csvUnpriced).toBe(res.totals.unpricedTokens);

    const terminal = formatTerminalReport(res);
    expect(terminal).toMatch(/list price equivalent/i);
    expect(terminal).toContain('2026-12-01');
    expect(terminal).toMatch(/not money spent/i);
  });

  it('tracks active sessions: overlap, >10m gap, hour boundary, 10m pre-since carry-over, deduped cross-file repeat, and separate kinds', async () => {
    expect(ACTIVE_WINDOW_MS).toBe(600_000);
    const base = makeTempDir('af-usage-active-');
    const repo = join(base, 'delta');
    initGitRepo(repo, 'https://github.com/acme/delta.git');

    const claudeDir = join(base, 'claude');
    const codexSess = join(base, 'codex');
    const outDir = join(base, 'out');

    // Main Claude file:
    // - pre-since response at 2026-12-09T23:55Z (carries into 2026-12-10T00:00Z..00:05Z!)
    // - s1 at 10:00, s2 at 10:05 (overlap -> peak 2)
    // - s1 again at 10:25 (gap > 10m after 10:05..10:15 -> peak stays 2; in 10:00 hour)
    // - s3 at 10:55 (crosses hour boundary into 11:00..11:05)
    // - s4 at 11:02 (overlaps with s3 carry-over -> 11:00 peak 2, sessionsWithResponse 1)
    // - s5 at 12:00 and s6 at 12:12 (>10m gap -> 12:00 peak 1, sessionsWithResponse 2)
    writeJsonl(join(claudeDir, 'p', 'main.jsonl'), [
      claudeLine({ ts: '2026-12-09T23:55:00.000Z', cwd: repo, branch: 'main', sessionId: 'pre', msgId: 'pm0', reqId: 'pr0', model: 'm', input: 10, output: 5 }),
      claudeLine({ ts: '2026-12-10T00:02:00.000Z', cwd: repo, branch: 'main', sessionId: 's0', msgId: 'pm1', reqId: 'pr1', model: 'm', input: 10, output: 5 }),
      claudeLine({ ts: '2026-12-10T10:00:00.000Z', cwd: repo, branch: 'main', sessionId: 's1', msgId: 'am1', reqId: 'ar1', model: 'm', input: 10, output: 5 }),
      claudeLine({ ts: '2026-12-10T10:05:00.000Z', cwd: repo, branch: 'main', sessionId: 's2', msgId: 'am2', reqId: 'ar2', model: 'm', input: 10, output: 5 }),
      claudeLine({ ts: '2026-12-10T10:55:00.000Z', cwd: repo, branch: 'main', sessionId: 's3', msgId: 'am3', reqId: 'ar3', model: 'm', input: 10, output: 5 }),
      claudeLine({ ts: '2026-12-10T11:02:00.000Z', cwd: repo, branch: 'main', sessionId: 's4', msgId: 'am4', reqId: 'ar4', model: 'm', input: 10, output: 5 }),
      claudeLine({ ts: '2026-12-10T12:00:00.000Z', cwd: repo, branch: 'main', sessionId: 's5', msgId: 'am5', reqId: 'ar5', model: 'm', input: 10, output: 5 }),
      claudeLine({ ts: '2026-12-10T12:12:00.000Z', cwd: repo, branch: 'main', sessionId: 's6', msgId: 'am6', reqId: 'ar6', model: 'm', input: 10, output: 5 }),
    ]);

    // Repeated response in a second file with another sessionId -> must NOT create a second session
    writeJsonl(join(claudeDir, 'p', 'dup.jsonl'), [
      claudeLine({ ts: '2026-12-10T12:00:00.000Z', cwd: repo, branch: 'main', sessionId: 's5-fake-second', msgId: 'am5', reqId: 'ar5', model: 'm', input: 10, output: 5 }),
    ]);

    // Claude subagent file -> kind = subagent (counted apart from main)
    writeJsonl(join(claudeDir, 'p', 'subagents', 'sub1.jsonl'), [
      claudeLine({ ts: '2026-12-10T10:05:00.000Z', cwd: repo, branch: 'main', sessionId: 'sub-1', msgId: 'sm1', reqId: 'sr1', model: 'm', input: 10, output: 5 }),
    ]);

    // Old file modified well before --since - 1 day -> skipped by mtime pre-filter
    const oldFile = join(claudeDir, 'p', 'very-old.jsonl');
    writeJsonl(oldFile, [
      claudeLine({ ts: '2026-12-01T10:00:00.000Z', cwd: repo, branch: 'main', sessionId: 'old', msgId: 'om1', reqId: 'or1', model: 'm', input: 10, output: 5 }),
    ]);
    const oldTime = new Date('2026-12-05T00:00:00.000Z');
    utimesSync(oldFile, oldTime, oldTime);

    // Codex exec session -> kind = exec
    writeJsonl(join(codexSess, '2026', '12', 'rollout-exec.jsonl'), [
      {
        type: 'session_meta',
        payload: { session_id: 'ex-1', cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/delta.git', branch: 'main' } },
      },
      {
        type: 'token_usage_record',
        timestamp: '2026-12-10T10:05:00.000Z',
        payload: { response_id: 'er-1', model: 'cm', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } },
      },
    ]);

    const res = await generateUsageReport({
      since: '2026-12-10',
      until: '2026-12-10',
      outDir,
      claudeDir,
      codexSessionsDir: codexSess,
      codexArchivedDir: join(base, 'no-arch'),
      antigravityDir: join(base, 'no-agy'),
    });

    expect(res.readCounts.filesSkippedBySince).toBe(1);
    // pre-since response (2026-12-09T23:55Z) is excluded from usage totals!
    expect(res.readCounts.responsesCounted).toBe(9); // 7 main on Dec 10 + 1 subagent + 1 codex exec

    const findActive = (hour: string, engine: string, kind: string) =>
      res.activeSessions.find((a) => a.utcHour === hour && a.engine === engine && a.kind === kind);

    // 00:00 carries over pre-since [23:55, 00:05) overlapping s0 at 00:02 => peak 2, sessionsWithResponse 1
    expect(findActive('2026-12-10T00:00Z', 'claude', 'main')).toMatchObject({ sessionsWithResponse: 1, peakConcurrent: 2 });
    // 10:00 has s1(10:00), s2(10:05), s3(10:55) => 3 sessions, peak 2
    expect(findActive('2026-12-10T10:00Z', 'claude', 'main')).toMatchObject({ sessionsWithResponse: 3, peakConcurrent: 2 });
    // 11:00 has s4(11:02) overlapping s3 carry-over => 1 session with response, peak 2
    expect(findActive('2026-12-10T11:00Z', 'claude', 'main')).toMatchObject({ sessionsWithResponse: 1, peakConcurrent: 2 });
    // 12:00 has s5(12:00) and s6(12:12) (>10m gap), dup file dropped => 2 sessions, peak 1
    expect(findActive('2026-12-10T12:00Z', 'claude', 'main')).toMatchObject({ sessionsWithResponse: 2, peakConcurrent: 1 });
    // Subagent and exec counted apart; kind "all" combines main + exec without subagents with its own peak
    expect(findActive('2026-12-10T10:00Z', 'claude', 'subagent')).toMatchObject({ sessionsWithResponse: 1, peakConcurrent: 1 });
    expect(findActive('2026-12-10T10:00Z', 'codex', 'exec')).toMatchObject({ sessionsWithResponse: 1, peakConcurrent: 1 });
    expect(findActive('2026-12-10T10:00Z', 'codex', 'all')).toMatchObject({ sessionsWithResponse: 1, peakConcurrent: 1 });
    expect(findActive('2026-12-10T10:00Z', 'claude', 'all')).toMatchObject({ sessionsWithResponse: 3, peakConcurrent: 2 });

    // Daily "all" combines main + exec across engines WITHOUT subagents (s1/s2 at 10:00/10:05 + codex exec at 10:05 = peak 3, NOT 4 with subagent!)
    const dayAll = res.activeByDay.find((d) => d.utcDay === '2026-12-10' && d.kind === 'all');
    const daySub = res.activeByDay.find((d) => d.utcDay === '2026-12-10' && d.kind === 'subagent');
    expect(dayAll).toMatchObject({ sessionsWithResponse: 8, peakConcurrent: 3 });
    expect(daySub).toMatchObject({ sessionsWithResponse: 1, peakConcurrent: 1 });
  });

  it('computes active "all" own concurrency peak (not sum of main + exec peaks) and excludes subagents', async () => {
    const base = makeTempDir('af-usage-active-all-');
    const codexSess = join(base, 'codex');
    const outDir = join(base, 'out');
    mkdirSync(codexSess, { recursive: true });

    // main at 10:00 (10:00..10:10), exec at 10:15 (10:15..10:25, non-overlapping!), subagent at 10:02 (overlaps main)
    writeJsonl(join(codexSess, 'rollout-main.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'm1', cwd: base, source: 'cli', git: { repository_url: 'https://github.com/acme/peak.git', branch: 'main' } } },
      { type: 'token_usage_record', timestamp: '2026-12-10T10:00:00.000Z', payload: { response_id: 'r-m1', model: 'm', usage: { input_tokens: 10, output_tokens: 5 } } },
    ]);
    writeJsonl(join(codexSess, 'rollout-exec.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'e1', cwd: base, source: 'exec', git: { repository_url: 'https://github.com/acme/peak.git', branch: 'main' } } },
      { type: 'token_usage_record', timestamp: '2026-12-10T10:15:00.000Z', payload: { response_id: 'r-e1', model: 'm', usage: { input_tokens: 10, output_tokens: 5 } } },
    ]);
    writeJsonl(join(codexSess, 'rollout-sub.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'sub1', cwd: base, source: { subagent: { parent: 'm1' } }, git: { repository_url: 'https://github.com/acme/peak.git', branch: 'main' } } },
      { type: 'token_usage_record', timestamp: '2026-12-10T10:02:00.000Z', payload: { response_id: 'r-sub1', model: 'm', usage: { input_tokens: 10, output_tokens: 5 } } },
    ]);

    const res = await generateUsageReport({
      outDir,
      claudeDir: join(base, 'no-c'),
      codexSessionsDir: codexSess,
      codexArchivedDir: join(base, 'no-a'),
      antigravityDir: join(base, 'no-agy'),
    });

    const hourAll = res.activeSessions.find((a) => a.utcHour === '2026-12-10T10:00Z' && a.kind === 'all');
    const dayAll = res.activeByDay.find((d) => d.utcDay === '2026-12-10' && d.kind === 'all');
    // Peak is 1 (not main 1 + exec 1 = 2, and not main 1 + subagent 1 = 2)
    expect(hourAll).toMatchObject({ sessionsWithResponse: 2, peakConcurrent: 1 });
    expect(dayAll).toMatchObject({ sessionsWithResponse: 2, peakConcurrent: 1 });
  });

  it('merges GitHub and Azure DevOps remotes case-insensitively and preserves the first spelling', async () => {
    const base = makeTempDir('af-usage-case-');
    const codexSess = join(base, 'codex');
    const outDir = join(base, 'out');
    mkdirSync(codexSess, { recursive: true });

    writeJsonl(join(codexSess, 'rollout-1.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'c1', cwd: base, source: 'cli', git: { repository_url: 'https://github.com/Acme/Widgets.git', branch: 'main' } } },
      { type: 'token_usage_record', timestamp: '2026-12-10T10:00:00.000Z', payload: { response_id: 'g1', model: 'm', usage: { input_tokens: 100, output_tokens: 10 } } },
    ]);
    writeJsonl(join(codexSess, 'rollout-2.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'c2', cwd: base, source: 'cli', git: { repository_url: 'https://github.com/acme/widgets.git', branch: 'main' } } },
      { type: 'token_usage_record', timestamp: '2026-12-10T10:05:00.000Z', payload: { response_id: 'g2', model: 'm', usage: { input_tokens: 200, output_tokens: 20 } } },
    ]);
    writeJsonl(join(codexSess, 'rollout-3.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'c3', cwd: base, source: 'cli', git: { repository_url: 'https://dev.azure.com/Contoso/CoreProj/_git/Service', branch: 'main' } } },
      { type: 'token_usage_record', timestamp: '2026-12-10T10:10:00.000Z', payload: { response_id: 'a1', model: 'm', usage: { input_tokens: 50, output_tokens: 5 } } },
    ]);
    writeJsonl(join(codexSess, 'rollout-4.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'c4', cwd: base, source: 'cli', git: { repository_url: 'https://dev.azure.com/contoso/coreproj/_git/service', branch: 'main' } } },
      { type: 'token_usage_record', timestamp: '2026-12-10T10:15:00.000Z', payload: { response_id: 'a2', model: 'm', usage: { input_tokens: 70, output_tokens: 7 } } },
    ]);

    const res = await generateUsageReport({
      outDir,
      claudeDir: join(base, 'no-c'),
      codexSessionsDir: codexSess,
      codexArchivedDir: join(base, 'no-a'),
      antigravityDir: join(base, 'no-agy'),
    });

    expect(res.byRepo).toHaveLength(2);
    expect(res.byRepo.find((r) => r.repo === 'github.com/Acme/Widgets')).toMatchObject({ responses: 2, input: 300, output: 30 });
    expect(res.byRepo.find((r) => r.repo === 'dev.azure.com/Contoso/CoreProj/Service')).toMatchObject({ responses: 2, input: 120, output: 12 });

    const terminal = formatTerminalReport(res);
    expect(terminal).toMatch(/all files read/i);
    expect(terminal).toMatch(/selected date range/i);
  });

  it('imports @agentfactory/core/usage without loading node:sqlite', () => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "await import('@agentfactory/core/usage'); console.log(JSON.stringify(process.moduleLoadList.filter((m) => m.toLowerCase().includes('sqlite'))));",
      ],
      { encoding: 'utf8' },
    ).trim();
    expect(JSON.parse(out)).toEqual([]);
  });

  it('validates malformed usage lines, missing IDs, Codex input conflicts, prototype model names, subagent & engine session IDs, local git repos, and folder hints', async () => {
    const base = makeTempDir('af-usage-review-');
    const localOnlyRepo = join(base, 'local-only-repo');
    mkdirSync(join(localOnlyRepo, 'nested', 'sub'), { recursive: true });
    execFileSync('git', ['init'], { cwd: localOnlyRepo, stdio: 'ignore' }); // git repo with NO origin!

    const claudeDir = join(base, 'claude');
    const codexSess = join(base, 'codex');
    const outDir = join(base, 'out');
    const pricesPath = join(base, 'prices.json');
    mkdirSync(codexSess, { recursive: true });

    writeFileSync(
      pricesPath,
      JSON.stringify({
        asOf: '2026-12-01',
        models: { 'priced-m': { input: 2, cacheRead: 0.5, cacheWrite5m: 2.5, output: 10 } },
      }),
    );

    // Claude main file:
    // - message.id without requestId repeated twice -> deduplicated by message.id alone (counted ONCE)
    // - neither message.id nor requestId -> not counted, withoutId++
    // - bad timestamp -> not counted, rejected++
    // - negative input_tokens -> not counted, rejected++
    // - model named "constructor" -> unpriced (not Object.prototype.constructor -> NaN!)
    // - cwd inside git repo without origin -> local:<root>, source "inferred"
    // - cwd deep missing folder -> unknown repository (missing_folder: <=3 parts below drive)
    const deepMissing = process.platform === 'win32'
      ? 'Z:\\lvl1\\lvl2\\lvl3\\lvl4\\lvl5'
      : '/nonexistent-lvl1/lvl2/lvl3/lvl4/lvl5';
    const expectedShortMissing = process.platform === 'win32'
      ? 'Z:\\lvl1\\lvl2\\lvl3'
      : '/nonexistent-lvl1/lvl2/lvl3';

    writeJsonl(join(claudeDir, 'p', 'main.jsonl'), [
      {
        type: 'assistant', timestamp: '2026-12-12T10:00:00.000Z', cwd: join(localOnlyRepo, 'nested', 'sub'),
        gitBranch: 'main', sessionId: 'shared-sid',
        message: { id: 'only-mid', model: 'priced-m', stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20 } },
      },
      {
        type: 'assistant', timestamp: '2026-12-12T10:00:01.000Z', cwd: join(localOnlyRepo, 'nested', 'sub'),
        gitBranch: 'main', sessionId: 'shared-sid',
        message: { id: 'only-mid', model: 'priced-m', stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20 } },
      },
      {
        type: 'assistant', timestamp: '2026-12-12T10:01:00.000Z', cwd: localOnlyRepo,
        gitBranch: 'main', sessionId: 'shared-sid',
        message: { model: 'priced-m', stop_reason: 'end_turn', usage: { input_tokens: 50, output_tokens: 10 } },
      },
      {
        type: 'assistant', timestamp: 'not-a-timestamp', cwd: localOnlyRepo,
        gitBranch: 'main', sessionId: 'shared-sid', requestId: 'r-bad-ts',
        message: { id: 'm-bad-ts', model: 'priced-m', stop_reason: 'end_turn', usage: { input_tokens: 50, output_tokens: 10 } },
      },
      {
        type: 'assistant', timestamp: '2026-12-12T10:02:00.000Z', cwd: localOnlyRepo,
        gitBranch: 'main', sessionId: 'shared-sid', requestId: 'r-neg',
        message: { id: 'm-neg', model: 'priced-m', stop_reason: 'end_turn', usage: { input_tokens: -5, output_tokens: 10 } },
      },
      {
        type: 'assistant', timestamp: '2026-12-12T10:03:00.000Z', cwd: deepMissing,
        gitBranch: 'main', sessionId: 'shared-sid', requestId: 'r-proto',
        message: { id: 'm-proto', model: 'constructor', stop_reason: 'end_turn', usage: { input_tokens: 40, output_tokens: 10 } },
      },
    ]);

    // Two overlapping Claude subagent files sharing the SAME parent sessionId -> must count as 2 concurrent subagents!
    writeJsonl(join(claudeDir, 'p', 'subagents', 'agent-a.jsonl'), [
      claudeLine({ ts: '2026-12-12T10:00:00.000Z', cwd: localOnlyRepo, branch: 'main', sessionId: 'parent-sid', msgId: 'sa1', reqId: 'sra1', model: 'priced-m', input: 10, output: 5 }),
    ]);
    writeJsonl(join(claudeDir, 'p', 'subagents', 'agent-b.jsonl'), [
      claudeLine({ ts: '2026-12-12T10:02:00.000Z', cwd: localOnlyRepo, branch: 'main', sessionId: 'parent-sid', msgId: 'sb1', reqId: 'srb1', model: 'priced-m', input: 10, output: 5 }),
    ]);

    // Codex file 1: valid legacy event followed by INVALID token_usage_record (missing usage)
    // -> invalid record is rejected, does NOT set hasRecords, so the valid legacy event IS counted!
    writeJsonl(join(codexSess, 'rollout-invalid-tur.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'shared-sid', cwd: localOnlyRepo, source: 'cli', git: { branch: 'feat/conflict' } } },
      { type: 'turn_context', payload: { model: 'priced-m' } },
      {
        type: 'event_msg', timestamp: '2026-12-12T10:02:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 10, cached_input_tokens: 9, cache_write_input_tokens: 3, output_tokens: 5, total_tokens: 15 },
            total_token_usage: { input_tokens: 10, cached_input_tokens: 9, cache_write_input_tokens: 3, output_tokens: 5, total_tokens: 15 },
          },
        },
      },
      { type: 'token_usage_record', timestamp: '2026-12-12T10:03:00.000Z', payload: { response_id: 'bad-tur', model: 'priced-m' } },
    ]);

    // Codex file 2: mixed file with 1 valid record, 1 matching legacy event (silent), 1 UNMATCHED legacy event (notCountedEvents++),
    // and 1 record missing response_id (withoutId++)
    writeJsonl(join(codexSess, 'rollout-mixed-unmatched.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'mix-s', cwd: localOnlyRepo, source: 'cli' } },
      { type: 'turn_context', payload: { model: 'priced-m' } },
      {
        type: 'token_usage_record', timestamp: '2026-12-12T11:00:00.000Z',
        payload: { response_id: 'ok-1', model: 'priced-m', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120 } },
      },
      {
        type: 'event_msg', timestamp: '2026-12-12T11:00:01.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120 },
            total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120 },
          },
        },
      },
      {
        type: 'event_msg', timestamp: '2026-12-12T11:01:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 60, cached_input_tokens: 0, output_tokens: 15, total_tokens: 75 },
            total_token_usage: { input_tokens: 160, cached_input_tokens: 0, output_tokens: 35, total_tokens: 195 },
          },
        },
      },
      {
        type: 'token_usage_record', timestamp: '2026-12-12T11:02:00.000Z',
        payload: { model: 'priced-m', usage: { input_tokens: 30, output_tokens: 5 } },
      },
    ]);

    const res = await generateUsageReport({
      outDir,
      pricesPath,
      claudeDir,
      codexSessionsDir: codexSess,
      codexArchivedDir: join(base, 'no-a'),
      antigravityDir: join(base, 'no-agy'),
    });

    expect(res.readCounts.withoutId).toBe(2);        // Claude missing both ids + Codex missing response_id
    expect(res.readCounts.rejected).toBe(3);         // bad ts + negative input + Codex missing usage
    expect(res.readCounts.notCountedEvents).toBe(1); // ONLY the unmatched legacy event in mixed file
    expect(res.readCounts.conflicts).toBe(1);        // Codex 9+3 > 10

    // Codex inconsistent breakdown: counted as input=10 (NOT 12!), cacheRead=0, cacheWriteUnknown=0, output=5, unpriced!
    const codexConflictRow = res.usageRows.find((r) => r.engine === 'codex' && r.input === 10 && r.output === 5);
    expect(codexConflictRow).toMatchObject({ input: 10, cacheRead: 0, cacheWriteUnknown: 0, output: 5, total: 15, unpricedTokens: 15, listPriceUsd: null });

    // Model named "constructor" is unpriced (not NaN!)
    const protoRow = res.usageRows.find((r) => r.model === 'constructor');
    expect(protoRow).toMatchObject({ total: 50, unpricedTokens: 50, listPriceUsd: null });
    expect(Number.isNaN(res.totals.listPriceUsd)).toBe(false);

    // Local git repo without origin -> local:<root>, source "inferred"
    const localRows = res.usageRows.filter((r) => r.repo.startsWith('local:'));
    expect(localRows.length).toBeGreaterThan(0);
    expect(localRows.every((r) => r.repoSource === 'inferred')).toBe(true);

    // Deep missing folder hint capped at 3 path segments below drive/root
    expect(protoRow?.repo).toBe(`unknown repository (missing_folder: ${expectedShortMissing})`);

    // Overlapping Claude subagents with same parent sessionId count as 2 separate subagent sessions!
    const subDay = res.activeByDay.find((d) => d.utcDay === '2026-12-12' && d.kind === 'subagent');
    expect(subDay).toMatchObject({ sessionsWithResponse: 2, peakConcurrent: 2 });

    // Claude + Codex sharing raw sessionId "shared-sid" at 10:00 and 10:02 count as 2 separate main/all sessions (engine-namespaced)!
    const mainDay = res.activeByDay.find((d) => d.utcDay === '2026-12-12' && d.kind === 'main');
    expect(mainDay).toMatchObject({ sessionsWithResponse: 3, peakConcurrent: 2 }); // claude shared-sid + codex shared-sid (overlap at 10:02) + codex mix-s (11:00)
  });

  it('rejects legacy Codex token_count events missing total_tokens instead of treating them as 0/repeat', async () => {
    const base = makeTempDir('af-usage-missing-tot-');
    const codexSess = join(base, 'codex');
    const outDir = join(base, 'out');
    mkdirSync(codexSess, { recursive: true });

    writeJsonl(join(codexSess, 'rollout-missing-tot.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'mt-1', cwd: base, source: 'cli', git: { repository_url: 'https://github.com/acme/mt.git', branch: 'main' } } },
      { type: 'turn_context', payload: { model: 'codex-old' } },
      {
        type: 'event_msg', timestamp: '2026-12-12T10:00:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
            total_token_usage: { input_tokens: 100, output_tokens: 20 },
          },
        },
      },
      {
        type: 'event_msg', timestamp: '2026-12-12T10:01:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 80, output_tokens: 10, total_tokens: 90 },
            total_token_usage: { input_tokens: 180, output_tokens: 30 },
          },
        },
      },
      {
        type: 'event_msg', timestamp: '2026-12-12T10:02:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 50, output_tokens: 10 },
            total_token_usage: { input_tokens: 230, output_tokens: 40, total_tokens: 270 },
          },
        },
      },
    ]);

    const res = await generateUsageReport({
      outDir,
      claudeDir: join(base, 'no-c'),
      codexSessionsDir: codexSess,
      codexArchivedDir: join(base, 'no-a'),
      antigravityDir: join(base, 'no-agy'),
    });

    expect(res.readCounts.responsesCounted).toBe(0);
    expect(res.readCounts.rejected).toBe(3);
    expect(res.readCounts.repeatsDropped).toBe(0);
    expect(res.readCounts.conflicts).toBe(0);
  });
});
