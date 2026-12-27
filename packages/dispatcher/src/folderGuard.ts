import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPidAlive, judge, readStartTimes, type TaskDetail } from '@agentfactory/core';

export interface WorkerRecord { host: string | null; pid: number; startedAt: string; osStart?: string | undefined; executionId: string | null; }
export interface FolderGuardDeps { readStartTimes?: typeof readStartTimes; writeRecord?: typeof writeWorkerRecord; wallNow?: () => number; }
export const FOLDER_WAIT_PREFIX = 'Waiting before using task folder';
export const worktreePath = (repo: string, key: string): string => join(repo, '.worktrees', key);
export const workerRecordPath = (repo: string, key: string): string => join(repo, '.worktrees', `${key}.worker.json`);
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
      && (r['osStart'] === undefined || (typeof r['osStart'] === 'string' && r['osStart'].length > 0)) && (r['executionId'] === null || typeof r['executionId'] === 'string');
    return ok ? { kind: 'ok', record: { host: r['host'] as string | null, pid: r['pid'] as number, startedAt: r['startedAt'] as string, osStart: r['osStart'] as string | undefined, executionId: r['executionId'] as string | null } } : { kind: 'broken', error: 'invalid record' };
  } catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'broken', error: (err as Error).message }; }
}
export function removeWorkerRecordIfMatches(repo: string, key: string, match: { pid: number; executionId: string | null }): void {
  const path = workerRecordPath(repo, key), rec = readWorkerRecord(path);
  if (rec.kind === 'ok' && rec.record.pid === match.pid && rec.record.executionId === match.executionId) try { rmSync(path, { force: true }); } catch { /* ignore */ }
}
/** Write once right after spawn (known limits: spawn-to-record gap; a tool child of a dead worker may outlive it). */
export function recordWorkerStart(repo: string, key: string, host: string | null, pid: number, executionId: string | null, warn: (msg: string) => void, deps?: FolderGuardDeps): boolean {
  const rec: WorkerRecord = { host, pid, startedAt: new Date((deps?.wallNow ?? Date.now)()).toISOString(), executionId };
  if (process.platform === 'linux') try { const s = (deps?.readStartTimes ?? readStartTimes)([pid]).get(pid); if (s) rec.osStart = s; } catch { /* clock fallback */ }
  try { (deps?.writeRecord ?? writeWorkerRecord)(repo, key, rec); return true; }
  catch (err) { warn(`could not write worker record for ${key}: ${(err as Error).message}`); return false; }
}
function allowUnrecorded(detail: TaskDetail | null): boolean {
  if (!detail || detail.status === 'in_progress') return false;
  const rev = [...detail.activity].reverse(), latest = rev.find((a) => a.type === 'status_change');
  if (!latest) return false;
  if (latest.actor === 'human' && latest.fromStatus !== 'backlog' && !latest.body.trim().startsWith('system-reap:')) return true;
  const last = rev.find((a) => a.type === 'status_change' && (a.fromStatus === 'in_progress' || a.toStatus === 'in_progress'));
  return Boolean(last && (last.toStatus === 'in_review' || last.toStatus === 'blocked'));
}
const hasNote = (detail: TaskDetail | null): boolean => {
  const rev = [...(detail?.activity ?? [])].reverse(), cut = rev.findIndex((a) => a.type === 'status_change');
  return (cut < 0 ? rev : rev.slice(0, cut)).some((a) => a.type === 'comment' && a.body.startsWith(FOLDER_WAIT_PREFIX));
};
/** Never ends any process: returns ok only when the last worker for `<repo>/.worktrees/<key>` is provably gone. */
export async function ensureFolderFree(opts: {
  repo: string; key: string; host: string | null; now: number; probedAt?: Map<string, number>; alreadyNoted?: boolean;
  expectedExecutionId?: string | null | undefined; getDetail: () => Promise<TaskDetail | null>; deps?: FolderGuardDeps | undefined;
}): Promise<{ ok: true } | { ok: false; note: string; alreadyNoted: boolean }> {
  const folder = worktreePath(opts.repo, opts.key), recPath = workerRecordPath(opts.repo, opts.key), host = opts.host ?? 'unknown host', rec = readWorkerRecord(recPath);
  const wait = async (why: string, detail?: TaskDetail | null) => ({ ok: false as const, note: `${FOLDER_WAIT_PREFIX} \`${folder}\` on ${host}: ${why}`, alreadyNoted: Boolean(opts.alreadyNoted) || hasNote(detail !== undefined ? detail : await opts.getDetail()) });
  if (rec.kind === 'broken') return wait(`worker record \`${recPath}\` is broken (${rec.error}). Confirm no worker runs, then remove \`${recPath}\`.`);
  const matchesReap = opts.expectedExecutionId === undefined || (opts.expectedExecutionId !== null && rec.kind === 'ok' && rec.record.executionId === opts.expectedExecutionId);
  if (rec.kind === 'ok' && matchesReap) {
    const r = rec.record, running = `previous worker PID ${r.pid} is still running. Wait for it to finish, or end it if hung.`;
    if (!sameHost(r.host, opts.host)) return wait(`worker record \`${recPath}\` belongs to \`${r.host ?? 'unknown'}\` (PID ${r.pid}). Confirm that session is over, then remove \`${recPath}\`.`);
    if (!isPidAlive(r.pid)) return { ok: true };
    const prev = opts.probedAt?.get(opts.key);
    if (prev !== undefined && opts.now >= prev && opts.now - prev < 60_000) return wait(running);
    opts.probedAt?.set(opts.key, opts.now);
    const j = judge([r], opts.deps?.readStartTimes ?? readStartTimes)[0]!;
    if (j.verdict === 'gone' || j.verdict === 'another') return { ok: true };
    const sysMs = j.systemStart ? Date.parse(j.systemStart) : NaN, recMs = Date.parse(r.startedAt);
    if (j.verdict === 'unverified' && r.osStart === undefined && Number.isFinite(sysMs) && Number.isFinite(recMs)) return sysMs > recMs ? { ok: true } : wait(running);
    return j.verdict === 'ours' ? wait(running) : wait(`PID ${r.pid} could not be verified (${j.readError ?? 'start time unavailable'}). Confirm it is over, then remove \`${recPath}\`.`);
  }
  if (!existsSync(folder)) return { ok: true };
  const detail = await opts.getDetail();
  return allowUnrecorded(detail) ? { ok: true }
    : wait(`the folder exists with no matching worker record and the last run did not end by itself. If that session is over, ${detail?.status === 'in_progress' ? 'release the claim on the board' : 'cancel the task and reopen it on the board'}.`, detail);
}
