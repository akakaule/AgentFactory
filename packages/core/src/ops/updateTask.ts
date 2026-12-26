import type { DB } from '../db.js';
import type { Task, UpdateTaskInput } from '../types.js';
import { transaction } from '../transaction.js';
import { updateTaskSchema, parse } from '../validate.js';
import { findRowByKey, findByKey, applyEdit } from '../repo/tasks.js';
import { requireWorkspaceByName } from '../repo/workspaces.js';
import { NotFoundError, InvalidTransitionError } from '../errors.js';
import { isBriefEditable } from '../transitions.js';
import { nowIso } from '../time.js';

/** Brief edits bump updated_at without writing an activity row — they are not lifecycle events. */
export function updateTask(db: DB, key: string, input: UpdateTaskInput, now: () => string = nowIso): Task {
  const fields = parse(updateTaskSchema, input) as UpdateTaskInput;
  const hasBrief = fields.title !== undefined || fields.spec !== undefined || fields.acceptanceCriteria !== undefined || fields.workspace !== undefined;
  const hasStakeholder = fields.stakeholderSummary !== undefined;
  const hasHost = fields.targetHost !== undefined;
  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    if (hasBrief && !isBriefEditable(row.status))
      throw new InvalidTransitionError(`only backlog or queued tasks are editable (got ${row.status})`);
    // the worker host only steers the next worker claim, so it stays editable until the task is over
    if (hasHost && (row.status === 'done' || row.status === 'cancelled'))
      throw new InvalidTransitionError(`the worker host is not editable on a ${row.status} task`);
    if (hasStakeholder && row.status !== 'in_review' && row.status !== 'delivering')
      throw new InvalidTransitionError(`stakeholder summary is only editable while in review or delivering (got ${row.status})`);
    const workspaceId = fields.workspace === undefined
      ? undefined
      : requireWorkspaceByName(db, fields.workspace).id;
    // Queued tasks may already hold a dispatcher reservation in their workspace: moving stays backlog-only.
    if (workspaceId !== undefined && workspaceId !== row.workspace_id && row.status !== 'backlog')
      throw new InvalidTransitionError(`only backlog tasks can move workspace (got ${row.status})`);
    const ts = now();
    applyEdit(db, row.id, fields, ts, workspaceId);
    return findByKey(db, key)!;
  });
}
