import type { DB } from '../db.js';
import { transaction } from '../transaction.js';
import { findRowByKey, deleteRowById } from '../repo/tasks.js';
import { NotFoundError, InvalidTransitionError } from '../errors.js';

/** Human-only hard delete. An in_progress task is protected — release the claim first so a live worker does not hit a confusing NotFoundError mid-flight. */
export function deleteTask(db: DB, key: string): void {
  transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    if (row.status === 'in_progress')
      throw new InvalidTransitionError(`cannot delete an in_progress task — release the claim first: ${key}`);
    deleteRowById(db, row.id);
  });
}
