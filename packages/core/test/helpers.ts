import type { Activity } from '../src/types.js';
import { addComment } from '../src/ops/addComment.js';
import { reserveExecution } from '../src/ops/execution.js';
import { settleRetry } from '../src/ops/retry.js';
import { findRowByKey } from '../src/repo/tasks.js';
import { openDb, type DB } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';

export function makeTestDb(): DB {
  const db = openDb(':memory:');
  runMigrations(db);
  return db;
}

/** Publish a review the way the reviewer does: reserve its own run, post from it, then settle it. */
export function publishReview(db: DB, key: string, body: string, now?: () => string, resolveOrigin?: (repoPath: string) => string | null): Activity {
  const run = reserveExecution(db, key, { operation: `reviewer:${findRowByKey(db, key)!.stage}`, maxAttempts: 5, startImmediately: true }, now)!;
  const comment = addComment(db, key, { actor: 'agent', body, executionId: run.id }, now, resolveOrigin);
  settleRetry(db, run.id, { state: 'succeeded' });
  return comment;
}
