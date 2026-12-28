import type { DB } from '../db.js';
import type { AgentUpdateTaskInput, Task, UpdateTaskInput } from '../types.js';
import { transaction } from '../transaction.js';
import { updateTaskSchema, agentUpdateTaskSchema, parse } from '../validate.js';
import { findRowByKey, findByKey, applyEdit } from '../repo/tasks.js';
import { appendActivity } from '../repo/activity.js';
import { hasTaskBegun } from '../repo/execution.js';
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

export function updateTaskAsAgent(
  db: DB,
  key: string,
  input: AgentUpdateTaskInput,
  agentName?: string | null,
  now: () => string = nowIso,
): Task {
  const fields = parse(agentUpdateTaskSchema, input) as AgentUpdateTaskInput;
  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    if (row.status !== 'backlog')
      throw new InvalidTransitionError(`agents can only edit backlog tasks (got ${row.status})`);
    if (hasTaskBegun(db, row.id))
      throw new InvalidTransitionError(`${row.key} has already begun (${row.status}) — only a human can edit it`);
    const changed: string[] = [];
    if (fields.title !== undefined && fields.title !== row.title) changed.push('title');
    if (fields.spec !== undefined && fields.spec !== row.spec) changed.push('spec');
    if (fields.acceptanceCriteria !== undefined && fields.acceptanceCriteria !== row.acceptance_criteria) {
      changed.push('acceptance criteria');
    }
    if (changed.length === 0) return findByKey(db, key)!;
    const ts = now();
    applyEdit(db, row.id, fields, ts);
    const name = agentName?.trim() || 'unnamed agent';
    appendActivity(db, {
      taskId: row.id,
      type: 'comment',
      actor: 'agent',
      body: `${name} edited ${changed.join(', ')}`,
      createdAt: ts,
    });
    return findByKey(db, key)!;
  });
}
