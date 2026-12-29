import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readAllSessions } from './readers.js';
import { isInsideGitWorkTree } from './repo.js';
import { buildUsageReport, loadPriceTable, writeCsvReports } from './report.js';
import type { UsageReportOptions, UsageReportResult } from './types.js';

export { ACTIVE_WINDOW_MS } from './active.js';
export { isInsideGitWorkTree, normalizeRepoUrl } from './repo.js';
export { formatPrUsageReport, generatePrUsageReport, verifyControlSums } from './prs.js';
export type * from './prs.js';
export { addUsageToTotals, formatTerminalReport, loadPriceTable, summarizeLocalUsageMonth, type LocalUsageBucket, type LocalUsageMonthSummary, type LocalUsageProjectRow } from './report.js';
export { PUBLIC_LIST_PRICES } from './prices.js';
export * from './daily.js';
export type * from './types.js';

export function parseUtcDateMs(value: string, label: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`Invalid ${label} date "${value}" (expected YYYY-MM-DD).`);
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid ${label} date "${value}" (not a real calendar date).`);
  }
  return ms;
}

export async function generateUsageReport(options: UsageReportOptions): Promise<UsageReportResult> {
  const outDir = resolve(options.outDir);
  if (isInsideGitWorkTree(outDir)) {
    throw new Error(`Refusing --out inside a git work tree (${outDir}): output may contain customer repository names.`);
  }
  const sinceMs = options.since !== undefined ? parseUtcDateMs(options.since, '--since') : undefined;
  const untilMs = options.until !== undefined ? parseUtcDateMs(options.until, '--until') : undefined;
  if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
    throw new Error(`Invalid date range: --since (${options.since}) is after --until (${options.until}).`);
  }
  const prices = options.pricesPath !== undefined ? loadPriceTable(options.pricesPath) : undefined;
  const home = homedir();
  const read = await readAllSessions({
    claudeDir: options.claudeDir ?? join(home, '.claude', 'projects'),
    codexSessionsDir: options.codexSessionsDir ?? join(home, '.codex', 'sessions'),
    codexArchivedDir: options.codexArchivedDir ?? join(home, '.codex', 'archived_sessions'),
    antigravityDir: options.antigravityDir ?? join(home, '.gemini', 'antigravity-cli'),
    ...(sinceMs !== undefined ? { sinceStartMs: sinceMs } : {}),
  });
  const result = buildUsageReport(read, {
    outDir,
    ...(options.since !== undefined ? { since: options.since } : {}),
    ...(options.until !== undefined ? { until: options.until } : {}),
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    ...(untilMs !== undefined ? { untilEndMs: untilMs + 86_400_000 } : {}),
    ...(prices !== undefined ? { prices } : {}),
  });
  if (options.writeFiles !== false) writeCsvReports(outDir, result);
  return result;
}
