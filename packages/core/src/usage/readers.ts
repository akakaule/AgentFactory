import { createReadStream, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createZstdDecompress } from 'node:zlib';
import { RepoResolver, type ResolvedRepo } from './repo.js';
import { StringPool, type CompactRecord, type FileIssue, type ReadStats, type RepoSource, type SessionKind } from './types.js';

export type Pools = { repo: StringPool; repoSource: RepoSource[]; branch: StringPool; model: StringPool; file: StringPool; session: StringPool };
export type ReadAllResult = { records: CompactRecord[]; pools: Pools; stats: ReadStats };
type StreamStatus = { badLines: number; incomplete: boolean; incompleteKind?: string; unreadableKind?: string };

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const normBranch = (raw: unknown): string => {
  const b = str(raw);
  return !b ? 'unknown' : b === 'HEAD' ? 'detached' : b;
};
const usageSig = (u: Record<string, unknown>): string =>
  [u.input_tokens, u.cached_input_tokens, u.cache_write_input_tokens, u.output_tokens, u.reasoning_output_tokens, u.total_tokens]
    .map(num)
    .join(',');
const codexKind = (s: unknown): SessionKind =>
  s === 'exec' ? 'exec' : rec(s) && 'subagent' in rec(s)! ? 'subagent' : 'main';
export const repoNameOf = (pools: Pools, repoIdx: number): string => {
  const raw = pools.repo.get(repoIdx);
  const sep = raw.indexOf('\0');
  return sep >= 0 ? raw.slice(sep + 1) : raw;
};

function walkMatching(dir: string, match: (name: string) => boolean, out: string[], issues: FileIssue[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') issues.push({ file: dir, kind: code ?? 'unreadable_dir', count: 1 });
    return;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walkMatching(full, match, out, issues);
    else if (e.isFile() && match(e.name)) out.push(full);
  }
}

function parseJsonObj(line: string): Record<string, unknown> | undefined {
  try { return rec(JSON.parse(line)); } catch { return undefined; }
}

function streamJsonLines(filePath: string, onObj: (obj: Record<string, unknown>) => void): Promise<StreamStatus> {
  return new Promise((resolve) => {
    let done = false;
    let sawBytes = false;
    let badLines = 0;
    let incomplete = false;
    let buf = '';
    let incompleteKind: string | undefined;
    let unreadableKind: string | undefined;
    const dec = new StringDecoder('utf8');

    const finish = () => {
      if (done) return;
      done = true;
      const tail = (buf + dec.end()).trim();
      if (tail) {
        const obj = parseJsonObj(tail);
        if (obj) onObj(obj);
        else {
          incomplete = true;
          incompleteKind ??= 'truncated_line';
        }
      }
      const st: StreamStatus = { badLines, incomplete };
      if (incompleteKind !== undefined) st.incompleteKind = incompleteKind;
      if (unreadableKind !== undefined) st.unreadableKind = unreadableKind;
      resolve(st);
    };

    const rs = createReadStream(filePath);
    const isZst = filePath.endsWith('.zst');
    const src = isZst ? rs.pipe(createZstdDecompress()) : rs;
    rs.on('error', (err: NodeJS.ErrnoException) => {
      if (!sawBytes) unreadableKind = err.code ?? 'read_error';
      else {
        incomplete = true;
        incompleteKind = 'read_interrupted';
      }
      src.destroy();
      finish();
    });
    if (isZst) {
      src.on('error', () => {
        incomplete = true;
        incompleteKind = 'zstd_error';
        rs.destroy();
        finish();
      });
    }
    src.on('data', (chunk: Buffer) => {
      sawBytes = true;
      const scanFrom = buf.length;
      buf += dec.write(chunk);
      let start = 0;
      for (let nl = buf.indexOf('\n', scanFrom); nl >= 0; nl = buf.indexOf('\n', start)) {
        const line = buf.slice(start, nl).trim();
        start = nl + 1;
        if (!line) continue;
        const obj = parseJsonObj(line);
        if (obj) onObj(obj);
        else badLines++;
      }
      if (start > 0) buf = buf.slice(start);
    });
    src.on('end', finish);
  });
}

function dedupeRecord(
  map: Map<string, CompactRecord>,
  key: string,
  next: CompactRecord,
  stats: ReadStats,
  allowStreamingGrowth: boolean,
): void {
  const prev = map.get(key);
  if (!prev) {
    map.set(key, next);
    return;
  }
  stats.repeatsDropped++;
  const sameNonOut =
    prev.input === next.input &&
    prev.cacheRead === next.cacheRead &&
    prev.cacheWrite5m === next.cacheWrite5m &&
    prev.cacheWrite1h === next.cacheWrite1h &&
    prev.cacheWriteUnknown === next.cacheWriteUnknown;

  if (sameNonOut && prev.output === next.output) {
    if (!prev.stopFinal && next.stopFinal) prev.stopFinal = true;
    return;
  }
  if (allowStreamingGrowth && sameNonOut && prev.fileIdx === next.fileIdx && !prev.stopFinal && next.output >= prev.output) {
    prev.output = next.output;
    prev.stopFinal = next.stopFinal;
    return;
  }
  stats.conflicts++;
  if (next.output > prev.output) map.set(key, next);
}

export async function readAllSessions(opts: {
  claudeDir: string;
  codexSessionsDir: string;
  codexArchivedDir: string;
  sinceStartMs?: number;
}): Promise<ReadAllResult> {
  const pools: Pools = {
    repo: new StringPool(), repoSource: [], branch: new StringPool(),
    model: new StringPool(), file: new StringPool(), session: new StringPool(),
  };
  const internRepo = (r: ResolvedRepo) => {
    const id = pools.repo.intern(`${r.source}\0${r.repo}`);
    pools.repoSource[id] = r.source;
    return id;
  };
  const resolver = new RepoResolver();
  const stats: ReadStats = {
    filesRead: 0, filesSkippedBySince: 0, unreadableFiles: 0, incompleteFiles: 0,
    badLines: 0, repeatsDropped: 0, notCountedEvents: 0, conflicts: 0, fileIssues: [],
  };
  let seq = 0;
  const mtimeCutoff = opts.sinceStartMs !== undefined ? opts.sinceStartMs - 86_400_000 : undefined;

  const shouldRead = (filePath: string): boolean => {
    try {
      if (mtimeCutoff !== undefined && statSync(filePath).mtimeMs < mtimeCutoff) {
        stats.filesSkippedBySince++;
        return false;
      }
      return true;
    } catch (err) {
      stats.unreadableFiles++;
      stats.fileIssues.push({ file: filePath, kind: (err as NodeJS.ErrnoException).code ?? 'stat_error', count: 1 });
      return false;
    }
  };

  const recordIssues = (filePath: string, st: StreamStatus): void => {
    if (st.unreadableKind) {
      stats.unreadableFiles++;
      stats.fileIssues.push({ file: filePath, kind: st.unreadableKind, count: 1 });
    } else {
      stats.filesRead++;
      if (st.incomplete) {
        stats.incompleteFiles++;
        stats.fileIssues.push({ file: filePath, kind: st.incompleteKind ?? 'incomplete', count: 1 });
      }
    }
    if (st.badLines > 0) {
      stats.badLines += st.badLines;
      stats.fileIssues.push({ file: filePath, kind: 'bad_json_line', count: st.badLines });
    }
  };

  // 1. Claude Code
  const claudeFiles: string[] = [];
  walkMatching(opts.claudeDir, (n) => n.endsWith('.jsonl'), claudeFiles, stats.fileIssues);
  const claudeMap = new Map<string, CompactRecord>();

  for (const filePath of claudeFiles) {
    if (!shouldRead(filePath)) continue;
    const fileIdx = pools.file.intern(filePath);
    const kind: SessionKind = filePath.split(/[\\/]/).includes('subagents') ? 'subagent' : 'main';

    recordIssues(filePath, await streamJsonLines(filePath, (obj) => {
      if (obj.type !== 'assistant') return;
      const msg = rec(obj.message);
      const u = rec(msg?.usage);
      const model = str(msg?.model) ?? 'unknown';
      const tsMs = Date.parse(str(obj.timestamp) ?? '');
      if (!msg || !u || model === '<synthetic>' || !Number.isFinite(tsMs)) return;

      const cwTotal = num(u.cache_creation_input_tokens);
      const cc = rec(u.cache_creation);
      const hasSplit = Boolean(cc && (typeof cc.ephemeral_5m_input_tokens === 'number' || typeof cc.ephemeral_1h_input_tokens === 'number'));
      const cw5 = hasSplit ? num(cc!.ephemeral_5m_input_tokens) : 0;
      const cw1 = hasSplit ? num(cc!.ephemeral_1h_input_tokens) : 0;
      if (hasSplit && cwTotal > 0 && cw5 + cw1 !== cwTotal) stats.conflicts++;

      const mid = str(msg.id);
      const rid = str(obj.requestId);
      const key = mid && rid ? `${mid}\0${rid}` : `a:${fileIdx}:${++seq}`;
      dedupeRecord(claudeMap, key, {
        engine: 'claude', kind, fileIdx, tsMs,
        sessionIdx: pools.session.intern(str(obj.sessionId) ?? basename(filePath)),
        repoIdx: internRepo(resolver.fromCwd(str(obj.cwd))),
        branchIdx: pools.branch.intern(normBranch(obj.gitBranch)),
        modelIdx: pools.model.intern(model),
        stopFinal: msg.stop_reason !== null && msg.stop_reason !== undefined,
        input: num(u.input_tokens), cacheRead: num(u.cache_read_input_tokens),
        cacheWrite5m: cw5, cacheWrite1h: cw1, cacheWriteUnknown: hasSplit ? 0 : cwTotal,
        output: num(u.output_tokens),
      }, stats, true);
    }));
  }

  // 2. Codex (.jsonl and .jsonl.zst in both sessions and archived_sessions)
  const codexFiles: string[] = [];
  walkMatching(opts.codexSessionsDir, (n) => n.startsWith('rollout-') && (n.endsWith('.jsonl') || n.endsWith('.jsonl.zst')), codexFiles, stats.fileIssues);
  walkMatching(opts.codexArchivedDir, (n) => n.endsWith('.jsonl') || n.endsWith('.jsonl.zst'), codexFiles, stats.fileIssues);

  const codexRecords = new Map<string, CompactRecord>();
  const codexLegacy = new Map<string, CompactRecord>();
  const codexRecordSessions = new Set<number>();

  for (const filePath of codexFiles) {
    if (!shouldRead(filePath)) continue;
    const fileIdx = pools.file.intern(filePath);
    let sessionIdx = pools.session.intern(basename(filePath));
    let kind: SessionKind = 'main';
    let cwd: string | undefined;
    let repoUrl: string | undefined;
    let branch = 'unknown';
    let lastModel = 'unknown';
    let hasRecords = false;
    let prevTotal: number | null = null;
    let fileLegacyRepeats = 0;
    let fileLegacyConflicts = 0;
    const pendingLegacy: { key: string; record: CompactRecord }[] = [];

    const makeCodexRec = (u: Record<string, unknown>, tsMs: number, model: string, isLegacy: boolean): CompactRecord => {
      const rawIn = num(u.input_tokens);
      const cr = num(u.cached_input_tokens);
      const cw = num(u.cache_write_input_tokens);
      if (cr + cw > rawIn) {
        if (isLegacy) fileLegacyConflicts++;
        else stats.conflicts++;
      }
      return {
        engine: 'codex', kind, sessionIdx, tsMs, fileIdx, stopFinal: true,
        repoIdx: internRepo(resolver.fromUrlOrCwd(repoUrl, cwd)),
        branchIdx: pools.branch.intern(branch),
        modelIdx: pools.model.intern(model),
        input: Math.max(0, rawIn - cr - cw), cacheRead: cr,
        cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: cw, output: num(u.output_tokens),
      };
    };

    recordIssues(filePath, await streamJsonLines(filePath, (obj) => {
      const p = rec(obj.payload);
      if (!p) return;
      if (obj.type === 'session_meta') {
        const sid = str(p.session_id) ?? str(p.id);
        if (sid) sessionIdx = pools.session.intern(sid);
        cwd = str(p.cwd) ?? cwd;
        kind = codexKind(p.source);
        const g = rec(p.git);
        repoUrl = str(g?.repository_url) ?? repoUrl;
        if (g?.branch !== undefined) branch = normBranch(g.branch);
      } else if (obj.type === 'turn_context') {
        lastModel = str(p.model) ?? lastModel;
        cwd = str(p.cwd) ?? cwd;
      } else if (obj.type === 'token_usage_record') {
        hasRecords = true;
        codexRecordSessions.add(sessionIdx);
        const u = rec(p.usage);
        const tsMs = Date.parse(str(obj.timestamp) ?? '');
        if (!u || !Number.isFinite(tsMs)) return;
        const rid = str(p.response_id) ?? `a:${fileIdx}:${++seq}`;
        dedupeRecord(codexRecords, rid, makeCodexRec(u, tsMs, str(p.model) ?? lastModel, false), stats, false);
      } else if (obj.type === 'event_msg' && p.type === 'token_count' && !hasRecords) {
        const info = rec(p.info);
        const last = rec(info?.last_token_usage);
        const tot = rec(info?.total_token_usage);
        const tsStr = str(obj.timestamp);
        const tsMs = Date.parse(tsStr ?? '');
        if (!last || !tot || !tsStr || !Number.isFinite(tsMs)) return;
        const totalTok = num(tot.total_tokens);
        const lastTok = num(last.total_tokens);
        if (prevTotal !== null && totalTok === prevTotal) {
          fileLegacyRepeats++;
          return;
        }
        if (prevTotal !== null && (totalTok < prevTotal || totalTok - prevTotal !== lastTok)) {
          fileLegacyConflicts++;
        }
        prevTotal = totalTok;
        pendingLegacy.push({
          key: `${tsStr}\0${usageSig(tot)}\0${usageSig(last)}`,
          record: makeCodexRec(last, tsMs, lastModel, true),
        });
      }
    }));

    if (!hasRecords) {
      stats.repeatsDropped += fileLegacyRepeats;
      stats.conflicts += fileLegacyConflicts;
      for (const item of pendingLegacy) {
        if (codexLegacy.has(item.key)) stats.repeatsDropped++;
        else codexLegacy.set(item.key, item.record);
      }
    }
  }

  const records: CompactRecord[] = [...claudeMap.values(), ...codexRecords.values()];
  for (const r of codexLegacy.values()) {
    if (codexRecordSessions.has(r.sessionIdx)) stats.notCountedEvents++;
    else records.push(r);
  }
  return { records, pools, stats };
}
