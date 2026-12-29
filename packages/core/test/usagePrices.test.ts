import { describe, expect, it } from 'vitest';
import {
  PUBLIC_LIST_PRICES,
  summarizeLocalUsageMonth,
  type DayUsageFile,
  type DayUsageRow,
} from '../src/usage/index.js';
import { buildUsageReport } from '../src/usage/report.js';

function row(over: Partial<DayUsageRow> = {}): DayUsageRow {
  return {
    project: 'Harbour',
    program: 'claude',
    model: 'claude-sonnet-5-6',
    onBoard: true,
    input: 1_000_000,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteUnknown: 0,
    output: 100_000,
    responses: 2,
    ...over,
  };
}

function dayFile(day: string, rows: DayUsageRow[], over: Partial<DayUsageFile> = {}): DayUsageFile {
  return {
    version: 1,
    day,
    readAt: `${day}T23:59:59.000Z`,
    rows,
    incompleteSources: 0,
    unknownProjectResponses: 0,
    boardRunsUncertain: 0,
    ...over,
  };
}

describe('PUBLIC_LIST_PRICES and summarizeLocalUsageMonth', () => {
  it('ships the dated public list prices with all 16 models', () => {
    expect(PUBLIC_LIST_PRICES.asOf).toBe('2026-12-29');
    expect(Object.keys(PUBLIC_LIST_PRICES.models).sort()).toEqual([
      'claude-fable-5-1',
      'claude-fable-5-2',
      'claude-haiku-4-5',
      'claude-haiku-5-5',
      'claude-opus-5',
      'claude-opus-5-5',
      'claude-opus-5-6',
      'claude-sonnet-5',
      'claude-sonnet-5-5',
      'claude-sonnet-5-6',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-4-neon',
      'gpt-6-astra',
      'gpt-6.2-astra',
      'gpt-6.3-astra',
    ]);
  });

  it('computes totals and cost shares across days, projects, and models identically to npm run usage', () => {
    // claude-sonnet-5-6: input 2, cacheRead 0.1, cacheWrite5m 2.5, cacheWrite1h 4, output 10 ($ per 1M)
    // gpt-6.3-astra: input 8, cacheRead 0.4, cacheWrite5m 10, output 40 (cacheWriteUnknown uses cacheWrite5m since cacheWrite1h is undefined)
    const r1 = row({ project: 'Harbour', program: 'claude', model: 'claude-sonnet-5-6', onBoard: true, input: 1_000_000, cacheRead: 2_000_000, cacheWrite5m: 400_000, cacheWrite1h: 250_000, output: 200_000 });
    // r1 usd = (1*2 + 2*0.1 + 0.4*2.5 + 0.25*4 + 0.2*10) = 2 + 0.2 + 1 + 1 + 2 = 6.20
    const r2 = row({ project: 'Harbour', program: 'codex', model: 'gpt-6.3-astra', onBoard: false, input: 500_000, cacheRead: 0, cacheWriteUnknown: 200_000, output: 100_000 });
    // r2 usd = (0.5*8 + 0.2*10 + 0.1*40) = 4 + 2 + 4 = 10.00
    const r3 = row({ project: 'Lantern', program: 'antigravity', model: 'gemini-4-neon', onBoard: false, input: 1_000_000, output: 200_000 });
    // r3 usd = (1*3 + 0.2*15) = 6.00
    const r4 = row({ project: 'unknown project', program: 'claude', model: 'claude-opus-5-6', onBoard: false, input: 1_000_000, output: 1_000_000 });
    // r4 usd = (1*4 + 1*20) = 24.00 (highest cost, yet MUST remain last row!)

    const summary = summarizeLocalUsageMonth([
      dayFile('2026-12-02', [r1, r3], { boardRunsUncertain: 2, incompleteSources: 1 }),
      dayFile('2026-12-05', [r2, r4], { boardRunsUncertain: 1, incompleteSources: 3 }),
    ]);

    // Compare against buildUsageReport using the same records & price table
    const report = buildUsageReport(
      {
        records: [r1, r2, r3, r4].map((r, i) => ({
          engine: r.program,
          kind: 'main' as const,
          sessionIdx: i,
          tsMs: Date.parse('2026-12-02T12:00:00.000Z'),
          repoIdx: i,
          branchIdx: 0,
          modelIdx: i,
          fileIdx: 0,
          stopFinal: true,
          input: r.input,
          cacheRead: r.cacheRead,
          cacheWrite5m: r.cacheWrite5m,
          cacheWrite1h: r.cacheWrite1h,
          cacheWriteUnknown: r.cacheWriteUnknown,
          output: r.output,
        })),
        pools: {
          repos: [r1, r2, r3, r4].map((r) => ({ repo: r.project, source: 'file' as const })),
          branches: ['main'],
          models: [r1, r2, r3, r4].map((r) => r.model),
          sessions: ['s0', 's1', 's2', 's3'],
          files: ['f0'],
          cwds: [],
        },
        stats: { filesRead: 1, filesSkippedBySince: 0, unreadableFiles: 0, incompleteFiles: 0, unknownFormatFiles: 0, badLines: 0, repeatsDropped: 0, notCountedEvents: 0, withoutId: 0, withoutUsage: 0, rejected: 0, conflicts: 0, fileIssues: [] },
      },
      { prices: PUBLIC_LIST_PRICES, outDir: 'unused' },
    );

    expect(summary.priceAsOf).toBe('2026-12-29');
    expect(summary.readUpTo).toBe('2026-12-05');
    expect(summary.boardRunsUncertain).toBe(3);
    expect(summary.incompleteSources).toBe(3);
    expect(summary.totalUsd).toBeCloseTo(report.totals.listPriceUsd!, 6);
    expect(summary.totalTokens).toBe(report.totals.total);
    expect(summary.onBoard.usd).toBeCloseTo(6.2, 6);
    expect(summary.outside.usd).toBeCloseTo(40.0, 6);
    expect(summary.unpricedModels).toEqual([]);

    // Sorted by cost descending, with 'unknown project' ALWAYS last even though it has highest cost
    expect(summary.projects.map((p) => p.project)).toEqual(['Harbour', 'Lantern', 'unknown project']);
    expect(summary.projects[0]!.totalUsd).toBeCloseTo(16.2, 6);
    expect(summary.projects[0]!.costShare).toBeCloseTo(16.2 / 46.2, 6);
    expect(summary.projects[1]!.costShare).toBeCloseTo(6.0 / 46.2, 6);
    expect(summary.projects[2]!.costShare).toBeCloseTo(24.0 / 46.2, 6);
  });

  it('handles unpriced and partially unpriced models without ever turning them into $0, ordering unpriced projects after priced ones by tokens', () => {
    const summary = summarizeLocalUsageMonth([
      dayFile('2026-12-10', [
        // Priced project: $3.00
        row({ project: 'Lantern', model: 'claude-sonnet-5-6', onBoard: false, input: 1_000_000, output: 100_000 }),
        // Partially unpriced project: $2.00 + 500k unpriced tokens
        row({ project: 'Harbour', model: 'claude-sonnet-5-6', onBoard: true, input: 1_000_000, output: 0 }),
        row({ project: 'Harbour', model: 'mystery-x-1', onBoard: true, input: 500_000, output: 0 }),
        // Unpriced-only project (smaller tokens)
        row({ project: 'Cove', model: 'mystery-z-2', onBoard: false, input: 200_000, output: 0 }),
        // Unpriced-only project (larger tokens -> placed before Cove, after Harbour)
        row({ project: 'Quarry', model: 'mystery-x-1', onBoard: false, input: 900_000, output: 0 }),
      ]),
    ]);

    expect(summary.projects.map((p) => p.project)).toEqual(['Lantern', 'Harbour', 'Quarry', 'Cove']);
    // Harbour: $2.00 priced + 500k unpriced
    const harbour = summary.projects[1]!;
    expect(harbour.totalUsd).toBeCloseTo(2.0, 6);
    expect(harbour.unpricedTokens).toBe(500_000);
    expect(harbour.onBoard.usd).toBeCloseTo(2.0, 6);
    expect(harbour.onBoard.unpricedTokens).toBe(500_000);
    // Quarry: unpriced only -> null (never 0), share null
    const quarry = summary.projects[2]!;
    expect(quarry.totalUsd).toBeNull();
    expect(quarry.outside.usd).toBeNull();
    expect(quarry.totalTokens).toBe(900_000);
    expect(quarry.costShare).toBeNull();
    // Unpriced models named once, sorted
    expect(summary.unpricedModels).toEqual(['mystery-x-1', 'mystery-z-2']);
  });

  it('returns null totals and empty lists when no days were read', () => {
    const empty = summarizeLocalUsageMonth([]);
    expect(empty.readUpTo).toBeNull();
    expect(empty.totalUsd).toBeNull();
    expect(empty.totalTokens).toBe(0);
    expect(empty.onBoard.usd).toBeNull();
    expect(empty.outside.usd).toBeNull();
    expect(empty.projects).toEqual([]);
    expect(empty.unpricedModels).toEqual([]);
  });
});
