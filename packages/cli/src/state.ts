import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readStartTimes, type StartTimes } from './processStart.js';
import type { LauncherState, ManagedProcessName, ManagedProcessState, RecordedProcess, RuntimeState } from './types.js';

export const STATE_DIR_NAME = '.agentfactory';
export const STATE_FILE_NAME = 'state.json';

export function stateDir(rootDir: string): string {
  return join(rootDir, STATE_DIR_NAME);
}

export function logsDir(rootDir: string): string {
  return join(stateDir(rootDir), 'logs');
}

export function serviceLogPath(rootDir: string, name: ManagedProcessName): string {
  return join(logsDir(rootDir), `${name}.log`);
}

export function stateFilePath(rootDir: string): string {
  return join(stateDir(rootDir), STATE_FILE_NAME);
}

export function ensureRuntimeDirs(rootDir: string): void {
  mkdirSync(logsDir(rootDir), { recursive: true });
}

export function readRuntimeState(rootDir: string): RuntimeState {
  const path = stateFilePath(rootDir);
  if (!existsSync(path)) {
    return { version: 1, processes: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<RuntimeState>;
    if (parsed && parsed.version === 1 && parsed.processes && typeof parsed.processes === 'object') {
      return { version: 1, launcher: parsed.launcher, processes: { ...parsed.processes } };
    }
  } catch {
    // Corrupted state file — start clean
  }
  return { version: 1, processes: {} };
}

export function writeRuntimeState(rootDir: string, state: RuntimeState): void {
  ensureRuntimeDirs(rootDir);
  const path = stateFilePath(rootDir);
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, path);
}

export function setProcessState(rootDir: string, entry: ManagedProcessState): void {
  const state = readRuntimeState(rootDir);
  state.processes[entry.name] = entry;
  writeRuntimeState(rootDir, state);
}

export function setLauncher(rootDir: string, launcher: LauncherState): void {
  writeRuntimeState(rootDir, { ...readRuntimeState(rootDir), launcher });
}

/** Drops this entry. One that was written for another process in the meantime stays. */
export function removeEntry(rootDir: string, entry: LauncherState | ManagedProcessState): void {
  const state = readRuntimeState(rootDir);
  const current = entry.name === 'af up' ? state.launcher : state.processes[entry.name];
  if (current?.pid !== entry.pid || current.osStart !== entry.osStart) return;
  if (entry.name === 'af up') delete state.launcher;
  else delete state.processes[entry.name];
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

/** Every entry of the state file, the launcher first. */
export function recordedEntries(rootDir: string): (LauncherState | ManagedProcessState)[] {
  const { launcher, processes } = readRuntimeState(rootDir);
  return [...(launcher ? [launcher] : []), ...Object.values(processes)];
}
