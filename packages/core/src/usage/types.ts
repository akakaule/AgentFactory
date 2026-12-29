export type Engine = 'claude' | 'codex' | 'antigravity';
export type SessionKind = 'main' | 'subagent' | 'exec';
export type ActiveKind = SessionKind | 'all';
export type RepoSource = 'file' | 'inferred' | 'unknown';
export type ResolvedRepo = { repo: string; source: RepoSource; unknownReason?: string };
export type FileIssue = { file: string; kind: string; count: number };
export type ModelPrice = { input: number; cacheRead: number; cacheWrite5m?: number; cacheWrite1h?: number; output: number };
export type PriceTable = { asOf: string; models: Record<string, ModelPrice> };

export type TokenTotals = {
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
};

export type UsageRow = TokenTotals & { repo: string; repoSource: RepoSource; repoUnknownReason: string; branch: string; model: string; utcDay: string; engine: Engine };
export type RepoSummaryRow = TokenTotals & { repo: string };
export type RepoBranchSummaryRow = TokenTotals & { repo: string; branch: string };
export type ActiveSessionRow = { utcHour: string; repo: string; engine: Engine; kind: ActiveKind; sessionsWithResponse: number; peakConcurrent: number };
export type ActiveDayRow = { utcDay: string; kind: ActiveKind; sessionsWithResponse: number; peakConcurrent: number };

export type ReadStats = {
  filesRead: number;
  filesSkippedBySince: number;
  unreadableFiles: number;
  incompleteFiles: number;
  unknownFormatFiles: number;
  badLines: number;
  repeatsDropped: number;
  notCountedEvents: number;
  withoutId: number;
  withoutUsage: number;
  rejected: number;
  conflicts: number;
  fileIssues: FileIssue[];
};

export type ReadCounts = ReadStats & {
  responsesCounted: number;
  unknownRepoResponses: number;
  unknownRepoTokens: number;
  mainOrDetachedTokens: number;
  otherBranchTokens: number;
  unpricedTokens: number;
};

export type UsageReportOptions = {
  since?: string;
  until?: string;
  pricesPath?: string;
  outDir: string;
  claudeDir?: string;
  codexSessionsDir?: string;
  codexArchivedDir?: string;
  antigravityDir?: string;
  writeFiles?: boolean;
};

export type UsageReportResult = {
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
};

export type CompactRecord = {
  engine: Engine; kind: SessionKind; sessionIdx: number; tsMs: number;
  repoIdx: number; branchIdx: number; modelIdx: number; fileIdx: number; cwdIdx?: number;
  stopFinal: boolean; unpriced?: boolean;
  input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; cacheWriteUnknown: number; output: number;
};
