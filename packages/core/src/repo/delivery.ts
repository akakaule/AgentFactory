import type { DB } from '../db.js';
import { deliveryExhaustionReportedByTaskIds } from './retry.js';
import type { CiMode, DeliverySummary, DeliveryProvider, DeliveryPrState, DeliveryChecksState, DeliveryCheck, DeliveryFailingCheck, RevisionReadTicket, Status } from '../types.js';

export interface DeliveryRow {
  task_id: number; provider: DeliveryProvider; branch: string;
  pr_url: string | null; pr_id: string | null;
  pr_state: DeliveryPrState; checks_state: DeliveryChecksState;
  detail: string | null; checked_at: string | null; state_changed_at: string;
  created_at: string; updated_at: string;
  // migration #30: the approved submission/head, and the PR head the provider last reported
  submission_id: number | null; approved_head_sha: string | null; head_sha: string | null;
}

/** What a watcher poll observed — the delta applied by updateDeliveryObservation. */
export interface DeliveryObservation {
  /** The approval episode the watcher read before making its provider request. */
  expectedStateChangedAt?: string | undefined;
  /** Reject a slow poll if the task moved or its delivery was replaced in the meantime. */
  expected?: { status: Status; branch: string; prUrl: string | null; stateChangedAt: string } | undefined;
  prUrl?: string | null | undefined;
  prId?: string | null | undefined;
  prState: DeliveryPrState;
  checksState: DeliveryChecksState;
  /**
   * Which commit the checks describe: the PR head, or (with the watcher's postMergeChecks) the
   * merge commit. Only 'merge_commit' evidence is post-merge; absent means head.
   */
  checksTarget?: DeliveryChecksTarget | undefined;
  failing?: DeliveryFailingCheck[] | undefined;
  /** Every check the poll read, by name (passing ones too) � the provider's verification evidence. */
  checks?: DeliveryCheck[] | undefined;
  /** The workspace ciMode the watcher judged the checks under; absent or 'legacy' = every check counts. */
  ciMode?: CiMode | undefined;
  /** The PR's head commit as the provider reports it; undefined = not reported (keeps the stored one). */
  headSha?: string | null | undefined;
  mergeCommitSha?: string | null | undefined;
  /** When the host says the PR was merged; absent from an older watcher. */
  mergedAt?: string | null | undefined;
  /** The branch the PR goes into now, or went into when merged, and the host's default branch. */
  prTarget?: string | null | undefined;
  hostDefaultBranch?: string | null | undefined;
  /** The stored or linked PR the watcher passed over: it goes into another branch, or is closed. */
  passedOver?: { id: string; target: string } | undefined;
  /** When the watcher started the provider request, on its own clock: display only ("as of"). */
  readStartedAt?: string | undefined;
  /** The read ticket the watcher took from the board before its provider request: when a read that
   *  started later was already recorded (or the ticket is for another submission), the reported
   *  head is dropped and the rest of the answer kept. */
  readTicket?: RevisionReadTicket | undefined;
}

export type DeliveryChecksTarget = 'head' | 'merge_commit';

const CI_MODES_RECORDED = new Set<string>(['required', 'none']);

const CHECK_STATES = new Set<string>(['passing', 'pending', 'failing']);

/** The `detail` JSON: the checks holding the delivery up, every check read, plus a non-legacy ciMode (no column: #30 is the head). */
const parseDetail = (detail: string | null): { failing: DeliveryFailingCheck[]; checks?: DeliveryCheck[]; ciMode?: CiMode; checksTarget?: DeliveryChecksTarget; mergeCommitSha?: string | null } => {
  if (!detail) return { failing: [] };
  try {
    const o = JSON.parse(detail) as Record<string, unknown>;
    const failing = !Array.isArray(o.failing) ? [] : o.failing
      .filter((f): f is { name: string; url?: unknown; missing?: unknown } => typeof f === 'object' && f !== null && typeof (f as { name?: unknown }).name === 'string')
      .map((f) => ({ name: f.name, url: typeof f.url === 'string' ? f.url : null, ...(f.missing === true ? { missing: true } : {}) }));
    const checks = !Array.isArray(o.checks) ? undefined : o.checks
      .filter((c): c is { name: string; state: DeliveryCheck['state']; url?: unknown } => typeof c === 'object' && c !== null
        && typeof (c as { name?: unknown }).name === 'string' && CHECK_STATES.has((c as { state?: unknown }).state as string))
      .map((c) => ({ name: c.name, state: c.state, url: typeof c.url === 'string' ? c.url : null }));
    return {
      failing, ...(checks ? { checks } : {}),
      ...(typeof o.ciMode === 'string' && CI_MODES_RECORDED.has(o.ciMode) ? { ciMode: o.ciMode as CiMode } : {}),
      ...(o.checksTarget === 'merge_commit' || o.checksTarget === 'head' ? { checksTarget: o.checksTarget } : {}),
      ...(typeof o.mergeCommitSha === 'string' && o.mergeCommitSha ? { mergeCommitSha: o.mergeCommitSha } : {}),
    };
  } catch {
    return { failing: [] };
  }
};

const serializeDetail = (obs: Pick<DeliveryObservation, 'prState' | 'failing' | 'checks' | 'ciMode' | 'checksTarget' | 'mergeCommitSha'>): string | null => {
  const failing = obs.failing && obs.failing.length > 0 ? obs.failing : null;
  const checks = obs.checks && obs.checks.length > 0 ? obs.checks.map((c) => ({ name: c.name, state: c.state, url: c.url })) : null;
  const ciMode = obs.ciMode && CI_MODES_RECORDED.has(obs.ciMode) ? obs.ciMode : null;
  const target = obs.checksTarget === 'merge_commit' ? 'merge_commit' : obs.prState === 'merged' && obs.checksTarget === 'head' ? 'head' : null;
  if (!failing && !checks && !ciMode && !target) return null;
  return JSON.stringify({ ...(failing ? { failing } : {}), ...(checks ? { checks } : {}), ...(ciMode ? { ciMode } : {}), ...(target ? { checksTarget: target, ...(target === 'merge_commit' && obs.mergeCommitSha ? { mergeCommitSha: obs.mergeCommitSha } : {}) } : {}) });
};

export function toDeliverySummary(r: DeliveryRow): DeliverySummary {
  return {
    provider: r.provider, branch: r.branch,
    prUrl: r.pr_url, prId: r.pr_id,
    prState: r.pr_state, checksState: r.checks_state,
    ...parseDetail(r.detail),
    checkedAt: r.checked_at, stateChangedAt: r.state_changed_at,
    approvedHeadSha: r.approved_head_sha, headSha: r.head_sha, submissionId: r.submission_id,
  };
}

/** Seed (or reset — INSERT OR REPLACE, so a re-approval starts a fresh observation) the delivery row. */
export function upsertDelivery(db: DB, taskId: number, seed: { provider: DeliveryProvider; branch: string; prUrl: string | null; submissionId?: number | null; approvedHeadSha?: string | null }, ts: string): void {
  const previous = deliveryRowFor(db, taskId);
  // state_changed_at doubles as the watcher fence token. Keep it monotonic when a deterministic
  // test clock or a fast pair of approvals supplies the same timestamp for two episodes.
  const previousMs = previous ? Date.parse(previous.state_changed_at) : NaN;
  const requestedMs = Date.parse(ts);
  const episodeTs = previous && Number.isFinite(previousMs) && Number.isFinite(requestedMs) && requestedMs <= previousMs
    ? new Date(previousMs + 1).toISOString()
    : ts;
  db.prepare(
    `INSERT OR REPLACE INTO task_delivery
       (task_id, provider, branch, pr_url, pr_id, pr_state, checks_state, detail, checked_at, state_changed_at, created_at, updated_at, submission_id, approved_head_sha, head_sha)
     VALUES (?, ?, ?, ?, NULL, 'unknown', 'unknown', NULL, NULL, ?, ?, ?, ?, ?, NULL)`,
  ).run(taskId, seed.provider, seed.branch, seed.prUrl, episodeTs, episodeTs, episodeTs, seed.submissionId ?? null, seed.approvedHeadSha ?? null);
}

const DELIVERY_SELECT = 'SELECT d.* FROM task_delivery d';

export function deliveryRowFor(db: DB, taskId: number): DeliveryRow | undefined {
  return db.prepare(`${DELIVERY_SELECT} WHERE d.task_id = ?`).get(taskId) as DeliveryRow | undefined;
}

export function clearDelivery(db: DB, taskId: number): void {
  db.prepare('DELETE FROM task_delivery WHERE task_id = ?').run(taskId);
}

/** Batched delivery summaries per task id — mirrors aiReviewByTaskIds' one-query shape. */
export function deliveryByTaskIds(db: DB, ids: number[]): Map<number, DeliverySummary> {
  const out = new Map<number, DeliverySummary>();
  if (ids.length === 0) return out;
  const placeholders = ids.map(() => '?').join(',');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = (db.prepare(`${DELIVERY_SELECT} WHERE d.task_id IN (${placeholders})`).all as (...a: any[]) => unknown)(...ids) as DeliveryRow[];
  const taskIds = rows.map((r) => r.task_id);
  const exhausted = deliveryExhaustionReportedByTaskIds(db, taskIds);
  const spent = spentPrsByTaskIds(db, taskIds);
  for (const r of rows) { const spentPrs = spent.get(r.task_id); out.set(r.task_id, { ...toDeliverySummary(r), repairExhausted: exhausted.has(r.task_id), ...(spentPrs ? { spentPrs } : {}) }); }
  return out;
}

/**
 * Apply one poll's observation. `checked_at` always advances; `state_changed_at` (and the
 * caller's task touch → getVersion bump) only when the observed state actually changed.
 * Returns whether it did.
 */
export function updateDeliveryObservation(db: DB, row: DeliveryRow, obs: DeliveryObservation, ts: string): { changed: boolean; accepted: boolean } {
  if (obs.expectedStateChangedAt !== undefined && obs.expectedStateChangedAt !== row.state_changed_at)
    return { changed: false, accepted: false };
  const prUrl = obs.prUrl !== undefined ? obs.prUrl : row.pr_url;
  const prId = obs.prId !== undefined ? obs.prId : row.pr_id;
  const detail = serializeDetail(obs);
  const headSha = obs.headSha !== undefined ? obs.headSha : row.head_sha;
  const changed =
    prUrl !== row.pr_url || prId !== row.pr_id ||
    obs.prState !== row.pr_state || obs.checksState !== row.checks_state ||
    detail !== row.detail || headSha !== row.head_sha;
  db.prepare(
    `UPDATE task_delivery SET pr_url = ?, pr_id = ?, pr_state = ?, checks_state = ?, detail = ?, head_sha = ?,
       checked_at = ?, state_changed_at = ?, updated_at = ?
     WHERE task_id = ?`,
  ).run(prUrl, prId, obs.prState, obs.checksState, detail, headSha, ts, changed ? ts : row.state_changed_at, ts, row.task_id);
  return { changed, accepted: true };
}

/** Writer and reader for merged-PR completion notes sit side by side so they stay in lockstep. */
export const formatMergedCompletionBody = (prRef: string, checksState: string, followUp: string | null): string =>
  `PR ${prRef} merged; checks ${checksState}. Original delivery complete; ` + (followUp ? `follow-up ${followUp} tracks the post-merge check repair.` : 'further CI repair is separate work.');
const MERGED_COMPLETION_RE = /^PR (\S+) merged; checks (?:(?:green|not configured)$|\S+; merge resolved the original task \(CI status retained\)$|\S+\. Original delivery complete; (?:further CI repair is separate work\.|follow-up \S+ tracks the post-merge check repair\.)(?:\n|$))/;
/** The note for a merged PR of an earlier round, and its reader. Only recordDeliveryCheck writes it: addComment refuses it from an agent. */
export const formatEarlierPrBody = (prRef: string): string => `PR ${prRef} belongs to an earlier round of this task, so it does not complete this one.`;
const EARLIER_PR_RE = /^PR (\S+) belongs to an earlier round of this task, so it does not complete this one\.$/;
export const isEarlierPrNote = (body: string): boolean => EARLIER_PR_RE.test(body.trim());
/** Does a PR go into the meant branch: the workspace's base branch, else the host's default branch?
 *  Both names from the host are bare; only the workspace's setting can be stored as a full ref. */
export function targetFit(target: string | null | undefined, baseBranch: string | null | undefined, hostDefault: string | null | undefined): 'match' | 'mismatch' | 'unknown' {
  const meant = baseBranch?.replace(/^refs\/heads\//, '') || hostDefault;
  return !target || !meant ? 'unknown' : target === meant ? 'match' : 'mismatch';
}
/** The note for a PR into another branch than the meant one. It does not make the PR spent: its
 *  target can change. Like the note above, addComment refuses it from an agent. */
export const formatOtherTargetBody = (prRef: string, target: string, meant: string): string =>
  `PR ${prRef} goes into \`${target}\`, not \`${meant}\`, so merging it does not complete this task. Point it at \`${meant}\`, open another pull request, or use Mark done.`;
export const isOtherTargetNote = (body: string): boolean => /^PR \S+ goes into `.+`, not `.+`, so merging it does not complete this task\./.test(body.trim());
/** Was that note written for this PR (and, when given, this target)? */
export function hasOtherTargetNote(db: DB, taskId: number, prRef: string, target?: string): boolean {
  const start = `PR ${prRef} goes into \`${target === undefined ? '' : `${target}\`, not \``}`;
  const rows = db.prepare(`SELECT body FROM activity WHERE task_id = ? AND type = 'comment' AND actor = 'agent' AND body LIKE 'PR % goes into %'`).all(taskId) as Array<{ body: string }>;
  return rows.some((r) => r.body.startsWith(start) && isOtherTargetNote(r.body));
}
/** Is `url` a PR of the same repository as `deliveredUrl` that has such a note, or that this check read and passed over? */
export function isPassedOver(db: DB, taskId: number, url: string, deliveredUrl: string, passedOver: string | undefined): boolean {
  const repo = (u: string): string => u.replace(/\d+$/, ''), id = prIdFromUrl(url);
  return id !== null && repo(url) === repo(deliveredUrl) && (id === passedOver || hasOtherTargetNote(db, taskId, id));
}
/**
 * Does this merged PR belong to a round before a person last started the task anew? All three moves
 * below drop the delivery as new work. With a known approved commit it is taken as an earlier
 * round's when it was merged at or before the later of the reopening and that commit's first hand-in
 * (first: the same commit may be handed in again after the merge), or when its head was handed in by
 * the reopening. This goes by times and heads, not by what the commits contain. A PR whose head is
 * the approved commit is this round's, whenever it was merged. Without a known approved commit
 * nothing shows a mismatch, so only a merge at or before the reopening counts.
 */
export function isEarlierRoundPr(db: DB, row: DeliveryRow, obs: DeliveryObservation): boolean {
  if (obs.prState !== 'merged' || (obs.headSha && obs.headSha === row.approved_head_sha)) return false;
  const reopened = db.prepare(`SELECT created_at AS at FROM activity WHERE task_id = ? AND type = 'status_change' AND actor = 'human'
    AND to_status = 'queued' AND from_status IN ('done', 'delivering', 'cancelled') ORDER BY id DESC LIMIT 1`).get(row.task_id) as { at: string } | undefined;
  if (!reopened) return false;
  const firstHandedIn = (head: string | null | undefined): number => head ? Date.parse((db.prepare(`SELECT MIN(created_at) AS at FROM task_submission
    WHERE task_id = ? AND stage = 'implementation' AND head_sha = ?`).get(row.task_id, head) as { at: string | null }).at ?? '') : NaN;
  const reopenedMs = Date.parse(reopened.at), approvedMs = firstHandedIn(row.approved_head_sha);
  // an unreadable time is NaN, and every comparison with it is false
  if (Date.parse(obs.mergedAt ?? '') <= (approvedMs > reopenedMs ? approvedMs : reopenedMs)) return true;
  return row.approved_head_sha !== null && firstHandedIn(obs.headSha) <= reopenedMs;
}
const prIdFromUrl = (url: string | null | undefined): string | null => {
  const gh = url ? /\/pull\/(\d+)(?:$|[/?#])/.exec(url) : null;
  if (gh) return `#${gh[1]}`;
  const ado = url ? /\/pullrequest\/(\d+)(?:$|[/?#])/i.exec(url) : null;
  return ado ? `!${ado[1]}` : null;
};
export function isSpentPr(spent: readonly string[] | undefined, pr: { id?: string | null; url?: string | null }): boolean {
  if (!spent?.length) return false;
  const keys = new Set<string>();
  for (const s of spent) { keys.add(s); const id = prIdFromUrl(s); if (id) keys.add(id); }
  const urlId = prIdFromUrl(pr.url);
  return (pr.id != null && keys.has(pr.id)) || (pr.url != null && keys.has(pr.url)) || (urlId !== null && keys.has(urlId));
}
export function spentPrsByTaskIds(db: DB, taskIds: number[]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  if (taskIds.length === 0) return out;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = (db.prepare(`SELECT a.task_id, a.type, a.body FROM activity a JOIN task t ON t.id = a.task_id WHERE a.task_id IN (${taskIds.map(() => '?').join(',')}) AND t.status != 'done' AND a.actor = 'agent' AND ((a.type = 'status_change' AND a.to_status = 'done') OR (a.type = 'comment' AND a.body LIKE 'PR % belongs to an earlier round of this task, %')) ORDER BY a.id ASC`).all as (...a: any[]) => unknown)(...taskIds) as Array<{ task_id: number; type: string; body: string | null }>;
  for (const r of rows) {
    const m = r.body ? (r.type === 'comment' ? EARLIER_PR_RE : MERGED_COMPLETION_RE).exec(r.body) : null;
    if (!m || m[1] === 'current') continue;
    const list = out.get(r.task_id) ?? [];
    if (!list.includes(m[1]!)) list.push(m[1]!);
    out.set(r.task_id, list);
  }
  return out;
}
export const spentPrsFor = (db: DB, taskId: number, status: Status): string[] => status === 'done' ? [] : (spentPrsByTaskIds(db, [taskId]).get(taskId) ?? []);
