import { randomBytes } from 'node:crypto';
import type { DB } from '../db.js';
import type { SubmissionRow } from '../repo/submissions.js';
import { freshnessOf, latestSubmissionFor } from '../repo/submissions.js';
import { deliveryRowFor, isSpentPr, spentPrsFor } from '../repo/delivery.js';
import { latestPrLinkUrl } from '../repo/links.js';
import { findRowByKey, touch, type TaskRow } from '../repo/tasks.js';
import { appendActivity } from '../repo/activity.js';
import { findWorkspaceByName } from '../repo/workspaces.js';
import { InvalidTransitionError, NotFoundError } from '../errors.js';
import { parseRemoteUrl } from '../remote.js';
import { nowIso } from '../time.js';
import { transaction } from '../transaction.js';
import { isChecksRecheckDue } from './submissionChecks.js';

/**
 * The draft pull request the watcher opens while an implementation is still in review, so that CI
 * runs before a person decides. It lives in its own table, apart from the delivery: it changes no
 * status, spends no repair and says nothing about an approval. After the approval the delivery finds
 * the same pull request by its branch.
 *
 * - `opening`: a mark was handed out; the request may or may not have reached the host.
 * - `open`: the watcher opened it (`pr_id` / `pr_url`).
 * - `closed`: closed by the watcher. A later hand-in of the reopened task may get a new one.
 * - `left`: not the watcher's to touch (a person's, marked ready, closed by hand). Final.
 */
export type EarlyPrState = 'opening' | 'open' | 'closed' | 'left';

interface EarlyPrRow { task_id: number; mark: string; state: EarlyPrState; submission_id: number; pr_id: string | null; pr_url: string | null }

/** One thing the watcher has to do on the host for a task. */
export type EarlyPrWork = { key: string; workspace: string; repoPath: string; branch: string } & (
  | { action: 'open'; submissionId: number }
  | { action: 'close'; mark: string; prId: string | null; prUrl: string | null; spentPrs: string[] }
  | { action: 'watch'; submissionId: number; headSha: string; mark: string; prId: string; prUrl: string }
  | { action: 'ready'; mark: string; prId: string; prUrl: string; approvedHeadSha: string });

/** `mark` goes into the pull request's text; `spentPrs` completed the task before or were passed over as an earlier round's (it was reopened since). */
export interface EarlyPrReservation { mark: string; branch: string; spentPrs: string[] }
export interface RecordEarlyPrInput { mark: string; state: Exclude<EarlyPrState, 'opening'>; prId?: string | undefined; prUrl?: string | undefined; readyHead?: string | undefined; note?: string | undefined }

type ResolveOrigin = (repoPath: string) => string | null;

const rowFor = (db: DB, taskId: number): EarlyPrRow | undefined =>
  db.prepare('SELECT * FROM task_early_pr WHERE task_id = ?').get(taskId) as EarlyPrRow | undefined;

/** The submission an early draft may be opened for now, or null. Every rule but the origin is here. */
function openableSubmission(db: DB, task: TaskRow): SubmissionRow | null {
  const ws = findWorkspaceByName(db, task.workspace_name);
  if (ws?.draft_at_review !== 1 || ws.create_pull_requests === 0) return null;
  if (task.archived_at || task.kind !== 'code' || task.stage !== 'implementation' || task.status !== 'in_review' || !task.branch) return null;
  if (deliveryRowFor(db, task.id)) return null; // a repair: its delivery already owns the branch's pull request
  const spent = spentPrsFor(db, task.id, task.status);
  if (latestPrLinkUrl(db, task.id, spent)) return null; // the task names its pull request already
  const s = latestSubmissionFor(db, task.id, 'implementation');
  if (!s?.head_sha || s.revision_source !== 'origin' || freshnessOf(s, task) === 'stale') return null;
  const row = rowFor(db, task.id);
  if (!row || row.state === 'opening') return s;
  // over: closed by us after an earlier cancel, or merged before the task was reopened
  const ended = row.state === 'closed' || (row.pr_id !== null && isSpentPr(spent, { id: row.pr_id, url: row.pr_url }));
  return ended && row.submission_id !== s.id ? s : null;
}

/** GitHub only: Azure DevOps runs no build policy on a draft, so there it would bring no CI. */
const onGitHub = (resolveOrigin: ResolveOrigin, repoPath: string): boolean =>
  parseRemoteUrl(resolveOrigin(repoPath) ?? '')?.provider === 'github';

/** Our open early draft on a task in review, when a CI check read is due for its current submission. */
function watchableDraft(db: DB, task: TaskRow, nowMs: number): { submissionId: number; headSha: string; mark: string; prId: string; prUrl: string } | null {
  const ws = findWorkspaceByName(db, task.workspace_name);
  if (ws?.ci_mode === 'none') return null;
  if (task.archived_at || task.kind !== 'code' || task.stage !== 'implementation' || task.status !== 'in_review' || !task.branch) return null;
  if (deliveryRowFor(db, task.id)) return null;
  const row = rowFor(db, task.id);
  if (row?.state !== 'open' || !row.pr_id || !row.pr_url) return null;
  if (isSpentPr(spentPrsFor(db, task.id, task.status), { id: row.pr_id, url: row.pr_url })) return null;
  const s = latestSubmissionFor(db, task.id, 'implementation');
  if (!s?.head_sha || s.revision_source !== 'origin' || freshnessOf(s, task) === 'stale') return null;
  if (!isChecksRecheckDue(db, s.id, s.head_sha, nowMs)) return null;
  return { submissionId: s.id, headSha: s.head_sha, mark: row.mark, prId: row.pr_id, prUrl: row.pr_url };
}

/** Our open early draft on an approved delivering task with a known approved head and no other PR named. */
function readyableDraft(db: DB, task: TaskRow): { mark: string; prId: string; prUrl: string; approvedHeadSha: string } | null {
  const row = !task.archived_at && task.kind === 'code' && task.stage === 'implementation' && task.status === 'delivering' && task.branch ? rowFor(db, task.id) : undefined;
  const d = row?.state === 'open' && row.pr_id && row.pr_url ? deliveryRowFor(db, task.id) : undefined;
  if (!d || d.provider !== 'github' || !d.approved_head_sha) return null;
  const spent = spentPrsFor(db, task.id, task.status), link = latestPrLinkUrl(db, task.id, spent);
  if (isSpentPr(spent, { id: row!.pr_id, url: row!.pr_url }) || (d.pr_id && d.pr_id !== row!.pr_id) || (d.pr_url && d.pr_url !== row!.pr_url) || (link && link !== row!.pr_url)) return null;
  return { mark: row!.mark, prId: row!.pr_id!, prUrl: row!.pr_url!, approvedHeadSha: d.approved_head_sha };
}

/** What the watcher has to open, close, watch for CI, or set ready after an approval. */
export function listEarlyPrWork(db: DB, resolveOrigin: ResolveOrigin, opts: { includeWatch?: boolean; includeReady?: boolean; now?: () => string } = {}): EarlyPrWork[] {
  const includeWatch = opts.includeWatch ?? true;
  const includeReady = opts.includeReady ?? true;
  const nowMs = Date.parse((opts.now ?? nowIso)());
  const keys = db.prepare(`
    SELECT t.key FROM task t JOIN workspace w ON w.id = t.workspace_id LEFT JOIN task_early_pr e ON e.task_id = t.id
     WHERE (t.status = 'in_review' AND (w.draft_at_review = 1 OR e.state = 'open'))
        OR (t.status = 'cancelled' AND e.state IN ('opening','open'))
        OR (t.status = 'delivering' AND e.state = 'open')
     ORDER BY t.id`).all() as Array<{ key: string }>;
  const github = new Map<string, boolean>();
  const isGitHub = (repoPath: string): boolean => {
    if (!github.has(repoPath)) github.set(repoPath, onGitHub(resolveOrigin, repoPath));
    return github.get(repoPath)!;
  };
  const work: EarlyPrWork[] = [];
  for (const { key } of keys) {
    const task = findRowByKey(db, key);
    if (!task) continue; // another process may write between these reads
    const at = { key, workspace: task.workspace_name, repoPath: task.workspace_repo_path };
    if (task.status === 'cancelled') {
      const row = rowFor(db, task.id);
      if (row && task.branch) work.push({ ...at, branch: task.branch, action: 'close', mark: row.mark, prId: row.pr_id, prUrl: row.pr_url, spentPrs: spentPrsFor(db, task.id, task.status) });
      continue;
    }
    if (task.status === 'delivering') {
      const r = includeReady ? readyableDraft(db, task) : null;
      if (r && isGitHub(at.repoPath)) work.push({ ...at, branch: task.branch!, action: 'ready', ...r });
      continue;
    }
    const s = openableSubmission(db, task);
    if (s) {
      if (isGitHub(at.repoPath)) work.push({ ...at, branch: task.branch!, action: 'open', submissionId: s.id });
      continue;
    }
    if (!includeWatch) continue;
    const w = watchableDraft(db, task, nowMs);
    if (w && isGitHub(at.repoPath)) work.push({ ...at, branch: task.branch!, action: 'watch', ...w });
  }
  return work;
}

function requireTask(db: DB, key: string): TaskRow {
  const task = findRowByKey(db, key);
  if (!task) throw new NotFoundError(`task not found: ${key}`);
  return task;
}

/**
 * Hand out the mark BEFORE the request goes to the host, so that a pull request whose answer was
 * lost is recognised later. The mark stays the same until the opening is recorded.
 */
export function reserveEarlyPr(db: DB, key: string, submissionId: number, resolveOrigin: ResolveOrigin, now: () => string = nowIso): EarlyPrReservation {
  const github = onGitHub(resolveOrigin, requireTask(db, key).workspace_repo_path); // runs git: outside the write lock
  return transaction(db, () => {
    const task = requireTask(db, key);
    if (!github || openableSubmission(db, task)?.id !== submissionId)
      throw new InvalidTransitionError(`no early draft pull request for ${key} at submission #${submissionId}`);
    const before = rowFor(db, task.id);
    const mark = before?.state === 'opening' ? before.mark : randomBytes(16).toString('hex');
    db.prepare(`INSERT INTO task_early_pr(task_id, mark, state, submission_id, updated_at) VALUES (?, ?, 'opening', ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET mark = excluded.mark, state = 'opening', submission_id = excluded.submission_id, pr_id = NULL, pr_url = NULL, updated_at = excluded.updated_at`)
      .run(task.id, mark, submissionId, now());
    return { mark, branch: task.branch!, spentPrs: spentPrsFor(db, task.id, task.status) };
  });
}

/**
 * Record what the watcher did. The task's status is not asked: a draft that was opened while the task was approved or cancelled is still ours, and must be known as such.
 */
export function recordEarlyPr(db: DB, key: string, input: RecordEarlyPrInput, now: () => string = nowIso): { recorded: true } {
  return transaction(db, () => {
    const task = requireTask(db, key);
    const row = rowFor(db, task.id);
    if (row?.mark !== input.mark) throw new InvalidTransitionError(`the early draft of ${key} is not the one named`);
    // two watchers may close the same draft: the slower one finds it closed and must not say it was left,
    // because a task whose draft was left gets no new one after it is reopened
    if (row.state === 'closed' && input.state === 'left') throw new InvalidTransitionError(`the early draft of ${key} is already closed`);
    if (input.state === 'open' && row.state !== 'opening' && !(row.state === 'open' && row.pr_id === (input.prId ?? row.pr_id) && row.pr_url === (input.prUrl ?? row.pr_url)))
      throw new InvalidTransitionError(`the early draft of ${key} is already ${row.state}`);
    if (input.readyHead !== undefined && readyableDraft(db, task)?.approvedHeadSha.toLowerCase() !== input.readyHead.toLowerCase())
      throw new InvalidTransitionError(`the early draft of ${key} is no longer readyable`);
    const ts = now();
    db.prepare('UPDATE task_early_pr SET state = ?, pr_id = COALESCE(?, pr_id), pr_url = COALESCE(?, pr_url), updated_at = ? WHERE task_id = ?')
      .run(input.state, input.prId ?? null, input.prUrl ?? null, ts, task.id);
    // Leaving an open draft hides any stored pre-approval CI result: bump changed_at so SSE refreshes.
    if (row.state === 'open' && input.state === 'left') {
      db.prepare('UPDATE submission_checks SET changed_at = ? WHERE submission_id IN (SELECT id FROM task_submission WHERE task_id = ?) AND checked_at IS NOT NULL').run(ts, task.id);
    }
    if (input.note?.trim()) { appendActivity(db, { taskId: task.id, type: 'comment', actor: 'agent', body: input.note.trim(), createdAt: ts }); touch(db, task.id, ts); }
    return { recorded: true };
  });
}
