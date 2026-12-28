import type { DB } from '../db.js';
import type { TaskDetail } from '../types.js';
import { transaction } from '../transaction.js';
import { findRowByKey, toDetail } from '../repo/tasks.js';
import { applyApproval, assertApprovableRevision, assertShownCards, auditUnknownFreshness, type DeliverySeed, type ShownCards } from './approval.js';
import { parseRemoteUrl, resolveOriginUrl } from '../remote.js';
import { NotFoundError, InvalidTransitionError, ReviewRefusedError } from '../errors.js';
import { nowIso } from '../time.js';
import type { ExpectedRevision } from '../types.js';

/**
 * Human approval of an in_review task. Stage-aware: doc stages advance and re-queue;
 * the implementation stage closes the task — via 'delivering' (the watcher verifies the
 * PR merge before done, preserving actual check results) when the task has a branch and its workspace's
 * origin is a recognizable git host, straight to 'done' exactly as before otherwise
 * (doc-stage history, legacy no-branch tasks, pr-review tasks, unrecognizable/missing
 * remotes). `resolveOrigin` is injectable for tests; it shells out to git, so it runs
 * BEFORE the transaction — never inside the write lock. `overrideReason` is required when the
 * review has must-fix issues or open decisions (see applyApproval). `expected` names the submission
 * (and head) the human reviewed and is required once a submission is tracked; see assertApprovableRevision.
 * `shown` are the cards the human had in front of them: others now, and nothing is approved.
 */
export function reviewApprove(
  db: DB,
  key: string,
  now: () => string = nowIso,
  actorUserId: number | null = null,
  resolveOrigin: (repoPath: string) => string | null = resolveOriginUrl,
  overrideReason: string | null = null,
  expected: ExpectedRevision | null = null,
  actorDelegate: string | null = null,
  shown: ShownCards | null = null,
): TaskDetail {
  const row = findRowByKey(db, key);
  if (!row) throw new NotFoundError(`task not found: ${key}`);
  if (row.status !== 'in_review') throw new ReviewRefusedError(`approve requires in_review (got ${row.status})`, 'not_in_review');
  let delivery: DeliverySeed | null = null;
  if (row.stage === 'implementation' && row.kind === 'code' && row.branch !== null) {
    const remote = parseRemoteUrl(resolveOrigin(row.workspace_repo_path) ?? '');
    if (remote) delivery = { provider: remote.provider };
  }
  return transaction(db, () => {
    const current = findRowByKey(db, key);
    const changed = current?.updated_at !== row.updated_at;
    if (!current || current.status !== 'in_review' || (changed && !shown))
      throw new InvalidTransitionError(`task changed while resolving its delivery: ${key}`);
    const ts = now();
    const approved = assertApprovableRevision(db, current, expected, true);
    const cards = shown ? assertShownCards(db, current, shown, expected, changed) : [];
    auditUnknownFreshness(db, current, approved, ts, actorUserId, actorDelegate);
    applyApproval(db, current, 'human', ts, undefined, actorUserId, delivery, overrideReason,
      approved ? { submissionId: approved.id, headSha: approved.headSha } : null, null, actorDelegate, cards);
    return toDetail(db, findRowByKey(db, key)!);
  });
}
