import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeActiveSessions } from './active.js';
import { ANTIGRAVITY_VERIFIED_VERSION } from './antigravity.js';
import type { DayUsageFile } from './daily.js';
import { PUBLIC_LIST_PRICES } from './prices.js';
import type { ReadAllResult } from './readers.js';
import type { ModelPrice, PriceTable, RepoBranchSummaryRow, RepoSummaryRow, TokenTotals, UsageReportResult, UsageRow } from './types.js';

const validRate = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const TOKEN_KEYS = ['input', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'cacheWriteUnknown', 'output'] as const;

export function loadPriceTable(filePath: string): PriceTable {
  function fail(msg: string): never { throw new Error(`Invalid prices file (${filePath}): ${msg}`); }
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(filePath, 'utf8')); } catch { fail('unreadable or invalid JSON.'); }
  if (!isObj(parsed) || typeof parsed.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.asOf) || !isObj(parsed.models)) {
    fail('expected { asOf: "YYYY-MM-DD", models: { ... } }.');
  }
  const models: Record<string, ModelPrice> = Object.create(null);
  for (const [id, raw] of Object.entries(parsed.models)) {
    if (!isObj(raw) || !validRate(raw.input) || !validRate(raw.cacheRead) || !validRate(raw.output)) fail('invalid model rate entry.');
    const entry: ModelPrice = { input: raw.input, cacheRead: raw.cacheRead, output: raw.output };
    for (const k of ['cacheWrite5m', 'cacheWrite1h'] as const) {
      if (raw[k] !== undefined) {
        if (!validRate(raw[k])) fail(`invalid ${k} rate.`);
        entry[k] = raw[k];
      }
    }
    models[id] = entry;
  }
  return { asOf: parsed.asOf, models };
}

const emptyTotals = (): TokenTotals => ({
  responses: 0, input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0,
  cacheWriteUnknown: 0, output: 0, total: 0, unpricedTokens: 0, listPriceUsd: null,
});

function addTotals(dst: TokenTotals, src: TokenTotals): void {
  dst.responses += src.responses;
  for (const k of TOKEN_KEYS) dst[k] += src[k];
  dst.total += src.total;
  dst.unpricedTokens += src.unpricedTokens;
  if (src.listPriceUsd !== null) dst.listPriceUsd = (dst.listPriceUsd ?? 0) + src.listPriceUsd;
}

function getOrAdd<T extends TokenTotals>(map: Map<string, T>, key: string, make: () => T, src: TokenTotals): void {
  let row = map.get(key);
  if (!row) { row = make(); map.set(key, row); }
  addTotals(row, src);
}

export type UsageTokenCounts = Pick<TokenTotals, 'input' | 'cacheRead' | 'cacheWrite5m' | 'cacheWrite1h' | 'cacheWriteUnknown' | 'output'>;

export function addUsageToTotals(
  row: TokenTotals,
  r: UsageTokenCounts & { responses?: number; unpriced?: boolean },
  price: ModelPrice | undefined,
): void {
  let total = 0;
  row.responses += r.responses ?? 1;
  for (const k of TOKEN_KEYS) { row[k] += r[k]; total += r[k]; }
  row.total += total;
  if (r.unpriced || !price) { row.unpricedTokens += total; return; }
  let usd = (r.input * price.input + r.cacheRead * price.cacheRead + r.output * price.output) / 1e6;
  let unpriced = 0;
  const charge = (tokens: number, rate: number | undefined) => {
    if (tokens <= 0) return;
    if (rate !== undefined) usd += (tokens * rate) / 1e6;
    else unpriced += tokens;
  };
  charge(r.cacheWrite5m, price.cacheWrite5m);
  charge(r.cacheWrite1h, price.cacheWrite1h);
  charge(r.cacheWriteUnknown, price.cacheWrite1h === undefined ? price.cacheWrite5m : undefined);
  row.unpricedTokens += unpriced;
  if (unpriced < total) row.listPriceUsd = (row.listPriceUsd ?? 0) + usd;
}

export interface LocalUsageBucket { usd: number | null; tokens: number; unpricedTokens: number }
export interface LocalUsageProjectRow {
  project: string; onBoard: LocalUsageBucket; outside: LocalUsageBucket;
  totalUsd: number | null; totalTokens: number; unpricedTokens: number; costShare: number | null;
}
export interface LocalUsageMonthSummary {
  priceAsOf: string; readUpTo: string | null; onBoard: LocalUsageBucket; outside: LocalUsageBucket;
  totalUsd: number | null; totalTokens: number; projects: LocalUsageProjectRow[];
  unpricedModels: string[]; boardRunsUncertain: number; incompleteSources: number;
}
const toBucket = (t: TokenTotals): LocalUsageBucket => ({ usd: t.listPriceUsd, tokens: t.total, unpricedTokens: t.unpricedTokens });

export function summarizeLocalUsageMonth(days: readonly DayUsageFile[], prices: PriceTable = PUBLIC_LIST_PRICES): LocalUsageMonthSummary {
  const onBoard = emptyTotals(), outside = emptyTotals();
  const byProj = new Map<string, { on: TokenTotals; off: TokenTotals }>();
  const unpricedModels = new Set<string>();
  let readUpTo: string | null = null, boardRunsUncertain = 0, incompleteSources = 0;
  for (const d of days) {
    if (readUpTo === null || d.day > readUpTo) readUpTo = d.day;
    boardRunsUncertain += d.boardRunsUncertain;
    incompleteSources = Math.max(incompleteSources, d.incompleteSources);
    for (const r of d.rows) {
      const price = Object.hasOwn(prices.models, r.model) ? prices.models[r.model] : undefined;
      let p = byProj.get(r.project);
      if (!p) { p = { on: emptyTotals(), off: emptyTotals() }; byProj.set(r.project, p); }
      const target = r.onBoard ? p.on : p.off;
      const before = target.unpricedTokens;
      addUsageToTotals(target, r, price);
      addUsageToTotals(r.onBoard ? onBoard : outside, r, price);
      if (target.unpricedTokens > before) unpricedModels.add(r.model);
    }
  }
  const total = emptyTotals();
  addTotals(total, onBoard);
  addTotals(total, outside);
  const totalUsd = total.listPriceUsd;
  const projects: LocalUsageProjectRow[] = [...byProj.entries()].map(([project, { on, off }]) => {
    const sum = emptyTotals();
    addTotals(sum, on);
    addTotals(sum, off);
    return {
      project, onBoard: toBucket(on), outside: toBucket(off),
      totalUsd: sum.listPriceUsd, totalTokens: sum.total, unpricedTokens: sum.unpricedTokens,
      costShare: sum.listPriceUsd !== null && totalUsd !== null && totalUsd > 0 ? sum.listPriceUsd / totalUsd : null,
    };
  }).sort((a, b) => {
    const au = a.project === 'unknown project', bu = b.project === 'unknown project';
    if (au !== bu) return au ? 1 : -1;
    if ((a.totalUsd === null) !== (b.totalUsd === null)) return a.totalUsd === null ? 1 : -1;
    return (b.totalUsd ?? 0) - (a.totalUsd ?? 0) || b.totalTokens - a.totalTokens || a.project.localeCompare(b.project);
  });
  return {
    priceAsOf: prices.asOf, readUpTo, onBoard: toBucket(onBoard), outside: toBucket(outside),
    totalUsd, totalTokens: total.total, projects, unpricedModels: [...unpricedModels].sort(),
    boardRunsUncertain, incompleteSources,
  };
}

export function buildUsageReport(
  read: ReadAllResult,
  opts: { since?: string; until?: string; sinceMs?: number; untilEndMs?: number; prices?: PriceTable; outDir: string },
): UsageReportResult {
  const rowMap = new Map<string, UsageRow>();
  for (const r of read.records) {
    if ((opts.sinceMs !== undefined && r.tsMs < opts.sinceMs) || (opts.untilEndMs !== undefined && r.tsMs >= opts.untilEndMs)) continue;
    const repoEntry = read.pools.repos[r.repoIdx] ?? { repo: 'unknown repository', source: 'unknown' as const };
    const branch = read.pools.branches[r.branchIdx] ?? 'unknown';
    const model = read.pools.models[r.modelIdx] ?? 'unknown';
    const utcDay = new Date(r.tsMs).toISOString().slice(0, 10);
    const unknownReason = repoEntry.unknownReason ?? '';
    const key = `${repoEntry.repo}\0${repoEntry.source}\0${unknownReason}\0${branch}\0${model}\0${utcDay}\0${r.engine}`;
    let row = rowMap.get(key);
    if (!row) {
      row = { repo: repoEntry.repo, repoSource: repoEntry.source, repoUnknownReason: unknownReason, branch, model, utcDay, engine: r.engine, ...emptyTotals() };
      rowMap.set(key, row);
    }
    const price = opts.prices && Object.hasOwn(opts.prices.models, model) ? opts.prices.models[model] : undefined;
    addUsageToTotals(row, r, price);
  }

  const usageRows = [...rowMap.values()].sort(
    (a, b) => a.repo.localeCompare(b.repo) || a.branch.localeCompare(b.branch) ||
      a.utcDay.localeCompare(b.utcDay) || a.model.localeCompare(b.model) || a.engine.localeCompare(b.engine),
  );
  const totals = emptyTotals();
  const repoMap = new Map<string, RepoSummaryRow>();
  const rbMap = new Map<string, RepoBranchSummaryRow>();
  let unknownRepoResponses = 0, unknownRepoTokens = 0, mainOrDetachedTokens = 0, otherBranchTokens = 0;

  for (const row of usageRows) {
    addTotals(totals, row);
    if (row.repoSource === 'unknown') { unknownRepoResponses += row.responses; unknownRepoTokens += row.total; }
    if (row.branch === 'main' || row.branch === 'detached') mainOrDetachedTokens += row.total;
    else otherBranchTokens += row.total;
    getOrAdd(repoMap, row.repo, () => ({ repo: row.repo, ...emptyTotals() }), row);
    getOrAdd(rbMap, `${row.repo}\0${row.branch}`, () => ({ repo: row.repo, branch: row.branch, ...emptyTotals() }), row);
  }

  const active = computeActiveSessions(read.records, read.pools, opts.sinceMs, opts.untilEndMs);
  const result: UsageReportResult = {
    outDir: opts.outDir, usageRows, totals, activeSessions: active.hourly, activeByDay: active.daily,
    byRepo: [...repoMap.values()].sort((a, b) => b.total - a.total || a.repo.localeCompare(b.repo)),
    byRepoBranch: [...rbMap.values()].sort((a, b) => a.repo.localeCompare(b.repo) || b.total - a.total || a.branch.localeCompare(b.branch)),
    readCounts: {
      ...read.stats, responsesCounted: totals.responses, unknownRepoResponses,
      unknownRepoTokens, mainOrDetachedTokens, otherBranchTokens, unpricedTokens: totals.unpricedTokens,
    },
  };
  if (opts.since !== undefined) result.since = opts.since;
  if (opts.until !== undefined) result.until = opts.until;
  if (opts.prices !== undefined) result.priceAsOf = opts.prices.asOf;
  return result;
}

export const csvLine = (cells: (string | number | null)[]): string =>
  cells.map((v) => {
    if (v === null) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',');

export function writeCsvReports(outDir: string, res: UsageReportResult): void {
  mkdirSync(outDir, { recursive: true });
  const writeCsv = (name: string, header: string, rows: (string | number | null)[][]) =>
    writeFileSync(join(outDir, name), [header, ...rows.map(csvLine)].join('\n') + '\n', 'utf8');
  const c = res.readCounts;
  const metricPairs: [string, number][] = [
    ['files_read', c.filesRead], ['files_skipped_by_since', c.filesSkippedBySince], ['unreadable_files', c.unreadableFiles],
    ['incomplete_files', c.incompleteFiles], ['unknown_format_files', c.unknownFormatFiles], ['bad_lines', c.badLines], ['responses_counted', c.responsesCounted],
    ['repeats_dropped', c.repeatsDropped], ['not_counted_events', c.notCountedEvents], ['without_id', c.withoutId], ['without_usage', c.withoutUsage],
    ['rejected', c.rejected], ['conflicts', c.conflicts], ['unknown_repo_responses', c.unknownRepoResponses],
    ['unknown_repo_tokens', c.unknownRepoTokens], ['main_or_detached_tokens', c.mainOrDetachedTokens],
    ['other_branch_tokens', c.otherBranchTokens], ['unpriced_tokens', c.unpricedTokens],
  ];
  writeCsv(
    'usage.csv',
    'repo,repo_source,branch,model,utc_day,engine,responses,input_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cache_write_unknown_tokens,output_tokens,total_tokens,unpriced_tokens,list_price_equivalent_usd,repo_unknown_reason',
    res.usageRows.map((r) => [
      r.repo, r.repoSource, r.branch, r.model, r.utcDay, r.engine, r.responses,
      r.input, r.cacheRead, r.cacheWrite5m, r.cacheWrite1h, r.cacheWriteUnknown,
      r.output, r.total, r.unpricedTokens, r.listPriceUsd === null ? '' : r.listPriceUsd.toFixed(6), r.repoUnknownReason,
    ]),
  );
  writeCsv(
    'active-sessions.csv',
    'utc_hour,repo,engine,session_kind,sessions_with_response,peak_concurrent_active',
    res.activeSessions.map((a) => [a.utcHour, a.repo, a.engine, a.kind, a.sessionsWithResponse, a.peakConcurrent]),
  );
  writeCsv('read-counts.csv', 'metric,value,detail', [
    ...metricPairs.map(([k, v]): [string, number, string] => [k, v, '']),
    ...c.fileIssues.map((i): [string, number, string] => [`file_issue:${i.kind}`, i.count, i.file]),
  ]);
}

export const fmtInt = (n: number): string => n.toLocaleString('en-US');
const fmtPrice = (v: number | null): string => (v === null ? 'unpriced' : `$${v.toFixed(2)}`);

export function renderTable(headers: string[], rows: string[][], rightFrom = 1): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const fmt = (r: string[]) => r.map((c, i) => (i >= rightFrom ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join('  ');
  return [fmt(headers), widths.map((n) => '-'.repeat(n)).join('  '), ...rows.map(fmt)].join('\n');
}

export function formatTerminalReport(res: UsageReportResult): string {
  const c = res.readCounts;
  const repoRow = (label: string, t: TokenTotals) => [
    label, fmtInt(t.responses), fmtInt(t.input), fmtInt(t.cacheRead),
    fmtInt(t.cacheWrite5m + t.cacheWrite1h + t.cacheWriteUnknown),
    fmtInt(t.output), fmtInt(t.total), fmtPrice(t.listPriceUsd),
  ];
  return [
    `Local Token Usage Report  [${res.since ?? 'all'} .. ${res.until ?? 'all'} (UTC)]`,
    res.priceAsOf
      ? `List price equivalent (as of ${res.priceAsOf}) — not money spent.`
      : 'No --prices file given — list price equivalent not computed (unpriced; not money spent).',
    'Note: Includes AgentFactory board workers; do not add these totals to the board\'s own figures.',
    `Note: Antigravity figures rest on an undocumented local SQLite/protobuf format verified against agy ${ANTIGRAVITY_VERIFIED_VERSION}.`,
    '', 'Per Repository:',
    renderTable(['Repository', 'Resp', 'Input', 'CacheRead', 'CacheWrite', 'Output', 'Total', 'List Price Eq.'], [...res.byRepo.map((r) => repoRow(r.repo, r)), repoRow('TOTAL', res.totals)], 1),
    '', 'Per Repository and Branch:',
    renderTable(['Repository', 'Branch', 'Resp', 'Total', 'List Price Eq.'], res.byRepoBranch.map((r) => [r.repo, r.branch, fmtInt(r.responses), fmtInt(r.total), fmtPrice(r.listPriceUsd)]), 2),
    '', 'Active Sessions per UTC Day (10m window after each response; kind "all" = main + exec without subagents):',
    'Note: An agent waiting for a long command is silent and not counted (lower bound).',
    renderTable(['UTC Day', 'Kind', 'Sessions', 'Peak Concurrent'], res.activeByDay.map((d) => [d.utcDay, d.kind, fmtInt(d.sessionsWithResponse), fmtInt(d.peakConcurrent)]), 2),
    '', 'Read & Audit Counts:',
    '  Note: file, bad-line, repeats-dropped, not-counted, without-id, without-usage, rejected, and conflict counts cover all files read; responses and tokens cover only the selected date range.',
    `  All files read: files=${fmtInt(c.filesRead)} | skipped(--since)=${fmtInt(c.filesSkippedBySince)} | unreadable=${fmtInt(c.unreadableFiles)} | incomplete=${fmtInt(c.incompleteFiles)} | unknown format=${fmtInt(c.unknownFormatFiles)} | bad lines=${fmtInt(c.badLines)}`,
    `  All files read: repeats dropped=${fmtInt(c.repeatsDropped)} | not counted=${fmtInt(c.notCountedEvents)} | without id=${fmtInt(c.withoutId)} | without usage=${fmtInt(c.withoutUsage)} | rejected=${fmtInt(c.rejected)} | conflicts=${fmtInt(c.conflicts)}`,
    `  Date range: responses=${fmtInt(c.responsesCounted)} | unknown repo=${fmtInt(c.unknownRepoResponses)} resp (${fmtInt(c.unknownRepoTokens)} tok) | main/detached=${fmtInt(c.mainOrDetachedTokens)} tok | other=${fmtInt(c.otherBranchTokens)} tok | unpriced=${fmtInt(c.unpricedTokens)} tok`,
    ...c.fileIssues.map((i) => `  Issue [${i.kind}] (${i.count}): ${i.file}`),
    `CSV output: ${res.outDir}`,
  ].join('\n');
}
