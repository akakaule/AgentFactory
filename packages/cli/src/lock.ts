import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureRuntimeDirs, stateDir } from './state.js';

export interface CheckoutLock {
  release(): void;
}

/**
 * The right to start and stop parts of this checkout, for one `af` command at a time; null when
 * another command has it. It is an open transaction on a database file of its own, which holds
 * nothing: the operating system gives it back when the process ends, however it ends, so there is
 * never an abandoned lock to judge.
 */
export function tryLock(rootDir: string): CheckoutLock | null {
  ensureRuntimeDirs(rootDir);
  const db = new DatabaseSync(join(stateDir(rootDir), 'lock.db'));
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    db.close();
    if ((err as { errcode?: number }).errcode === 5) return null; // SQLITE_BUSY
    throw err;
  }
  return { release: () => db.close() };
}
