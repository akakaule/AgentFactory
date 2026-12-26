import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readStartTimes, type StartTimes } from './processStart.js';
import type { LauncherState, LogTarget, ManagedProcessState, RecordedProcess, RuntimeState } from './types.js';

export const STATE_DIR_NAME = '.agentfactory';
export const STATE_FILE_NAME = 'state.json';

export function stateDir(rootDir: string): string {
  return join(rootDir, STATE_DIR_NAME);
}

export function logsDir(rootDir: string): string {
  return join(stateDir(rootDir), 'logs');
}

export function serviceLogPath(rootDir: string, name: LogTarget): string {
  return join(logsDir(rootDir), `${name}.log`);
}

export function stateFilePath(rootDir: string): string {
  return join(stateDir(rootDir), STATE_FILE_NAME);
}

export function ensureRuntimeDirs(rootDir: string): void {
  mkdirSync(logsDir(rootDir), { recursive: true });
}

/** A state file is there and what it records cannot be known. `readFailed`: another try may do. */
export class StateFileError extends Error {
  constructor(message: string, readonly readFailed = false) {
    super(message);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * What is recorded for this checkout; empty when there is no state file. A command that writes calls
 * this once, when it has the lock, and hands the result to the functions below. They write all of it
 * back and never read, so a failed read cannot be followed by a write that drops entries.
 */
export function readRuntimeState(rootDir: string): RuntimeState {
  const path = stateFilePath(rootDir);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, processes: {} };
    throw new StateFileError(`The state file ${path} cannot be read: ${(err as Error).message}.`, true);
  }
  const notOurs = (found: string): StateFileError => new StateFileError(`The state file ${path} is not a state file of af: ${found}.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw notOurs((err as Error).message);
  }
  if (!isObject(parsed)) throw notOurs('it holds no JSON object');
  if (parsed['version'] === undefined) throw notOurs('it holds no "version"');
  if (parsed['version'] !== 1) throw new StateFileError(`The state file ${path} has version ${JSON.stringify(parsed['version'])}, which this af does not know.`);
  if (!isObject(parsed['processes'])) throw notOurs('it holds no "processes" object');
  const { launcher, processes, request } = parsed as unknown as RuntimeState;
  return request !== undefined ? { version: 1, launcher, processes, request } : { version: 1, launcher, processes };
}

const WIN_RENAME_RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_WAIT = new Int32Array(new SharedArrayBuffer(4));

export function writeRuntimeState(rootDir: string, state: RuntimeState): void {
  ensureRuntimeDirs(rootDir);
  const path = stateFilePath(rootDir);
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  for (let attempt = 0; ; attempt++) {
    try { renameSync(tmpPath, path); return; }
    catch (err) {
      if (process.platform !== 'win32' || !WIN_RENAME_RETRY.has((err as NodeJS.ErrnoException).code ?? '') || attempt >= 5) throw err;
      Atomics.wait(RETRY_WAIT, 0, 0, 10 * (attempt + 1));
    }
  }
}

export function setProcessState(rootDir: string, state: RuntimeState, entry: ManagedProcessState): void {
  const prev = state.processes[entry.name];
  state.processes[entry.name] = entry;
  try {
    writeRuntimeState(rootDir, state);
  } catch (err) {
    if (prev !== undefined) state.processes[entry.name] = prev;
    else delete state.processes[entry.name];
    throw err;
  }
}

export function setLauncher(rootDir: string, state: RuntimeState, launcher: LauncherState): void {
  const prev = state.launcher;
  state.launcher = launcher;
  try {
    writeRuntimeState(rootDir, state);
  } catch (err) {
    if (prev !== undefined) state.launcher = prev;
    else delete state.launcher;
    throw err;
  }
}

/** Only a restarting/given_up entry with pid 0 and no start time holds no OS process; anything else is judged. */
export function isProcessEntry(entry: LauncherState | ManagedProcessState): boolean {
  return entry.name === 'af up' || !((entry.status === 'restarting' || entry.status === 'given_up') && entry.pid === 0 && entry.osStart === undefined);
}

export function sameRecordedProcess(a: RecordedProcess | undefined, b: RecordedProcess): boolean {
  return a?.pid === b.pid && a.osStart === b.osStart;
}

/** Drops this entry. One that was written for another process or state in the meantime stays. */
export function removeEntry(rootDir: string, state: RuntimeState, entry: LauncherState | ManagedProcessState): void {
  const current = entry.name === 'af up' ? state.launcher : state.processes[entry.name];
  if (!sameRecordedProcess(current, entry)) return;
  if (entry.name === 'af up') delete state.launcher;
  else {
    const proc = current as ManagedProcessState;
    if (proc.status !== entry.status || proc.nextRestartAt !== entry.nextRestartAt) return;
    delete state.processes[entry.name];
  }
  writeRuntimeState(rootDir, state);
}

/**
 * Cross-platform PID liveness probe using `process.kill(pid, 0)`.
 * EPERM means the process exists (owned by another user); ESRCH means it does not exist.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * What became of a recorded process:
 * - `ours`: it runs, its id and its start time are the recorded ones;
 * - `gone`: no process has its id, or the one that had it has ended;
 * - `another`: its id belongs to a process with another start time;
 * - `unverified`: its id is in use and nothing says by whom, because the entry holds no start time
 *   or the system gave none. Such a process is neither ended nor replaced.
 */
export type Verdict = 'ours' | 'gone' | 'another' | 'unverified';

export interface Judged<E extends RecordedProcess = LauncherState | ManagedProcessState> {
  entry: E;
  verdict: Verdict;
  /** The start time the system reports for the id now. */
  systemStart: string | undefined;
  /** Why the start time could not be read. */
  readError: string | undefined;
}

/** Asks the system once for all entries, and not at all when none of the ids is in use. */
export function judge<E extends RecordedProcess>(entries: readonly E[]): Judged<E>[] {
  const live = entries.filter((entry) => isPidAlive(entry.pid));
  let starts: StartTimes = new Map();
  let readError: string | undefined;
  try {
    if (live.length > 0) starts = readStartTimes(live.map((entry) => entry.pid));
  } catch (err) {
    readError = (err as Error).message.trim();
  }
  return entries.map((entry) => {
    const start = starts.get(entry.pid);
    const verdict = (): Verdict => {
      // asked again after the read: what ended meanwhile is gone, what lives without a start time is not
      if (!live.includes(entry) || start === null || !isPidAlive(entry.pid)) return 'gone';
      if (start === undefined || entry.osStart === undefined) return 'unverified';
      return entry.osStart === start ? 'ours' : 'another';
    };
    return { entry, verdict: verdict(), systemStart: start ?? undefined, readError };
  });
}

/** Every entry of the state, the launcher first. */
export function recordedEntries({ launcher, processes }: RuntimeState): (LauncherState | ManagedProcessState)[] {
  return [...(launcher ? [launcher] : []), ...Object.values(processes)];
}
