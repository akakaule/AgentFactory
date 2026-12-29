import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import type { DB } from '../db.js';
import { ValidationError } from '../errors.js';
import { listSupervisors } from '../ops/supervisorHeartbeat.js';
import { EXECUTION_LEASE_MS } from '../repo/execution.js';
import { getKv, setKv } from '../repo/kv.js';
import { nowIso } from '../time.js';
import { parse } from '../validate.js';
import { readAllSessions, type SessionMeta } from './readers.js';
import type { Engine, ResolvedRepo } from './types.js';

export const LOCAL_USAGE_KV_KEY = 'local_usage', DAY_GRACE_MS = 3_600_000, MAX_NAME_RULES = 100, MAX_SETTING_BYTES = 32_768;
const DAY_MS = 86_400_000, DAY_RE = /^\d{4}-\d{2}-\d{2}$/, TMP_RE = /^\d{4}-\d{2}-\d{2}\.json\.\d+\.tmp$/, DRIVE_RE = /^[a-zA-Z]:$/;
const WIN_RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']), WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

export interface UsageNameRule { pattern: string; project: string }
export interface LocalUsageSettings { enabled: boolean; since: string | null; nameRules: UsageNameRule[] }
export interface DayUsageRow {
  project: string; program: Engine; model: string; onBoard: boolean;
  input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; cacheWriteUnknown: number; output: number; responses: number;
}
export interface DayUsageFile { version: 1; day: string; readAt: string; rows: DayUsageRow[]; unreadableFiles: number; unknownProjectResponses: number; boardSessionsWithoutId: number }
export interface ReadDayUsageOptions {
  db: DB; outDir: string; reviewerLogDirs?: readonly string[]; nameRules?: readonly UsageNameRule[];
  claudeDir?: string; codexSessionsDir?: string; codexArchivedDir?: string; antigravityDir?: string; now?: () => string;
}

export const isRealUtcDay = (v: string): boolean => DAY_RE.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00.000Z`)) && new Date(`${v}T00:00:00.000Z`).toISOString().slice(0, 10) === v;
const settingsSchema = z.object({
  enabled: z.boolean(),
  since: z.string().refine(isRealUtcDay, 'since must be a valid YYYY-MM-DD date').nullable(),
  nameRules: z.array(z.object({ pattern: z.string().trim().min(1).max(200), project: z.string().trim().min(1).max(200) }).strict()).max(MAX_NAME_RULES),
}).strict();
const defaultSettings = (): LocalUsageSettings => ({ enabled: false, since: null, nameRules: [] });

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

export function resolveProjectName(repo: ResolvedRepo, cwd: string | undefined, rules: readonly UsageNameRule[]): string {
  const localPath = repo.repo.startsWith('local:') ? repo.repo.slice(6) : undefined;
  const targets = [cwd, repo.source !== 'unknown' ? repo.repo : undefined, localPath].filter((x): x is string => Boolean(x));
  for (const r of rules) if (targets.some((t) => wildcardMatch(r.pattern, t))) return r.project;
  if (repo.source === 'unknown') return 'unknown project';
  if (localPath === undefined) return repo.repo;
  const last = localPath.replace(/[\\/]+$/, '').split(/[\\/]+/).pop() ?? '';
  return !last || DRIVE_RE.test(last) ? 'unknown project' : `local:${last}`;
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

export function collectBoardSessions(db: DB, dayStartMs: number): { ids: Set<string>; boardSessionsWithoutId: number } {
  const dayStart = new Date(dayStartMs).toISOString(), dayEnd = new Date(dayStartMs + DAY_MS).toISOString(), prevStart = new Date(dayStartMs - DAY_MS).toISOString();
  const claudeRows = db.prepare("SELECT DISTINCT session_id FROM task_transcript WHERE engine = 'claude' AND session_id IS NOT NULL").all() as { session_id: string }[];
  const ids = new Set<string>(claudeRows.map((r) => r.session_id.trim()).filter(Boolean));
  const dayTrs = db.prepare('SELECT id, task_id, attempt, engine, session_id, state, raw_gz, live_buf, started_at, updated_at FROM task_transcript WHERE started_at < ? AND updated_at >= ?').all(dayEnd, prevStart) as unknown as TrRow[];
  const trIds = new Map<number, string | null>();
  for (const tr of dayTrs) { const rid = transcriptRealId(tr); trIds.set(tr.id, rid); if (rid) ids.add(rid); }
  const runs = db.prepare('SELECT s.task_id, s.label, s.started_at, s.ended_at, e.attempt FROM agent_session s LEFT JOIN task_execution e ON e.id = s.execution_id WHERE s.started_at < ? AND (s.ended_at IS NULL OR s.ended_at >= ?)').all(dayEnd, dayStart) as { task_id: number; label: string | null; started_at: string; ended_at: string | null; attempt: number | null }[];
  const seen = new Set<number>();
  let withoutId = 0;
  for (const s of runs) {
    const att = s.attempt ?? (s.label ? Number(/-a(\d+)$/.exec(s.label)?.[1] ?? NaN) : NaN);
    const hit = dayTrs.find((t) => t.task_id === s.task_id && (Number.isInteger(att) ? t.attempt === att : t.started_at <= (s.ended_at ?? dayEnd) && t.updated_at >= s.started_at));
    if (!hit) { withoutId++; continue; }
    seen.add(hit.id);
    if (!trIds.get(hit.id)) withoutId++;
  }
  for (const tr of dayTrs) if (!seen.has(tr.id) && tr.updated_at >= dayStart && tr.started_at < dayEnd && !trIds.get(tr.id)) withoutId++;
  return { ids, boardSessionsWithoutId: withoutId };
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
  for (const [dir, match] of [[tmpRoot, (n: string) => n.startsWith('af-agy-')], [usageDir, (n: string) => TMP_RE.test(n)]] as const) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!match(e.name)) continue;
      const p = join(dir, e.name);
      try { if (nowMs - statSync(p).mtimeMs >= maxAgeMs) rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

export async function readDayUsage(day: string, opts: ReadDayUsageOptions): Promise<DayUsageFile> {
  if (!isRealUtcDay(day)) throw new ValidationError(`invalid UTC day "${day}"`);
  const dayStartMs = Date.parse(`${day}T00:00:00.000Z`), dayEndMs = dayStartMs + DAY_MS, home = homedir();
  const { ids: boardIds, boardSessionsWithoutId } = collectBoardSessions(opts.db, dayStartMs);
  const read = await readAllSessions({
    claudeDir: opts.claudeDir ?? join(home, '.claude', 'projects'),
    codexSessionsDir: opts.codexSessionsDir ?? join(home, '.codex', 'sessions'),
    codexArchivedDir: opts.codexArchivedDir ?? join(home, '.codex', 'archived_sessions'),
    antigravityDir: opts.antigravityDir ?? join(home, '.gemini', 'antigravity-cli'),
    sinceStartMs: dayStartMs, collectMeta: true,
  });
  const revDirs = (opts.reviewerLogDirs ?? []).map(normDir), rules = opts.nameRules ?? [];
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
  const rowMap = new Map<string, DayUsageRow>();
  let unknownProjectResponses = 0;
  for (const r of read.records) {
    if (r.tsMs < dayStartMs || r.tsMs >= dayEndMs) continue;
    const repo = read.pools.repos[r.repoIdx] ?? { repo: 'unknown project', source: 'unknown' as const };
    const project = resolveProjectName(repo, r.cwdIdx !== undefined ? cwds[r.cwdIdx] : undefined, rules);
    const model = read.pools.models[r.modelIdx] ?? 'unknown', onBoard = isOnBoard(r.sessionIdx);
    if (project === 'unknown project') unknownProjectResponses++;
    const key = `${project}\0${r.engine}\0${model}\0${onBoard ? 1 : 0}`;
    const row = rowMap.get(key) ?? { project, program: r.engine, model, onBoard, input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, output: 0, responses: 0 };
    rowMap.set(key, row);
    row.input += r.input; row.cacheRead += r.cacheRead; row.cacheWrite5m += r.cacheWrite5m;
    row.cacheWrite1h += r.cacheWrite1h; row.cacheWriteUnknown += r.cacheWriteUnknown; row.output += r.output; row.responses++;
  }
  const rows = [...rowMap.values()].sort((a, b) => a.project.localeCompare(b.project) || a.program.localeCompare(b.program) || a.model.localeCompare(b.model) || Number(b.onBoard) - Number(a.onBoard));
  const doc: DayUsageFile = { version: 1, day, readAt: (opts.now ?? nowIso)(), rows, unreadableFiles: read.stats.unreadableFiles, unknownProjectResponses, boardSessionsWithoutId };
  atomicWriteJson(join(opts.outDir, `${day}.json`), doc);
  return doc;
}
