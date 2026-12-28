import type { DB } from '../db.js';
import type { RecordBaseCheckInput, RecordVerificationInput, Verification } from '../types.js';
import { transaction } from '../transaction.js';
import { findRowByKey } from '../repo/tasks.js';
import { assertExecutionOwnership } from '../repo/execution.js';
import { insertVerification, latestVerificationFor, knownBaseCheck, setBaseCheck, verificationById } from '../repo/verifications.js';
import { recordBaseCheckSchema, recordVerificationSchema, parse } from '../validate.js';
import { NotFoundError, ValidationError } from '../errors.js';
import { nowIso } from '../time.js';

/**
 * Store a verify-command run the runner captured for the task's live execution. Only the running
 * execution may record one: a superseded or settled execution is refused, so a late run can never
 * stand in for the current attempt. The record is unbound (submission_id / valid_for_revision NULL).
 * Runner-captured verification is a provenance layer rather than a security sandbox against a
 * malicious worker; build execution always stays off the web server.
 */
export function recordVerification(db: DB, key: string, input: RecordVerificationInput, now: () => string = nowIso): Verification {
  const v = parse(recordVerificationSchema, input);
  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    assertExecutionOwnership(db, row.id, key, v.executionId, { requireRunning: true });
    const ts = now();
    const id = insertVerification(db, {
      taskId: row.id, executionId: v.executionId, command: v.command, status: v.status,
      exitCode: v.exitCode ?? null, headBefore: v.headBefore ?? null, headAfter: v.headAfter ?? null,
      cleanBefore: v.cleanBefore ?? null, cleanAfter: v.cleanAfter ?? null, log: v.log, truncated: v.truncated,
      startedAt: v.startedAt ?? ts, finishedAt: v.finishedAt ?? ts,
      baseSha: v.base?.sha ?? null, baseInstallCommand: v.base?.installCommand ?? null, baseSetup: v.base?.setup ? JSON.stringify(v.base.setup) : null,
    });
    const known = knownBaseCheck(db, id);
    if (known) setBaseCheck(db, id, known);
    return latestVerificationFor(db, row.id, key, v.executionId)!;
  });
}

/** Store what the base run of a failed verification showed. A pass or fail stored first for the same
 *  workspace, base and commands wins, so every task on that base reads the same. */
export function recordBaseCheck(db: DB, key: string, input: RecordBaseCheckInput): Verification {
  const v = parse(recordBaseCheckSchema, input);
  return transaction(db, () => {
    const row = findRowByKey(db, key);
    if (!row) throw new NotFoundError(`task not found: ${key}`);
    assertExecutionOwnership(db, row.id, key, v.executionId, { requireRunning: true });
    const run = verificationById(db, v.verificationId, key);
    if (run?.executionId !== v.executionId || run.status !== 'failed' || run.base === null)
      throw new ValidationError(`verification ${v.verificationId} is not a failed run of this execution with a base commit`);
    setBaseCheck(db, run.id, knownBaseCheck(db, run.id) ?? { outcome: v.outcome, reason: v.reason ?? null, exitCode: v.exitCode ?? null, log: v.log });
    return verificationById(db, run.id, key)!;
  });
}

/** The latest verification an execution of the task recorded, or null when it has none. */
export function latestVerification(db: DB, key: string, executionId: string): Verification | null {
  const row = findRowByKey(db, key);
  if (!row) throw new NotFoundError(`task not found: ${key}`);
  return latestVerificationFor(db, row.id, key, executionId);
}
