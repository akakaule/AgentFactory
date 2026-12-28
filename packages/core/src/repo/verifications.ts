import type { DB } from '../db.js';
import type { BaseCheck, BaseMark, BaseOutcome, Verification, VerificationStatus } from '../types.js';
import { deriveBaseMark } from '../baseMark.js';

/** Repo primitives for `task_verification` (migration #33). Run INSIDE a caller's transaction. */
interface VerificationRow {
  id: number; task_id: number; execution_id: string; command: string; status: VerificationStatus;
  exit_code: number | null; head_before: string | null; head_after: string | null;
  clean_before: number | null; clean_after: number | null; log: string; truncated: number;
  started_at: string; finished_at: string; submission_id: number | null; valid_for_revision: number | null;
  base_sha: string | null; base_install_command: string | null; base_outcome: BaseOutcome | null; // #45
  base_reason: string | null; base_exit_code: number | null; base_log: string | null;
}

export interface InsertVerification {
  taskId: number; executionId: string; command: string; status: VerificationStatus;
  exitCode: number | null; headBefore: string | null; headAfter: string | null;
  cleanBefore: boolean | null; cleanAfter: boolean | null; log: string; truncated: boolean;
  startedAt: string; finishedAt: string; baseSha: string | null; baseInstallCommand: string | null; baseSetup: string | null;
}

const flag = (v: boolean | null): number | null => (v === null ? null : v ? 1 : 0);
const bool = (v: number | null): boolean | null => (v === null ? null : v === 1);

function toVerification(row: VerificationRow, taskKey: string): Verification {
  return {
    id: row.id, taskKey, executionId: row.execution_id, command: row.command, status: row.status,
    exitCode: row.exit_code, headBefore: row.head_before, headAfter: row.head_after,
    cleanBefore: bool(row.clean_before), cleanAfter: bool(row.clean_after), log: row.log, truncated: row.truncated === 1,
    startedAt: row.started_at, finishedAt: row.finished_at,
    submissionId: row.submission_id, validForRevision: bool(row.valid_for_revision),
    base: row.base_sha === null ? null : { sha: row.base_sha, installCommand: row.base_install_command, outcome: row.base_outcome,
      reason: row.base_reason, exitCode: row.base_exit_code, log: row.base_log },
  };
}

export function insertVerification(db: DB, v: InsertVerification): number {
  const r = db.prepare(
    `INSERT INTO task_verification(task_id, execution_id, command, status, exit_code, head_before, head_after,
       clean_before, clean_after, log, truncated, started_at, finished_at, base_sha, base_install_command, base_setup)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(v.taskId, v.executionId, v.command, v.status, v.exitCode, v.headBefore, v.headAfter,
    flag(v.cleanBefore), flag(v.cleanAfter), v.log, v.truncated ? 1 : 0, v.startedAt, v.finishedAt, v.baseSha, v.baseInstallCommand, v.baseSetup);
  return Number(r.lastInsertRowid);
}

/** The most recent record of one execution of a task, or null. */
export function latestVerificationFor(db: DB, taskId: number, taskKey: string, executionId: string): Verification | null {
  const row = db.prepare(
    'SELECT * FROM task_verification WHERE task_id = ? AND execution_id = ? ORDER BY id DESC LIMIT 1'
  ).get(taskId, executionId) as VerificationRow | undefined;
  return row ? toVerification(row, taskKey) : null;
}

export function verificationById(db: DB, id: number, taskKey: string): Verification | null {
  const row = db.prepare('SELECT * FROM task_verification WHERE id = ?').get(id) as VerificationRow | undefined;
  return row ? toVerification(row, taskKey) : null;
}

type BaseResult = Pick<BaseCheck, 'reason' | 'exitCode' | 'log'> & { outcome: BaseOutcome };

/** The result already stored for what run `id` would test on its base: the first pass or fail of any task
 *  in the workspace with the same setup, else this execution's own "could not be run". */
export function knownBaseCheck(db: DB, id: number): BaseResult | null {
  return (db.prepare(
    `SELECT k.base_outcome AS outcome, k.base_reason AS reason, k.base_exit_code AS exitCode, k.base_log AS log
     FROM task_verification v JOIN task t ON t.id = v.task_id
     JOIN task_verification k ON k.base_sha = v.base_sha AND k.command = v.command AND k.base_install_command IS v.base_install_command
     JOIN task kt ON kt.id = k.task_id AND kt.workspace_id = t.workspace_id
     WHERE v.id = ? AND v.status = 'failed' AND k.base_outcome IS NOT NULL
       AND k.base_setup IS v.base_setup AND (k.base_outcome != 'not_run' OR k.execution_id = v.execution_id)
     ORDER BY k.base_outcome = 'not_run', k.id LIMIT 1`
  ).get(id) as BaseResult | undefined) ?? null;
}

export function setBaseCheck(db: DB, id: number, b: BaseResult): void {
  db.prepare('UPDATE task_verification SET base_outcome = ?, base_reason = ?, base_exit_code = ?, base_log = ? WHERE id = ?')
    .run(b.outcome, b.reason, b.exitCode, b.log, id);
}

/** The base mark per task, for each task's given submission: its bound verify run of exactly the submitted commit, and what the
 *  agent wrote in the summary and the `verify:` report stored with it. */
export function baseMarks(db: DB, tasks: Array<{ taskId: number; submissionId: number; summary: string | null }>): Map<number, BaseMark> {
  const out = new Map<number, BaseMark>();
  const rows = db.prepare(
    `SELECT s.task_id AS taskId, s.base_sha AS submittedBase, v.id, v.status, v.valid_for_revision, CASE v.status WHEN 'failed' THEN substr(v.log, -4000) END AS log,
       v.base_sha, v.base_outcome, v.base_reason, v.base_log,
       (SELECT a.body FROM activity a WHERE a.task_id = s.task_id AND a.created_at = s.created_at AND a.type = 'comment'
          AND a.actor = 'agent' AND a.body LIKE 'verify: %' LIMIT 1) AS report
     FROM task_submission s LEFT JOIN task_verification v
       ON v.task_id = s.task_id AND v.execution_id = s.execution_id AND v.submission_id = s.id
         AND v.head_before = s.head_sha AND v.head_after = s.head_sha AND v.clean_before = 1 AND v.clean_after = 1
     WHERE s.id IN (${tasks.map(() => '?').join(',')})`
  ).all(...tasks.map((t) => t.submissionId)) as unknown as Array<VerificationRow & { taskId: number; submittedBase: string | null; report: string | null }>;
  for (const r of rows) {
    const mark = deriveBaseMark(r.submittedBase, r.id === null ? null : toVerification(r, ''), `${tasks.find((t) => t.taskId === r.taskId)?.summary ?? ''}\n${r.report ?? ''}`);
    if (mark) out.set(r.taskId, mark);
  }
  return out;
}

/** Bind a record to the submission it was handed over with, and whether it proves that revision. */
export function bindVerification(db: DB, id: number, submissionId: number, validForRevision: boolean): void {
  db.prepare('UPDATE task_verification SET submission_id = ?, valid_for_revision = ? WHERE id = ?')
    .run(submissionId, validForRevision ? 1 : 0, id);
}

/** Every record of a task, oldest first. */
export function verificationsFor(db: DB, taskId: number, taskKey: string): Verification[] {
  const rows = db.prepare('SELECT * FROM task_verification WHERE task_id = ? ORDER BY id ASC').all(taskId) as unknown as VerificationRow[];
  return rows.map((r) => toVerification(r, taskKey));
}
