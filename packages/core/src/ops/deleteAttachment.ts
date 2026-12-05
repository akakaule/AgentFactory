import type { DB } from '../db.js';
import { transaction } from '../transaction.js';
import { attachmentWithBytes, deleteAttachmentRow } from '../repo/attachments.js';
import { NotFoundError, InvalidTransitionError } from '../errors.js';
import { isBriefEditable } from '../transitions.js';
import type { Status } from '../types.js';
import { nowIso } from '../time.js';

export function deleteAttachment(db: DB, id: number, now: () => string = nowIso): void {
  transaction(db, () => {
    const row = attachmentWithBytes(db, id);
    if (!row) throw new NotFoundError(`attachment not found: ${id}`);
    const task = db.prepare('SELECT status FROM task WHERE id = ?').get(row.taskId) as { status: Status } | undefined;
    if (task && !isBriefEditable(task.status))
      throw new InvalidTransitionError(`attachments can only change while a task is in backlog or queued`);
    deleteAttachmentRow(db, id);
    db.prepare('UPDATE task SET updated_at = ? WHERE id = ?').run(now(), row.taskId);
  });
}
