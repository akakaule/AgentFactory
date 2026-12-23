import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { RepoResolver } from './repo.js';
import type { ReadStats, ResolvedRepo, SessionKind } from './types.js';

export const ANTIGRAVITY_VERIFIED_VERSION = '1.6.3';

type PbField = { f: number; w: number; v?: number; raw?: Uint8Array };
type SqliteRes<T> = { status: 'ok'; value: T } | { status: 'incomplete' | 'unreadable'; kind: string };
type UsageRow = { respId: string; tsMs: number; model: string; input: number; cacheRead: number; output: number };

function decodePb(buf: Uint8Array): PbField[] {
  const out: PbField[] = [];
  let i = 0;
  const varint = (): bigint => {
    for (let v = 0n, s = 0n; i < buf.length; s += 7n) {
      if (s > 63n) throw 0;
      const b = buf[i++]!;
      v |= BigInt(b & 0x7f) << s;
      if ((b & 0x80) === 0) return v;
    }
    throw 0;
  };
  while (i < buf.length) {
    const tag = varint(), f = Number(tag >> 3n), w = Number(tag & 7n);
    if (f <= 0) throw 0;
    if (w === 0) {
      const v = varint();
      out.push(v <= BigInt(Number.MAX_SAFE_INTEGER) ? { f, w, v: Number(v) } : { f, w });
    } else if (w === 1 || w === 5) {
      if ((i += w === 1 ? 8 : 4) > buf.length) throw 0;
    } else if (w === 2) {
      const n = Number(varint());
      if (n < 0 || i + n > buf.length) throw 0;
      out.push({ f, w, raw: buf.subarray(i, i += n) });
    } else throw 0;
  }
  return out;
}

const pbOne = (fs: PbField[], f: number, w?: number) => fs.find((x) => x.f === f && (w === undefined || x.w === w));
const pbRaw = (fs: PbField[], f: number) => pbOne(fs, f, 2)?.raw;
const pbSub = (fs: PbField[], f: number) => (pbRaw(fs, f)?.length ? decodePb(pbRaw(fs, f)!) : undefined);
const pbStr = (fs: PbField[], f: number) => (pbRaw(fs, f) ? Buffer.from(pbRaw(fs, f)!).toString('utf8').trim() || undefined : undefined);
const uriToPath = (u?: string) => { try { return u?.startsWith('file://') ? fileURLToPath(u) : undefined; } catch { return undefined; } };
const fileSnap = (p: string): string | null => {
  try {
    const s = statSync(p);
    return `${s.size}:${s.mtimeMs}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
};

export async function readSqliteReadOnly<T>(dbPath: string, fn: (db: DatabaseSync) => T, hooks?: { onAfterCopy?: (attempt: number) => void }): Promise<SqliteRes<T>> {
  const { DatabaseSync: Db } = await import('node:sqlite');
  const walPath = `${dbPath}-wal`;
  const run = (db: DatabaseSync): SqliteRes<T> => {
    try { return { status: 'ok', value: fn(db) }; } finally { db.close(); }
  };
  if (!existsSync(walPath) && !existsSync(`${dbPath}-shm`) && !hooks?.onAfterCopy) {
    let db: DatabaseSync | undefined;
    try { db = new Db(`${pathToFileURL(dbPath).href}?mode=ro&immutable=1`, { readOnly: true }); } catch { /* copy fallback */ }
    if (db) return run(db);
  }
  for (let attempt = 0; ; attempt++) {
    let tmp: string | undefined;
    try {
      const bDb = fileSnap(dbPath), bWal = fileSnap(walPath);
      if (!bDb) return { status: 'unreadable', kind: 'ENOENT' };
      tmp = mkdtempSync(join(tmpdir(), 'af-agy-'));
      const dst = join(tmp, 'copy.db');
      copyFileSync(dbPath, dst);
      if (bWal) copyFileSync(walPath, `${dst}-wal`);
      hooks?.onAfterCopy?.(attempt);
      if (fileSnap(dbPath) !== bDb || fileSnap(walPath) !== bWal) {
        if (attempt === 0) continue;
        return { status: 'incomplete', kind: 'changed_during_copy' };
      }
      return run(new Db(dst, { readOnly: true }));
    } catch (e) {
      return { status: 'unreadable', kind: (e as NodeJS.ErrnoException).code ?? 'sqlite_error' };
    } finally {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  }
}

function parseUsage(fs: PbField[]) {
  if (pbOne(fs, 4)) throw 0;
  const f2 = pbOne(fs, 2, 0)?.v, f3 = pbOne(fs, 3, 0)?.v, f5 = pbOne(fs, 5, 0)?.v, f7 = pbStr(fs, 7);
  if (f2 === undefined && f3 === undefined && f5 === undefined && f7 === undefined) return { empty: true as const };
  if (f2 === undefined || f3 === undefined || f7 === undefined) throw 0;
  return { empty: false as const, input: f2, output: f3, cacheRead: f5 ?? 0, respId: f7 };
}

function parseConvDb(db: DatabaseSync) {
  try {
    const all = <T>(sql: string) => db.prepare(sql).all() as T[];
    let parentId: string | undefined, cwd: string | undefined, gitUrl: string | undefined, branch: string | undefined;
    for (const r of all<{ data: Uint8Array | null }>('SELECT data FROM trajectory_metadata_blob')) {
      if (!r.data?.length) continue;
      const tf = decodePb(r.data);
      parentId ??= pbStr(tf, 5);
      const ws = pbSub(tf, 1);
      if (!ws) continue;
      cwd ??= uriToPath(pbStr(ws, 1));
      branch ??= pbStr(ws, 4);
      const g = pbSub(ws, 3);
      if (g) gitUrl ??= pbStr(g, 2);
    }
    const stepMap = new Map<string, { stepType: number; tsMs: number; input: number; cacheRead: number; output: number }>(), step15 = new Set<string>();
    let withoutUsage = 0, compactions = 0;
    for (const s of all<{ step_type: number; metadata: Uint8Array | null }>('SELECT idx, step_type, metadata FROM steps ORDER BY idx')) {
      const sf = s.metadata?.length ? decodePb(s.metadata) : [];
      const f9 = pbSub(sf, 9);
      if (!f9) {
        if (s.step_type === 15) withoutUsage++;
        continue;
      }
      const u = parseUsage(f9), tsSec = pbOne(pbSub(sf, 1) ?? [], 1, 0)?.v;
      if (u.empty || !tsSec || tsSec <= 0 || (s.step_type !== 15 && s.step_type !== 23) || stepMap.has(u.respId)) throw 0;
      stepMap.set(u.respId, { stepType: s.step_type, tsMs: tsSec * 1000, input: u.input, cacheRead: u.cacheRead, output: u.output });
      if (s.step_type === 15) step15.add(u.respId);
    }
    const matched = new Set<string>(), rows: UsageRow[] = [];
    for (const g of all<{ data: Uint8Array | null }>('SELECT idx, data FROM gen_metadata ORDER BY idx')) {
      const m1 = g.data ? pbSub(decodePb(g.data), 1) : undefined;
      const f4 = m1 ? pbSub(m1, 4) : undefined;
      if (!m1 || !f4) throw 0;
      const u = parseUsage(f4), model = pbStr(m1, 19);
      if (u.empty) {
        if (model) throw 0;
        withoutUsage++;
        continue;
      }
      const st = stepMap.get(u.respId);
      if (!model || !st || st.input !== u.input || st.cacheRead !== u.cacheRead || st.output !== u.output) throw 0;
      matched.add(u.respId);
      rows.push({ respId: u.respId, tsMs: st.tsMs, model, input: u.input, cacheRead: u.cacheRead, output: u.output });
    }
    for (const id of step15) if (!matched.has(id)) throw 0;
    for (const [id, st] of stepMap) if (st.stepType === 23 && !matched.has(id)) compactions++;
    return { parentId, cwd, gitUrl, branch, withoutUsage, compactions, rows };
  } catch { return 'unknown_format' as const; }
}

export async function readAntigravitySessions(opts: {
  antigravityDir: string; mtimeCutoff?: number; stats: ReadStats; resolver: RepoResolver; nextFileIdx: () => number;
  emit: (r: UsageRow & { kind: SessionKind; convId: string; repo: ResolvedRepo; branch?: string; fileIdx: number }) => void;
}): Promise<void> {
  const convDir = join(opts.antigravityDir, 'conversations');
  const fail = (file: string, key: 'unreadableFiles' | 'incompleteFiles' | 'unknownFormatFiles', kind: string) => {
    opts.stats[key]++;
    opts.stats.fileIssues.push({ file, kind, count: 1 });
  };
  let entries;
  try { entries = readdirSync(convDir, { withFileTypes: true }); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') opts.stats.fileIssues.push({ file: convDir, kind: (e as NodeJS.ErrnoException).code ?? 'unreadable_dir', count: 1 });
    return;
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.db')) continue;
    const fp = join(convDir, e.name);
    try {
      const mtime = Math.max(statSync(fp).mtimeMs, existsSync(`${fp}-wal`) ? statSync(`${fp}-wal`).mtimeMs : 0);
      if (opts.mtimeCutoff !== undefined && mtime < opts.mtimeCutoff) {
        opts.stats.filesSkippedBySince++;
        continue;
      }
    } catch (err) {
      fail(fp, 'unreadableFiles', (err as NodeJS.ErrnoException).code ?? 'stat_error');
      continue;
    }
    const fileIdx = opts.nextFileIdx(), res = await readSqliteReadOnly(fp, parseConvDb);
    if (res.status !== 'ok' || res.value === 'unknown_format') {
      const key = res.status === 'ok' ? 'unknownFormatFiles' : res.status === 'incomplete' ? 'incompleteFiles' : 'unreadableFiles';
      fail(fp, key, res.status === 'ok' ? 'unknown_format' : res.kind);
      continue;
    }
    const v = res.value, kind: SessionKind = v.parentId ? 'subagent' : 'main', repo = opts.resolver.fromUrlOrCwd(v.gitUrl, v.cwd);
    opts.stats.filesRead++;
    opts.stats.withoutUsage += v.withoutUsage;
    opts.stats.notCountedEvents += v.compactions;
    for (const r of v.rows) opts.emit({ ...r, kind, convId: basename(fp, '.db'), repo, ...(v.branch ? { branch: v.branch } : {}), fileIdx });
  }
}
