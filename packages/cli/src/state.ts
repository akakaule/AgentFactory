import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPidAlive, judge as judgeWith, type Judged as CoreJudged, type Verdict } from '@agentfactory/core';
import { readStartTimes } from './processStart.js';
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

export { isPidAlive, type Verdict };
export type Judged<E extends RecordedProcess = LauncherState | ManagedProcessState> = CoreJudged<E>;

export function judge<E extends RecordedProcess>(entries: readonly E[]): Judged<E>[] {
  return judgeWith(entries, readStartTimes);
}

/** Every entry of the state, the launcher first. */
export function recordedEntries({ launcher, processes }: RuntimeState): (LauncherState | ManagedProcessState)[] {
  return [...(launcher ? [launcher] : []), ...Object.values(processes)];
}
