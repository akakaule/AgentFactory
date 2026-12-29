import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import { MODEL_ID_PATTERN } from '../agentModels.js';
import type { DB } from '../db.js';
import { ValidationError } from '../errors.js';
import { resolveHost } from '../host.js';
import { listSupervisors } from '../ops/supervisorHeartbeat.js';
import { EXECUTION_LEASE_MS } from '../repo/execution.js';
import { getKv, setKv } from '../repo/kv.js';
import { nowIso } from '../time.js';
import { parse } from '../validate.js';
import { readAllSessions, type SessionMeta } from './readers.js';
import type { Engine, ResolvedRepo } from './types.js';

export const LOCAL_USAGE_KV_KEY = 'local_usage', DAY_GRACE_MS = 3_600_000, MAX_NAME_RULES = 100, MAX_BOARD_FOLDERS = 10, MAX_SETTING_BYTES = 32_768;
const DAY_MS = 86_400_000, DAY_RE = /^\d{4}-\d{2}-\d{2}$/, TMP_RE = /^\d{4}-\d{2}-\d{2}\.json\.\d+\.tmp$/, AGY_TMP_RE = /^af-agy-[A-Za-z0-9]{6}$/, DRIVE_RE = /^[a-zA-Z]:$/;
const USER_HOME_RE = /^(?:[a-z]:\/users|\/(?:users|home))\/[^/]+$/i, UNSAFE_PROJ_RE = /[\\@]|(?:^|[^a-zA-Z])[a-zA-Z]:/, WIN_RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']), WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

export interface UsageNameRule { pattern: string; project: string }
export interface LocalUsageSettings { enabled: boolean; since: string | null; nameRules: UsageNameRule[]; boardFolders: string[] }
export interface DayUsageRow {
  project: string; program: Engine; model: string; onBoard: boolean;
  input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; cacheWriteUnknown: number; output: number; responses: number;
}
export interface DayUsageFile {
  version: 1; day: string; readAt: string; rows: DayUsageRow[];
  /** Incomplete/unreadable sources across the whole pass (not scoped to one day). */
  incompleteSources: number; unknownProjectResponses: number;
  /** Board runs on this host that could not be matched for certain; uncertain does not mean wrong, and boardFolders with the board's worker clone recognises such runs anyway. */
  boardRunsUncertain: number;
}
export interface ReadDayUsageOptions {
  db: DB; outDir: string; reviewerLogDirs?: readonly string[]; boardFolders?: readonly string[]; nameRules?: readonly UsageNameRule[];
  claudeDir?: string; codexSessionsDir?: string; codexArchivedDir?: string; antigravityDir?: string; host?: string | null; now?: () => string;
}

export const isRealUtcDay = (v: string): boolean => DAY_RE.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00.000Z`)) && new Date(`${v}T00:00:00.000Z`).toISOString().slice(0, 10) === v;
export const latestEligibleUtcDay = (nowMs = Date.now()): string => new Date(Date.parse(`${new Date(nowMs - DAY_GRACE_MS).toISOString().slice(0, 10)}T00:00:00.000Z`) - DAY_MS).toISOString().slice(0, 10);
const settingsSchema = z.object({
  enabled: z.boolean(),
  since: z.string().refine(isRealUtcDay, 'since must be a valid YYYY-MM-DD date').nullable(),
  nameRules: z.array(z.object({ pattern: z.string().trim().min(1).max(200), project: z.string().trim().min(1).max(200) }).strict()).max(MAX_NAME_RULES),
  boardFolders: z.array(z.string().trim().min(1).max(400).refine(isAbsolute, 'board folder must be an absolute path')).max(MAX_BOARD_FOLDERS).default([]),
}).strict();
const defaultSettings = (): LocalUsageSettings => ({ enabled: false, since: null, nameRules: [], boardFolders: [] });

export function getLocalUsageSettings(db: DB): LocalUsageSettings {
  const raw = getKv(db, LOCAL_USAGE_KV_KEY);
  try { const r = raw === null ? null : settingsSchema.safeParse(JSON.parse(raw)); return r?.success ? r.data : defaultSettings(); }
  catch { return defaultSettings(); }
}

export function setLocalUsageSettings(db: DB, input: unknown): LocalUsageSettings {
  const value = parse(settingsSchema, input) as LocalUsageSettings;
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, 'utf8') > MAX_SETTING_BYTES) throw new ValidationError(`local usage setting exceeds ${MAX_SETTING_BYTES} bytes`);
  setKv(db, LOCAL_USAGE_KV_KEY, json);
  return value;
}

/** Plain `*` wildcard match (case-insensitive, normalized slashes), O(N*M) with no RegExp. */
export function wildcardMatch(pattern: string, text: string): boolean {
  const p = pattern.replace(/\\/g, '/').toLowerCase(), s = text.replace(/\\/g, '/').toLowerCase();
  let pi = 0, si = 0, star = -1, match = 0;
  while (si < s.length) {
    if (pi < p.length && p[pi] === s[si]) { pi++; si++; }
    else if (pi < p.length && p[pi] === '*') { star = pi++; match = si; }
    else if (star >= 0) { pi = star + 1; si = ++match; }
    else return false;
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

const normRawPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const guardProject = (p: string) => (UNSAFE_PROJ_RE.test(p) ? 'unknown project' : p);

export function resolveProjectName(repo: ResolvedRepo, cwd: string | undefined, rules: readonly UsageNameRule[], homeDir = homedir()): string {
  const localPath = repo.repo.startsWith('local:') ? repo.repo.slice(6) : undefined;
  const targets = [cwd, repo.source !== 'unknown' ? repo.repo : undefined, localPath].filter((x): x is string => Boolean(x));
  for (const r of rules) if (targets.some((t) => wildcardMatch(r.pattern, t))) return r.project;
  if (repo.source === 'unknown') return 'unknown project';
  if (localPath !== undefined) {
    const clean = normRawPath(localPath);
    if (!clean || clean === normRawPath(homeDir) || USER_HOME_RE.test(clean)) return 'unknown project';
    const last = localPath.replace(/[\\/]+$/, '').split(/[\\/]+/).pop() ?? '';
    return !last || DRIVE_RE.test(last) ? 'unknown project' : guardProject(`local:${last}`);
  }
  if (repo.repo.startsWith('github.com/') || repo.repo.startsWith('dev.azure.com/')) return guardProject(repo.repo);
  const parts = repo.repo.split(/[\\/]+/).filter(Boolean);
  const host = parts[0]?.replace(/^.*@/, '').replace(/:\d+$/, '') ?? '', last = parts[parts.length - 1] ?? '';
  return parts.length >= 2 && host && last ? guardProject(`${host}/${last}`) : 'unknown project';
}

export function hasActiveBoardWork(db: DB, now: () => string = nowIso): boolean {
  const cutoff = new Date(Date.parse(now()) - EXECUTION_LEASE_MS).toISOString();
  return Boolean(
    db.prepare('SELECT 1 FROM agent_session WHERE ended_at IS NULL LIMIT 1').get()
    || db.prepare("SELECT 1 FROM task_execution WHERE state IN ('reserved','running') AND COALESCE(heartbeat_at, reserved_at) > ? LIMIT 1").get(cutoff)
    || listSupervisors(db, now).some((s) => s.healthy && (s.kind === 'dispatcher' || s.kind === 'reviewer') && s.inFlight > 0),
  );
}

/** Extract only the real session id from a Codex or Antigravity transcript start event. */
export function extractStartEventSessionId(engine: string, raw: string): string | null {
  for (let pos = 0, n = 0; n < 20 && pos < raw.length; n++) {
    const nl = raw.indexOf('\n', pos);
    const line = (nl < 0 ? raw.slice(pos) : raw.slice(pos, nl)).trim();
    pos = nl < 0 ? raw.length : nl + 1;
    if (line[0] !== '{') continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      const id = engine === 'codex' && o['type'] === 'thread.started' ? o['thread_id']
        : engine === 'antigravity' && o['type'] === 'init' ? o['sessionId'] : null;
      if (typeof id === 'string' && id.trim()) return id.trim();
    } catch { /* ignore partial/non-JSON line */ }
  }
  return null;
}

interface TrRow { id: number; task_id: number; attempt: number; engine: string; session_id: string | null; state: string; raw_gz: Uint8Array | null; live_buf: string | null; started_at: string; updated_at: string }

function transcriptRealId(r: TrRow): string | null {
  if (r.engine === 'claude') return r.session_id?.trim() || null;
  if (r.engine !== 'codex' && r.engine !== 'antigravity') return null;
  let raw = '';
  if (r.state === 'final' && r.raw_gz) { try { raw = gunzipSync(Buffer.from(r.raw_gz)).toString('utf8'); } catch { return null; } }
  else if (r.live_buf) raw = r.live_buf;
  return raw ? extractStartEventSessionId(r.engine, raw) : null;
}

export function collectBoardSessions(db: DB, minStartMs: number, maxEndMs: number, days: readonly string[], host: string | null = resolveHost()): { ids: Set<string>; uncertainByDay: Map<string, number> } {
  const winStart = new Date(minStartMs - 7 * DAY_MS).toISOString(), winEnd = new Date(maxEndMs + DAY_MS).toISOString();
  const minIso = new Date(minStartMs).toISOString(), maxIso = new Date(maxEndMs).toISOString(), myHost = host?.toLowerCase() ?? null;
  const claudeRows = db.prepare("SELECT DISTINCT session_id FROM task_transcript WHERE engine = 'claude' AND session_id IS NOT NULL").all() as { session_id: string }[];
  const ids = new Set<string>(claudeRows.map((r) => r.session_id.trim()).filter(Boolean));
  const winTrs = db.prepare('SELECT id, task_id, attempt, engine, session_id, state, raw_gz, live_buf, started_at, updated_at FROM task_transcript WHERE started_at < ? AND updated_at >= ?').all(winEnd, winStart) as unknown as TrRow[];
  const trIds = new Map<number, string | null>();
  for (const tr of winTrs) { const rid = transcriptRealId(tr); trIds.set(tr.id, rid); if (rid) ids.add(rid); }
  const allRuns = db.prepare(
    'SELECT s.id, s.task_id, s.label, s.host, s.started_at, s.ended_at, e.attempt FROM agent_session s LEFT JOIN task_execution e ON e.id = s.execution_id WHERE (s.started_at < ? AND (s.ended_at IS NULL OR s.ended_at >= ?)) OR s.task_id IN (SELECT DISTINCT task_id FROM task_transcript WHERE started_at < ? AND updated_at >= ?)',
  ).all(maxIso, minIso, winEnd, winStart) as { id: number; task_id: number; label: string | null; host: string | null; started_at: string; ended_at: string | null; attempt: number | null }[];
  const runAtt = (s: { attempt: number | null; label: string | null }) => s.attempt ?? (s.label ? Number(/-a(\d+)$/.exec(s.label)?.[1] ?? NaN) : NaN);
  const byAtt = new Map<string, number>();
  for (const s of allRuns) { const a = runAtt(s); if (Number.isInteger(a)) byAtt.set(`${s.task_id}:${a}`, (byAtt.get(`${s.task_id}:${a}`) ?? 0) + 1); }
  const certainRuns = new Set<number>(), matchedTr = new Set<number>();
  for (const tr of winTrs) {
    const matches = allRuns.filter((s) => s.task_id === tr.task_id && (Number.isInteger(runAtt(s)) ? runAtt(s) === tr.attempt : tr.started_at <= (s.ended_at ?? winEnd) && tr.updated_at >= s.started_at));
    if (matches.length > 0) matchedTr.add(tr.id);
    if (matches.length === 1 && trIds.get(tr.id)) {
      const only = matches[0]!, a = runAtt(only);
      if (!Number.isInteger(a) || byAtt.get(`${only.task_id}:${a}`) === 1) certainRuns.add(only.id);
    }
  }
  const uncertainByDay = new Map<string, number>();
  for (const day of days) {
    const dayStart = `${day}T00:00:00.000Z`, dayEnd = new Date(Date.parse(dayStart) + DAY_MS).toISOString();
    let uncertain = 0;
    for (const s of allRuns) {
      if (s.started_at >= dayEnd || (s.ended_at !== null && s.ended_at < dayStart)) continue;
      if (s.host !== null && (myHost === null || s.host.toLowerCase() !== myHost)) continue;
      if (!certainRuns.has(s.id)) uncertain++;
    }
    for (const tr of winTrs) if (!matchedTr.has(tr.id) && tr.updated_at >= dayStart && tr.started_at < dayEnd && !trIds.get(tr.id)) uncertain++;
    uncertainByDay.set(day, uncertain);
  }
  return { ids, uncertainByDay };
}

const normDir = (p: string): string => { const s = resolve(p).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? s.toLowerCase() : s; };
const inAnyDir = (cwd: string | undefined, dirs: readonly string[]): boolean => Boolean(cwd && dirs.length && dirs.some((d) => { const c = normDir(cwd); return c === d || c.startsWith(`${d}/`); }));

export function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data) + '\n', 'utf8');
    for (let i = 0; ; i++) {
      try { renameSync(tmp, filePath); return; }
      catch (err) {
        if (process.platform !== 'win32' || !WIN_RETRY.has((err as NodeJS.ErrnoException).code ?? '') || i >= 5) throw err;
        Atomics.wait(WAIT_BUF, 0, 0, 10 * (i + 1));
      }
    }
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function cleanupStaleTemps(usageDir: string, tmpRoot = tmpdir(), maxAgeMs = DAY_GRACE_MS, nowMs = Date.now()): void {
  const sweep = (dir: string, ok: (e: { name: string; isDirectory(): boolean; isFile(): boolean }) => boolean) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!ok(e)) continue;
      const p = join(dir, e.name);
      try { if (nowMs - statSync(p).mtimeMs >= maxAgeMs) rmSync(p, { recursive: e.isDirectory(), force: true }); } catch { /* ignore */ }
    }
  };
  sweep(tmpRoot, (e) => e.isDirectory() && AGY_TMP_RE.test(e.name));
  sweep(usageDir, (e) => e.isFile() && TMP_RE.test(e.name));
}

export async function readDaysUsage(days: readonly string[], opts: ReadDayUsageOptions): Promise<DayUsageFile[]> {
  const uniqueDays = [...new Set(days)];
  if (uniqueDays.length === 0) throw new ValidationError('at least one UTC day is required');
  const readAt = (opts.now ?? nowIso)(), latestEligible = latestEligibleUtcDay(Date.parse(readAt));
  for (const d of uniqueDays) {
    if (!isRealUtcDay(d)) throw new ValidationError(`invalid UTC day "${d}"`);
    if (d > latestEligible) throw new ValidationError(`UTC day "${d}" has not finished with the 1-hour grace window`);
  }
  const sorted = [...uniqueDays].sort(), minStartMs = Date.parse(`${sorted[0]!}T00:00:00.000Z`), maxEndMs = Date.parse(`${sorted[sorted.length - 1]!}T00:00:00.000Z`) + DAY_MS;
  const home = homedir(), { ids: boardIds, uncertainByDay } = collectBoardSessions(opts.db, minStartMs, maxEndMs, uniqueDays, opts.host);
  const read = await readAllSessions({
    claudeDir: opts.claudeDir ?? join(home, '.claude', 'projects'),
    codexSessionsDir: opts.codexSessionsDir ?? join(home, '.codex', 'sessions'),
    codexArchivedDir: opts.codexArchivedDir ?? join(home, '.codex', 'archived_sessions'),
    antigravityDir: opts.antigravityDir ?? join(home, '.gemini', 'antigravity-cli'),
    sinceStartMs: minStartMs, collectMeta: true,
  });
  const revDirs = [...(opts.reviewerLogDirs ?? []), ...(opts.boardFolders ?? [])].map(normDir), rules = opts.nameRules ?? [];
  const sessions = read.meta?.sessions ?? [], cwds = read.meta?.cwds ?? [];
  const byId = new Map<string, SessionMeta>(sessions.filter(Boolean).map((s) => [`${s.engine}:${s.id}`, s]));
  const onBoardCache = new Map<number, boolean>();
  const isOnBoard = (idx: number): boolean => {
    const hit = onBoardCache.get(idx);
    if (hit !== undefined) return hit;
    const s = sessions[idx];
    if (!s) return false;
    let cur: SessionMeta | undefined = s, rootId = s.parentId ?? s.id, rootCwd = s.cwd;
    const seen = new Set<string>([s.id]);
    while (cur?.parentId && !seen.has(cur.parentId)) {
      rootId = cur.parentId; seen.add(cur.parentId);
      const next = byId.get(`${cur.engine}:${cur.parentId}`);
      if (!next) break;
      cur = next; rootId = cur.id; rootCwd = cur.cwd;
    }
    const res = boardIds.has(rootId) || inAnyDir(rootCwd, revDirs);
    onBoardCache.set(idx, res);
    return res;
  };
  const buckets = new Map<string, { rows: Map<string, DayUsageRow>; unknown: number }>(uniqueDays.map((d) => [d, { rows: new Map(), unknown: 0 }]));
  for (const r of read.records) {
    if (r.tsMs < minStartMs || r.tsMs >= maxEndMs) continue;
    const bucket = buckets.get(new Date(r.tsMs).toISOString().slice(0, 10));
    if (!bucket) continue;
    const repo = read.pools.repos[r.repoIdx] ?? { repo: 'unknown project', source: 'unknown' as const };
    const project = resolveProjectName(repo, r.cwdIdx !== undefined ? cwds[r.cwdIdx] : undefined, rules, home);
    const rawModel = read.pools.models[r.modelIdx] ?? '', model = MODEL_ID_PATTERN.test(rawModel) ? rawModel : 'other model';
    const onBoard = isOnBoard(r.sessionIdx);
    if (project === 'unknown project') bucket.unknown++;
    const key = `${project}\0${r.engine}\0${model}\0${onBoard ? 1 : 0}`;
    const row = bucket.rows.get(key) ?? { project, program: r.engine, model, onBoard, input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, output: 0, responses: 0 };
    bucket.rows.set(key, row);
    row.input += r.input; row.cacheRead += r.cacheRead; row.cacheWrite5m += r.cacheWrite5m;
    row.cacheWrite1h += r.cacheWrite1h; row.cacheWriteUnknown += r.cacheWriteUnknown; row.output += r.output; row.responses++;
  }
  const incompleteSources = new Set(read.stats.fileIssues.filter((i) => i.kind !== 'tmp_cleanup_failed').map((i) => i.file)).size;
  return uniqueDays.map((day) => {
    const b = buckets.get(day)!;
    const rows = [...b.rows.values()].sort((a, c) => a.project.localeCompare(c.project) || a.program.localeCompare(c.program) || a.model.localeCompare(c.model) || Number(c.onBoard) - Number(a.onBoard));
    const doc: DayUsageFile = { version: 1, day, readAt, rows, incompleteSources, unknownProjectResponses: b.unknown, boardRunsUncertain: uncertainByDay.get(day) ?? 0 };
    atomicWriteJson(join(opts.outDir, `${day}.json`), doc);
    return doc;
  });
}

export async function readDayUsage(day: string, opts: ReadDayUsageOptions): Promise<DayUsageFile> {
  return (await readDaysUsage([day], opts))[0]!;
}
