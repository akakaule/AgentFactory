import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPidAlive, judge, readStartTimes, type TaskDetail } from '@agentfactory/core';

export interface WorkerRecord { host: string | null; pid: number; startedAt: string; osStart?: string | undefined; executionId: string | null; replaces?: string | undefined }
export interface FolderGuardDeps { readStartTimes?: typeof readStartTimes; writeRecord?: typeof writeWorkerRecord; wallNow?: () => number; }
export type ProbeCache = Map<string, { at: number; pid: number; executionId: string | null; gone: boolean; why?: string | undefined }>;
export const FOLDER_WAIT_PREFIX = 'Waiting before using task folder';
export const worktreePath = (repo: string, key: string): string => join(repo, '.worktrees', key);
export const workerRecordPath = (repo: string, key: string): string => join(repo, '.worktrees', `${key}.worker.json`);
const BOUND_RELEASE_RE = /^(?:reassigned from Live view|system-reap:.*?)(?:\s+\(run ([^)]+)\))?$/;
const sameHost = (a: string | null | undefined, b: string | null | undefined): boolean => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

/** Atomic local record (temp file + rename) beside `<repo>/.worktrees/<key>`. */
export function writeWorkerRecord(repo: string, key: string, record: WorkerRecord): void {
  mkdirSync(join(repo, '.worktrees'), { recursive: true });
  const path = workerRecordPath(repo, key), tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record) + '\n', 'utf8');
  try { renameSync(tmp, path); } catch (err) { try { rmSync(tmp, { force: true }); } catch { /* ignore */ } throw err; }
}
export function readWorkerRecord(path: string): { kind: 'absent' } | { kind: 'broken'; error: string } | { kind: 'ok'; record: WorkerRecord } {
  try {
    const r = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const ok = r && typeof r === 'object' && !Array.isArray(r) && typeof r['pid'] === 'number' && Number.isInteger(r['pid']) && r['pid'] > 0
      && (r['host'] === null || typeof r['host'] === 'string') && typeof r['startedAt'] === 'string' && Number.isFinite(Date.parse(r['startedAt']))
      && (r['osStart'] === undefined || (typeof r['osStart'] === 'string' && r['osStart'].length > 0)) && (r['executionId'] === null || typeof r['executionId'] === 'string')
      && (r['replaces'] === undefined || (typeof r['replaces'] === 'string' && r['replaces'].length > 0));
    return ok ? { kind: 'ok', record: { host: r['host'] as string | null, pid: r['pid'] as number, startedAt: r['startedAt'] as string, osStart: r['osStart'] as string | undefined, executionId: r['executionId'] as string | null, ...(r['replaces'] !== undefined ? { replaces: r['replaces'] as string } : {}) } } : { kind: 'broken', error: 'invalid record' };
  } catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'broken', error: (err as Error).message }; }
}
export function removeWorkerRecordIfMatches(repo: string, key: string, match: { pid: number; executionId: string | null }): void {
  const path = workerRecordPath(repo, key), rec = readWorkerRecord(path);
  if (rec.kind === 'ok' && rec.record.pid === match.pid && rec.record.executionId === match.executionId) try { rmSync(path, { force: true }); } catch { /* ignore */ }
}
/** Write once right after spawn (known limits: spawn-to-record gap; a dead worker's tool child may outlive it; two different boards sharing one clone and task key are not coordinated; older boards without the reassign marker). */
export function recordWorkerStart(repo: string, key: string, host: string | null, pid: number, executionId: string | null, warn: (msg: string) => void, deps?: FolderGuardDeps, replaces?: string): boolean {
  const rec: WorkerRecord = { host, pid, startedAt: new Date((deps?.wallNow ?? Date.now)()).toISOString(), executionId, ...(replaces ? { replaces } : {}) };
  if (process.platform === 'linux') try { const s = (deps?.readStartTimes ?? readStartTimes)([pid]).get(pid); if (s) rec.osStart = s; } catch { /* clock fallback */ }
  try { (deps?.writeRecord ?? writeWorkerRecord)(repo, key, rec); return true; }
  catch (err) { warn(`could not write worker record for ${key}: ${(err as Error).message}`); return false; }
}
const latestStatus = (detail: TaskDetail) => [...detail.activity].reverse().find((a) => a.type === 'status_change');
function allowUnrecorded(detail: TaskDetail): boolean {
  if (detail.status === 'in_progress') return false;
  const latest = latestStatus(detail), body = latest?.body.trim() ?? '';
  if (latest?.actor === 'human' && latest.fromStatus !== 'backlog' && !BOUND_RELEASE_RE.test(body)) return true;
  const last = [...detail.activity].reverse().find((a) => a.type === 'status_change' && (a.fromStatus === 'in_progress' || a.toStatus === 'in_progress'));
  if (!last) return detail.activity.some((a) => a.type === 'status_change' && a.fromStatus === null);
  return Boolean(latest && (last.toStatus === 'in_review' || last.toStatus === 'blocked'));
}
/** Never ends any process: returns ok only when the last worker for `<repo>/.worktrees/<key>` is provably gone. */
export async function ensureFolderFree(opts: {
  repo: string; key: string; host: string | null; now: number; probedAt?: ProbeCache; lastNoted?: string | undefined;
  expectedExecutionId?: string | null | undefined; getDetail: () => Promise<TaskDetail | null>; deps?: FolderGuardDeps | undefined;
}): Promise<{ ok: true; replaces?: string | undefined } | { ok: false; silent: true } | { ok: false; silent?: false; note: string; noteKey: string; alreadyNoted: boolean }> {
  const folder = worktreePath(opts.repo, opts.key), recPath = workerRecordPath(opts.repo, opts.key), host = opts.host ?? 'unknown host', rec = readWorkerRecord(recPath), hasFolder = existsSync(folder);
  const wait = async (why: string, detail?: TaskDetail | null) => {
    const d = detail !== undefined ? detail : await opts.getDetail();
    if (!d) return { ok: false as const, silent: true as const };
    const note = `${FOLDER_WAIT_PREFIX} \`${folder}\`: ${why}`, rev = [...d.activity].reverse(), cut = rev.findIndex((a) => a.type === 'status_change');
    const noteKey = `${opts.expectedExecutionId ?? ''}:${cut >= 0 ? rev[cut]!.id : 0}\0${note}`;
    return { ok: false as const, note, noteKey, alreadyNoted: opts.lastNoted === noteKey || (cut < 0 ? rev : rev.slice(0, cut)).some((a) => a.type === 'comment' && a.body === note) };
  };
  if (rec.kind === 'broken') return wait(`on ${host}, worker record \`${recPath}\` is broken (${rec.error}). Confirm no worker runs, then remove \`${recPath}\`.`);
  const detail = hasFolder ? await opts.getDetail() : undefined;
  if (detail === null) return { ok: false, silent: true };
  const bound = opts.expectedExecutionId === undefined && detail ? BOUND_RELEASE_RE.exec(latestStatus(detail)?.body.trim() ?? '') : null;
  const reqExec = opts.expectedExecutionId !== undefined ? opts.expectedExecutionId : bound ? (bound[1] ?? null) : undefined;
  if (rec.kind === 'ok' && (reqExec === undefined || (reqExec !== null && (rec.record.executionId === reqExec || rec.record.replaces === reqExec)))) {
    const r = rec.record;
    const carry = reqExec ?? r.replaces;
    const ok = (): { ok: true; replaces?: string | undefined } => (carry ? { ok: true, replaces: carry } : { ok: true });
    if (!sameHost(r.host, opts.host)) return wait(`on ${host}, worker record \`${recPath}\` belongs to \`${r.host ?? 'unknown'}\` (PID ${r.pid}). Confirm that session is over, then remove \`${recPath}\`.`, detail);
    if (!isPidAlive(r.pid)) return ok();
    const hit = opts.probedAt?.get(opts.key);
    if (hit && hit.pid === r.pid && hit.executionId === r.executionId && opts.now >= hit.at && opts.now - hit.at < 60_000) return hit.gone ? ok() : wait(hit.why!, detail);
    const j = judge([r], opts.deps?.readStartTimes ?? readStartTimes)[0]!, sysMs = j.systemStart ? Date.parse(j.systemStart) : NaN, recMs = Date.parse(r.startedAt);
    const clockNewer = j.verdict === 'unverified' && r.osStart === undefined && Number.isFinite(sysMs) && Number.isFinite(recMs);
    const gone = j.verdict === 'gone' || j.verdict === 'another' || (clockNewer && sysMs > recMs + 2_000);
    const why = gone ? undefined : (j.verdict === 'ours' || clockNewer)
      ? `PID ${r.pid} on ${host} is alive and may be the previous worker. Wait for it, or, if you are sure it is that worker and hung, end it.`
      : `PID ${r.pid} on ${host} could not be verified (${j.readError ?? 'start time unavailable'}). Confirm it is over, then remove \`${recPath}\`.`;
    opts.probedAt?.set(opts.key, { at: opts.now, pid: r.pid, executionId: r.executionId, gone, why });
    return gone ? ok() : wait(why!, detail);
  }
  if (!hasFolder) return { ok: true };
  return allowUnrecorded(detail!) ? { ok: true }
    : wait(`on ${host}, the folder exists with no matching worker record and the task history does not show whether a worker is still active there. If that session is over, ${detail!.status === 'in_progress' ? 'release the claim on the board' : 'save what is unfinished in that folder (an unfinished merge is dropped), then cancel the task and reopen it on the board'}.`, detail);
}
