import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPidAlive, judge, killProcessTree, readStartTimes, type TaskDetail } from '@agentfactory/core';

export interface WorkerRecord { host: string | null; pid: number; osStart?: string | undefined; executionId: string | null; }
export interface FolderGuardDeps { readStartTimes?: typeof readStartTimes; killTree?: typeof killProcessTree; writeRecord?: typeof writeWorkerRecord; graceMs?: number; }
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
    const p: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { kind: 'broken', error: 'not a JSON object' };
    const r = p as Record<string, unknown>;
    if (typeof r['pid'] !== 'number' || !Number.isInteger(r['pid']) || r['pid'] <= 0 || (r['host'] !== null && typeof r['host'] !== 'string')
        || (r['osStart'] !== undefined && (typeof r['osStart'] !== 'string' || !r['osStart'])) || (r['executionId'] !== null && typeof r['executionId'] !== 'string'))
      return { kind: 'broken', error: 'invalid record fields' };
    return { kind: 'ok', record: { host: r['host'], pid: r['pid'], osStart: r['osStart'], executionId: r['executionId'] } };
  } catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'broken', error: (err as Error).message }; }
}
export function removeWorkerRecordIfMatches(repo: string, key: string, match: { pid: number; executionId: string | null }): void {
  const path = workerRecordPath(repo, key), rec = readWorkerRecord(path);
  if (rec.kind === 'ok' && rec.record.pid === match.pid && rec.record.executionId === match.executionId) try { rmSync(path, { force: true }); } catch { /* ignore */ }
}
/** Write without osStart right away (known gap between spawn, write, and start-time fill), then enrich off-tick. */
export function recordWorkerStart(repo: string, key: string, rec: WorkerRecord, isSettled: () => boolean, warn: (msg: string) => void, deps?: FolderGuardDeps): NodeJS.Immediate | undefined {
  const writeRec = deps?.writeRecord ?? writeWorkerRecord;
  try { writeRec(repo, key, rec); } catch (err) { warn(`could not write worker record for ${key}: ${(err as Error).message}`); return undefined; }
  const timer = setImmediate(() => {
    if (isSettled()) return;
    try { const s = (deps?.readStartTimes ?? readStartTimes)([rec.pid]).get(rec.pid); if (s && !isSettled()) writeRec(repo, key, { ...rec, osStart: s }); }
    catch (err) { warn(`could not read start time for ${key} (PID ${rec.pid}): ${(err as Error).message}`); }
  });
  timer.unref?.();
  return timer;
}
export function lastRunAllowsUnrecordedFolder(detail: TaskDetail | null): boolean {
  if (!detail || detail.status === 'in_progress') return false;
  const last = [...detail.activity].reverse().find((a) => a.type === 'status_change' && (a.fromStatus === 'in_progress' || a.toStatus === 'in_progress'));
  return Boolean(last && last.toStatus !== 'in_progress' && (last.toStatus === 'in_review' || last.toStatus === 'blocked'
    || (last.actor === 'human' && last.toStatus === 'queued' && !last.body.trim().startsWith('system-reap:'))));
}
export function hasFolderWaitNote(detail: TaskDetail | null): boolean {
  for (let i = (detail?.activity.length ?? 0) - 1; i >= 0; i--) {
    if (detail!.activity[i]!.type === 'status_change') return false;
    if (detail!.activity[i]!.type === 'comment' && detail!.activity[i]!.body.startsWith(FOLDER_WAIT_PREFIX)) return true;
  }
  return false;
}
async function endWorkerTree(record: WorkerRecord, readStarts: typeof readStartTimes, killTree: typeof killProcessTree, graceMs = 4000): Promise<boolean> {
  const verdict = () => judge([record], readStarts)[0]!.verdict;
  const signal = (sig: NodeJS.Signals) => { if (verdict() === 'ours') killTree({ pid: record.pid, kill: (s) => { process.kill(record.pid, s ?? sig); return true; } }, sig); };
  signal('SIGTERM');
  for (const deadline = Date.now() + graceMs; Date.now() < deadline && isPidAlive(record.pid);) await new Promise((r) => setTimeout(r, 50));
  if (process.platform !== 'win32' && verdict() === 'ours') { signal('SIGKILL'); await new Promise((r) => setTimeout(r, 200)); }
  return ['gone', 'another'].includes(verdict());
}
export async function ensureFolderFree(opts: { repo: string; key: string; host: string | null; getDetail: () => Promise<TaskDetail | null>; deps?: FolderGuardDeps | undefined; }): Promise<{ ok: true } | { ok: false; note: string; detail: TaskDetail | null }> {
  const folder = worktreePath(opts.repo, opts.key), recordPath = workerRecordPath(opts.repo, opts.key), host = opts.host ?? 'unknown host';
  const readStarts = opts.deps?.readStartTimes ?? readStartTimes, killTree = opts.deps?.killTree ?? killProcessTree, rec = readWorkerRecord(recordPath);
  const wait = async (note: string) => ({ ok: false as const, note, detail: await opts.getDetail() });
  if (rec.kind === 'broken') return wait(`${FOLDER_WAIT_PREFIX} \`${folder}\` on ${host}: worker record \`${recordPath}\` is broken (${rec.error}). Confirm no worker runs, then remove \`${recordPath}\`.`);
  if (rec.kind === 'ok') {
    if (!sameHost(rec.record.host, opts.host)) return wait(`${FOLDER_WAIT_PREFIX} \`${folder}\` on ${host}: worker record \`${recordPath}\` belongs to \`${rec.record.host ?? 'unknown'}\` (PID ${rec.record.pid}). Confirm that session is over, then remove \`${recordPath}\`.`);
    const j = judge([rec.record], readStarts)[0]!;
    if (j.verdict === 'gone' || j.verdict === 'another') return { ok: true };
    if (j.verdict === 'ours') return (await endWorkerTree(rec.record, readStarts, killTree, opts.deps?.graceMs)) ? { ok: true }
      : wait(`${FOLDER_WAIT_PREFIX} \`${folder}\` on ${host}: could not stop previous worker PID ${rec.record.pid}. End that process tree, then remove \`${recordPath}\`.`);
    return wait(`${FOLDER_WAIT_PREFIX} \`${folder}\` on ${host}: PID ${rec.record.pid} could not be verified (${j.readError ?? 'start time missing'}). Confirm it is over, then remove \`${recordPath}\`.`);
  }
  if (!existsSync(folder)) return { ok: true };
  const detail = await opts.getDetail();
  return lastRunAllowsUnrecordedFolder(detail) ? { ok: true }
    : { ok: false, detail, note: `${FOLDER_WAIT_PREFIX} \`${folder}\` on ${host}: the folder exists with no worker record and the last run did not end by itself. If that session is over, release the task on the board.` };
}
