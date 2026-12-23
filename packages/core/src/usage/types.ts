export type Engine = 'claude' | 'codex';
export type SessionKind = 'main' | 'subagent' | 'exec';
export type ActiveKind = SessionKind | 'all';
export type RepoSource = 'file' | 'inferred' | 'unknown';

export interface ModelPrice {
  input: number;
  cacheRead: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  output: number;
}

export interface PriceTable {
  asOf: string;
  models: Record<string, ModelPrice>;
}

export interface TokenTotals {
  responses: number;
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheWriteUnknown: number;
  output: number;
  total: number;
  unpricedTokens: number;
  listPriceUsd: number | null;
}

export type UsageRow = TokenTotals & { repo: string; repoSource: RepoSource; branch: string; model: string; utcDay: string; engine: Engine };
export type RepoSummaryRow = TokenTotals & { repo: string };
export type RepoBranchSummaryRow = TokenTotals & { repo: string; branch: string };
export type ActiveSessionRow = { utcHour: string; repo: string; engine: Engine; kind: ActiveKind; sessionsWithResponse: number; peakConcurrent: number };
export type ActiveDayRow = { utcDay: string; kind: ActiveKind; sessionsWithResponse: number; peakConcurrent: number };
export type FileIssue = { file: string; kind: string; count: number };

export interface ReadStats {
  filesRead: number;
  filesSkippedBySince: number;
  unreadableFiles: number;
  incompleteFiles: number;
  badLines: number;
  repeatsDropped: number;
  notCountedEvents: number;
  conflicts: number;
  fileIssues: FileIssue[];
}

export interface ReadCounts extends ReadStats {
  responsesCounted: number;
  unknownRepoResponses: number;
  unknownRepoTokens: number;
  mainOrDetachedTokens: number;
  otherBranchTokens: number;
  unpricedTokens: number;
}

export interface UsageReportOptions {
  since?: string;
  until?: string;
  pricesPath?: string;
  outDir: string;
  claudeDir?: string;
  codexSessionsDir?: string;
  codexArchivedDir?: string;
  writeFiles?: boolean;
}

export interface UsageReportResult {
  since?: string;
  until?: string;
  priceAsOf?: string;
  outDir: string;
  usageRows: UsageRow[];
  byRepo: RepoSummaryRow[];
  byRepoBranch: RepoBranchSummaryRow[];
  totals: TokenTotals;
  activeSessions: ActiveSessionRow[];
  activeByDay: ActiveDayRow[];
  readCounts: ReadCounts;
}

export interface CompactRecord {
  engine: Engine;
  kind: SessionKind;
  sessionIdx: number;
  tsMs: number;
  repoIdx: number;
  branchIdx: number;
  modelIdx: number;
  fileIdx: number;
  stopFinal: boolean;
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheWriteUnknown: number;
  output: number;
}

export class StringPool {
  readonly values: string[] = [];
  private readonly idx = new Map<string, number>();

  intern(value: string): number {
    const cur = this.idx.get(value);
    if (cur !== undefined) return cur;
    const id = this.values.length;
    this.values.push(value);
    this.idx.set(value, id);
    return id;
  }

  get(id: number): string {
    return this.values[id] ?? '';
  }
}
