import { createReadStream, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createZstdDecompress } from 'node:zlib';
import { readAntigravitySessions } from './antigravity.js';
import { RepoResolver } from './repo.js';
import type { CompactRecord, Engine, FileIssue, ReadStats, ResolvedRepo, SessionKind } from './types.js';

export type Pools = { repos: ResolvedRepo[]; branches: string[]; models: string[] };
export type SessionMeta = { engine: Engine; id: string; parentId?: string; cwd?: string };
export type ReadMeta = { cwds: string[]; sessions: SessionMeta[] };
export type ReadAllResult = { records: CompactRecord[]; pools: Pools; stats: ReadStats; meta?: ReadMeta };
type StreamStatus = { badLines: number; incomplete: boolean; incompleteKind?: string; unreadableKind?: string };

const reqNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const optNum = (v: unknown): number | null => (v === undefined || v === null ? 0 : reqNum(v));
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const normBranch = (raw: unknown): string => { const b = str(raw); return !b ? 'unknown' : b === 'HEAD' ? 'detached' : b; };
const codexKind = (s: unknown): SessionKind =>
  s === 'exec' ? 'exec' : rec(s) && 'subagent' in rec(s)! ? 'subagent' : 'main';
const parseJsonObj = (line: string): Record<string, unknown> | undefined => {
  try { return rec(JSON.parse(line)); } catch { return undefined; }
};

function parseUsageNums(u: Record<string, unknown>, keys: readonly string[], reqCount: number): number[] | null {
  const out: number[] = [];
  for (let i = 0; i < keys.length; i++) {
    const n = i < reqCount ? reqNum(u[keys[i]!]) : optNum(u[keys[i]!]);
    if (n === null) return null;
    out.push(n);
  }
  return out;
}

function internStr(map: Map<string, number>, arr: string[] | null, value: string): number {
  const cur = map.get(value);
  if (cur !== undefined) return cur;
  const id = map.size;
  map.set(value, id);
  if (arr) arr.push(value);
  return id;
}

function walkMatching(dir: string, match: (name: string) => boolean, out: string[], issues: FileIssue[]): void {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch (err) {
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

function streamJsonLines(filePath: string, onObj: (obj: Record<string, unknown>) => void): Promise<StreamStatus> {
  return new Promise((resolve) => {
    let done = false, sawBytes = false, buf = '';
    const st: StreamStatus = { badLines: 0, incomplete: false };
    const dec = new StringDecoder('utf8');
    const finish = () => {
      if (done) return;
      done = true;
      const tail = (buf + dec.end()).trim();
      if (tail) {
        const obj = parseJsonObj(tail);
        if (obj) onObj(obj);
        else { st.incomplete = true; st.incompleteKind ??= 'truncated_line'; }
      }
      resolve(st);
    };
    const rs = createReadStream(filePath);
    const isZst = filePath.endsWith('.zst');
    const src = isZst ? rs.pipe(createZstdDecompress()) : rs;
    rs.on('error', (err: NodeJS.ErrnoException) => {
      if (!sawBytes) st.unreadableKind = err.code ?? 'read_error';
      else { st.incomplete = true; st.incompleteKind = 'read_interrupted'; }
      src.destroy();
      finish();
    });
    if (isZst) src.on('error', () => { st.incomplete = true; st.incompleteKind = 'zstd_error'; rs.destroy(); finish(); });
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
        else st.badLines++;
      }
      if (start > 0) buf = buf.slice(start);
    });
    src.on('end', finish);
  });
}

function dedupeRecord(map: Map<string, CompactRecord>, key: string, next: CompactRecord, stats: ReadStats, allowStreaming: boolean): void {
  const prev = map.get(key);
  if (!prev) { map.set(key, next); return; }
  stats.repeatsDropped++;
  const sameNonOut =
    prev.input === next.input && prev.cacheRead === next.cacheRead && prev.cacheWrite5m === next.cacheWrite5m &&
    prev.cacheWrite1h === next.cacheWrite1h && prev.cacheWriteUnknown === next.cacheWriteUnknown && Boolean(prev.unpriced) === Boolean(next.unpriced);
  if (sameNonOut && prev.output === next.output) {
    if (!prev.stopFinal && next.stopFinal) prev.stopFinal = true;
    return;
  }
  if (allowStreaming && sameNonOut && prev.fileIdx === next.fileIdx && !prev.stopFinal && next.output >= prev.output) {
    prev.output = next.output;
    prev.stopFinal = next.stopFinal;
    return;
  }
  stats.conflicts++;
  if (next.output > prev.output) map.set(key, next);
}

const CODEX_KEYS = ['input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'reasoning_output_tokens', 'total_tokens'] as const;
const CLAUDE_KEYS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const;

export async function readAllSessions(opts: {
  claudeDir: string;
  codexSessionsDir: string;
  codexArchivedDir: string;
  antigravityDir: string;
  sinceStartMs?: number;
  collectMeta?: boolean;
}): Promise<ReadAllResult> {
  const pools: Pools = { repos: [], branches: [], models: [] };
  const meta: ReadMeta | undefined = opts.collectMeta ? { cwds: [], sessions: [] } : undefined;
  const repoIdxMap = new Map<string, number>(), branchMap = new Map<string, number>(), modelMap = new Map<string, number>(), sessionMap = new Map<string, number>(), cwdMap = new Map<string, number>();
  const internCwd = (c?: string): number | undefined => (meta && c ? internStr(cwdMap, meta.cwds, c) : undefined);
  const trackSession = (idx: number, engine: Engine, id: string, parentId?: string, cwd?: string): void => {
    if (!meta) return;
    const cur = meta.sessions[idx];
    if (!cur) meta.sessions[idx] = { engine, id, ...(parentId ? { parentId } : {}), ...(cwd ? { cwd } : {}) };
    else { if (parentId && !cur.parentId) cur.parentId = parentId; if (cwd && !cur.cwd) cur.cwd = cwd; }
  };
  const internRepo = (r: ResolvedRepo): number => {
    const k = `${r.source}\0${r.unknownReason ?? ''}\0${r.repo}`;
    const cur = repoIdxMap.get(k);
    if (cur !== undefined) return cur;
    repoIdxMap.set(k, pools.repos.length);
    pools.repos.push(r);
    return pools.repos.length - 1;
  };
  const resolver = new RepoResolver();
  const stats: ReadStats = {
    filesRead: 0, filesSkippedBySince: 0, unreadableFiles: 0, incompleteFiles: 0, unknownFormatFiles: 0,
    badLines: 0, repeatsDropped: 0, notCountedEvents: 0, withoutId: 0, withoutUsage: 0, rejected: 0, conflicts: 0, fileIssues: [],
  };
  const addIssue = (file: string, kind: string, count = 1) => stats.fileIssues.push({ file, kind, count });
  let fileSeq = 0;
  const mtimeCutoff = opts.sinceStartMs !== undefined ? opts.sinceStartMs - 86_400_000 : undefined;

  const shouldRead = (filePath: string): boolean => {
    try {
      if (mtimeCutoff !== undefined && statSync(filePath).mtimeMs < mtimeCutoff) { stats.filesSkippedBySince++; return false; }
      return true;
    } catch (err) {
      stats.unreadableFiles++;
      addIssue(filePath, (err as NodeJS.ErrnoException).code ?? 'stat_error');
      return false;
    }
  };
  const recordIssues = (filePath: string, st: StreamStatus): void => {
    if (st.unreadableKind) { stats.unreadableFiles++; addIssue(filePath, st.unreadableKind); }
    else {
      stats.filesRead++;
      if (st.incomplete) { stats.incompleteFiles++; addIssue(filePath, st.incompleteKind ?? 'incomplete'); }
    }
    if (st.badLines > 0) { stats.badLines += st.badLines; addIssue(filePath, 'bad_json_line', st.badLines); }
  };

  // 1. Claude Code
  const claudeFiles: string[] = [];
  walkMatching(opts.claudeDir, (n) => n.endsWith('.jsonl'), claudeFiles, stats.fileIssues);
  const claudeMap = new Map<string, CompactRecord>();
  for (const filePath of claudeFiles) {
    if (!shouldRead(filePath)) continue;
    const fileIdx = ++fileSeq;
    const parts = filePath.split(/[\\/]/);
    const subAt = parts.indexOf('subagents');
    const kind: SessionKind = subAt >= 0 ? 'subagent' : 'main';
    const pathParent = subAt > 0 ? parts[subAt - 1] : undefined;
    recordIssues(filePath, await streamJsonLines(filePath, (obj) => {
      if (obj.type !== 'assistant') return;
      const msg = rec(obj.message);
      const u = rec(msg?.usage);
      if (!msg || !u) return;
      const model = str(msg.model) ?? 'unknown';
      if (model === '<synthetic>') return;
      const tsMs = Date.parse(str(obj.timestamp) ?? '');
      const vals = parseUsageNums(u, CLAUDE_KEYS, 2);
      if (!Number.isFinite(tsMs) || !vals) { stats.rejected++; return; }
      const cc = rec(u.cache_creation);
      const hasSplit = Boolean(cc && (cc.ephemeral_5m_input_tokens !== undefined || cc.ephemeral_1h_input_tokens !== undefined));
      const cw5 = hasSplit ? optNum(cc!.ephemeral_5m_input_tokens) : 0;
      const cw1 = hasSplit ? optNum(cc!.ephemeral_1h_input_tokens) : 0;
      if (cw5 === null || cw1 === null) { stats.rejected++; return; }
      const mid = str(msg.id);
      const rid = str(obj.requestId);
      const key = mid ? (rid ? `${mid}\0${rid}` : `mid:${mid}`) : (rid ? `rid:${rid}` : undefined);
      if (!key) { stats.withoutId++; return; }
      const [input, output, cacheRead, cwTotal] = vals as [number, number, number, number];
      if (hasSplit && cwTotal > 0 && cw5 + cw1 !== cwTotal) stats.conflicts++;
      const sid = str(obj.sessionId);
      const cwd = str(obj.cwd);
      const sidKey = kind === 'subagent' ? `claude:sub:${filePath}` : `claude:${sid ?? filePath}`;
      const sessionIdx = internStr(sessionMap, null, sidKey);
      trackSession(sessionIdx, 'claude', kind === 'subagent' ? filePath : (sid ?? filePath), kind === 'subagent' ? (sid ?? pathParent) : undefined, cwd);
      const cwdIdx = internCwd(cwd);
      dedupeRecord(claudeMap, key, {
        engine: 'claude', kind, fileIdx, tsMs, sessionIdx, ...(cwdIdx !== undefined ? { cwdIdx } : {}),
        repoIdx: internRepo(resolver.fromCwd(cwd)),
        branchIdx: internStr(branchMap, pools.branches, normBranch(obj.gitBranch)),
        modelIdx: internStr(modelMap, pools.models, model),
        stopFinal: msg.stop_reason !== null && msg.stop_reason !== undefined,
        input, cacheRead, cacheWrite5m: cw5, cacheWrite1h: cw1, cacheWriteUnknown: hasSplit ? 0 : cwTotal, output,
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
    const fileIdx = ++fileSeq;
    let sessionIdx = internStr(sessionMap, null, `codex:${filePath}`);
    let codexSid = filePath, codexParent: string | undefined;
    let kind: SessionKind = 'main', branch = 'unknown', lastModel = 'unknown';
    let cwd: string | undefined, repoUrl: string | undefined;
    let hasRecords = false, prevTotal: number | null = null, fileLegacyRepeats = 0, fileLegacyConflicts = 0;
    const fileRecordMatch = new Map<string, number>();
    const pendingLegacy: { key: string; matchKey: string; record: CompactRecord }[] = [];

    const makeCodexRec = (vals: number[], tsMs: number, model: string, isLegacy: boolean): CompactRecord => {
      const [rawIn, output, cr, cw] = vals as [number, number, number, number];
      const badSplit = cr + cw > rawIn;
      if (badSplit) { if (isLegacy) fileLegacyConflicts++; else stats.conflicts++; }
      const cwdIdx = internCwd(cwd);
      trackSession(sessionIdx, 'codex', codexSid, codexParent, cwd);
      const r: CompactRecord = {
        engine: 'codex', kind, sessionIdx, tsMs, fileIdx, stopFinal: true, ...(cwdIdx !== undefined ? { cwdIdx } : {}),
        repoIdx: internRepo(resolver.fromUrlOrCwd(repoUrl, cwd)),
        branchIdx: internStr(branchMap, pools.branches, branch),
        modelIdx: internStr(modelMap, pools.models, model),
        input: badSplit ? rawIn : rawIn - cr - cw,
        cacheRead: badSplit ? 0 : cr, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: badSplit ? 0 : cw, output,
      };
      if (badSplit) r.unpriced = true;
      return r;
    };

    recordIssues(filePath, await streamJsonLines(filePath, (obj) => {
      const p = rec(obj.payload);
      if (!p) return;
      if (obj.type === 'session_meta') {
        const sid = str(p.session_id) ?? str(p.id);
        if (sid) { codexSid = sid; sessionIdx = internStr(sessionMap, null, `codex:${sid}`); }
        cwd = str(p.cwd) ?? cwd;
        kind = codexKind(p.source);
        const sub = rec(rec(p.source)?.subagent);
        codexParent = str(rec(sub?.thread_spawn)?.parent_thread_id) ?? str(sub?.parent_thread_id) ?? str(sub?.parent) ?? codexParent;
        trackSession(sessionIdx, 'codex', codexSid, codexParent, cwd);
        const g = rec(p.git);
        repoUrl = str(g?.repository_url) ?? repoUrl;
        if (g?.branch !== undefined) branch = normBranch(g.branch);
      } else if (obj.type === 'turn_context') {
        lastModel = str(p.model) ?? lastModel;
        cwd = str(p.cwd) ?? cwd;
      } else if (obj.type === 'token_usage_record') {
        const u = rec(p.usage);
        const tsMs = Date.parse(str(obj.timestamp) ?? '');
        const vals = u ? parseUsageNums(u, CODEX_KEYS, 2) : null;
        if (!u || !Number.isFinite(tsMs) || !vals) { stats.rejected++; return; }
        const rid = str(p.response_id);
        if (!rid) { stats.withoutId++; return; }
        hasRecords = true;
        codexRecordSessions.add(sessionIdx);
        const mk = `${vals[0]},${vals[2]},${vals[1]}`;
        fileRecordMatch.set(mk, (fileRecordMatch.get(mk) ?? 0) + 1);
        dedupeRecord(codexRecords, rid, makeCodexRec(vals, tsMs, str(p.model) ?? lastModel, false), stats, false);
      } else if (obj.type === 'event_msg' && p.type === 'token_count' && p.info !== null && p.info !== undefined) {
        const info = rec(p.info);
        const last = rec(info?.last_token_usage);
        const tot = rec(info?.total_token_usage);
        const tsStr = str(obj.timestamp);
        const tsMs = Date.parse(tsStr ?? '');
        const lastVals = last ? parseUsageNums(last, CODEX_KEYS, 2) : null;
        const totVals = tot ? parseUsageNums(tot, CODEX_KEYS, 2) : null;
        const totalTok = reqNum(tot?.total_tokens);
        const lastTok = reqNum(last?.total_tokens);
        if (!lastVals || !totVals || totalTok === null || lastTok === null || !tsStr || !Number.isFinite(tsMs)) { stats.rejected++; return; }
        if (prevTotal !== null && totalTok === prevTotal) { fileLegacyRepeats++; return; }
        if (prevTotal !== null && (totalTok < prevTotal || totalTok - prevTotal !== lastTok)) fileLegacyConflicts++;
        prevTotal = totalTok;
        pendingLegacy.push({
          key: `${tsStr}\0${totVals.join(',')}\0${lastVals.join(',')}`,
          matchKey: `${lastVals[0]},${lastVals[2]},${lastVals[1]}`,
          record: makeCodexRec(lastVals, tsMs, lastModel, true),
        });
      }
    }));

    if (hasRecords) {
      for (const item of pendingLegacy) {
        const left = fileRecordMatch.get(item.matchKey) ?? 0;
        if (left > 0) fileRecordMatch.set(item.matchKey, left - 1);
        else stats.notCountedEvents++;
      }
    } else {
      stats.repeatsDropped += fileLegacyRepeats;
      stats.conflicts += fileLegacyConflicts;
      for (const item of pendingLegacy) {
        if (codexLegacy.has(item.key)) stats.repeatsDropped++;
        else codexLegacy.set(item.key, item.record);
      }
    }
  }

  // 3. Antigravity
  const agyMap = new Map<string, CompactRecord>();
  await readAntigravitySessions({
    antigravityDir: opts.antigravityDir, ...(mtimeCutoff !== undefined ? { mtimeCutoff } : {}),
    stats, resolver, nextFileIdx: () => ++fileSeq,
    emit: (r) => {
      const sessionIdx = internStr(sessionMap, null, r.kind === 'subagent' ? `antigravity:sub:${r.convId}` : `antigravity:${r.convId}`);
      trackSession(sessionIdx, 'antigravity', r.convId, r.parentId, r.cwd);
      const cwdIdx = internCwd(r.cwd);
      dedupeRecord(agyMap, r.respId, {
        engine: 'antigravity', kind: r.kind, fileIdx: r.fileIdx, tsMs: r.tsMs, stopFinal: true, sessionIdx, ...(cwdIdx !== undefined ? { cwdIdx } : {}),
        repoIdx: internRepo(r.repo), branchIdx: internStr(branchMap, pools.branches, normBranch(r.branch)),
        modelIdx: internStr(modelMap, pools.models, r.model),
        input: r.input, cacheRead: r.cacheRead, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, output: r.output,
      }, stats, false);
    },
  });

  const records: CompactRecord[] = [...claudeMap.values(), ...codexRecords.values(), ...agyMap.values()];
  for (const r of codexLegacy.values()) {
    if (codexRecordSessions.has(r.sessionIdx)) stats.notCountedEvents++;
    else records.push(r);
  }
  return meta ? { records, pools, stats, meta } : { records, pools, stats };
}
