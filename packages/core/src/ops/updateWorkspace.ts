import type { DB } from '../db.js';
import type { Workspace, UpdateWorkspaceInput } from '../types.js';
import { transaction } from '../transaction.js';
import { updateWorkspaceSchema, parse } from '../validate.js';
import { requireWorkspaceByName, updateWorkspaceFields, toWorkspace } from '../repo/workspaces.js';
import { nowIso } from '../time.js';
import { clearCredentialHealth } from '../credentialHealth.js';
import { switchOffPostMergeRecords } from '../repo/delivery.js';

/**
 * Patch a workspace's engineering-discipline fields (policy / verify command). null clears a
 * field, an omitted key leaves it untouched. Returns the full updated workspace.
 */
export function updateWorkspace(db: DB, name: string, input: UpdateWorkspaceInput, now: () => string = nowIso): Workspace {
  const fields = parse(updateWorkspaceSchema, input);
  return transaction(db, () => {
    const row = requireWorkspaceByName(db, name);
    const ts = now();
    updateWorkspaceFields(db, row.id, fields, ts);
    // in the same transaction, so turning it on again revives no old record
    if (fields.verifyMerge === false || fields.verifyMerge === null) switchOffPostMergeRecords(db, row.id, ts);
    // a new (or cleared) PAT voids the old credential verdict and any hold it caused
    if (fields.pat !== undefined) clearCredentialHealth(db, name);
    return toWorkspace(requireWorkspaceByName(db, name));
  });
}
