import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ManagedProcessName, ManagedProcessState, RuntimeState } from './types.js';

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
      return { version: 1, processes: { ...parsed.processes } };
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

export function removeProcessState(rootDir: string, name: ManagedProcessName): void {
  const state = readRuntimeState(rootDir);
  delete state.processes[name];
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

export interface ReconciledProcess {
  entry: ManagedProcessState;
  alive: boolean;
}

export function reconcileState(rootDir: string): Partial<Record<ManagedProcessName, ReconciledProcess>> {
  const state = readRuntimeState(rootDir);
  const result: Partial<Record<ManagedProcessName, ReconciledProcess>> = {};
  for (const [key, entry] of Object.entries(state.processes) as [ManagedProcessName, ManagedProcessState | undefined][]) {
    if (!entry) continue;
    result[key] = { entry, alive: isPidAlive(entry.pid) };
  }
  return result;
}
