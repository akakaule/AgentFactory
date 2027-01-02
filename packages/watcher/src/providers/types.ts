import { targetFit, type RemoteRef, type DeliveryChecksState, type DeliveryChecksTarget, type DeliveryFailingCheck, type SubmissionCheckItem } from '@agentfactory/core';

/** What one provider poll observed about a task's PR. */
export interface PrObservation {
  id: string;
  url: string;
  state: 'open' | 'merged' | 'closed'; // closed = closed/abandoned WITHOUT merging
  draft?: boolean;
  headSha: string | null;
  mergeCommitSha: string | null;
  /** When the host merged it, as the host wrote it; absent while unmerged or not reported. */
  mergedAt?: string;
  /** The bare name of the branch it goes into now, or went into when merged. */
  target?: string;
  /** The repository's default branch; absent when the host did not say. */
  defaultBranch?: string;
  mergeConflict?: { detail: string | null };
  /** The PR description as the host returned it ('' when empty); absent when the response did not
   *  carry one, so the watcher leaves the board-managed section alone. */
  body?: string;
}

/** One check the host reported, folded to the three states a verdict needs. */
export interface ObservedCheck {
  name: string;
  state: 'passing' | 'pending' | 'failing' | 'unknown';
  url: string | null;
  suite?: true;
}

export interface DeliveryCheckResult {
  /** null = no PR found for the branch (recorded as pr_state 'not_found'; the watcher keeps waiting). */
  pr: PrObservation | null;
  checks: { state: DeliveryChecksState; failing: DeliveryFailingCheck[] };
  /** Every check behind `checks`, by name — what a workspace's requiredChecks are judged on. Absent
   *  when the poll read no checks (no PR, unknown commit, merge conflict). */
  observed?: ObservedCheck[];
  incomplete?: true;
  /** The stored or linked PR, when another PR was taken instead (it goes into another branch, or is closed). */
  passedOver?: PrObservation;
  /** The commit the checks describe; only 'merge_commit' is post-merge evidence. Absent = head. */
  checksTarget?: DeliveryChecksTarget;
}

/** What an active delivery's PR is judged by: the workspace's base branch and the approved commit. */
export interface Meant { base: string | null; approvedHead: string | null }

export const goesElsewhere = (pr: PrObservation, meant: Meant | undefined): boolean =>
  !!meant && targetFit(pr.target, meant.base, pr.defaultBranch) === 'mismatch';

/** Is the stored or linked PR reason to look for another one of the branch? */
export const mayGiveWay = (pr: PrObservation, meant: Meant | undefined): boolean =>
  goesElsewhere(pr, meant) || (!!meant && pr.state === 'closed' && !!pr.target);

/** Both heads known and different: what is said of `observed` says nothing about the approved commit. */
export function isOtherHead(observed: string | null | undefined, approved: string | null | undefined): boolean {
  return !!observed && !!approved && observed.toLowerCase() !== approved.toLowerCase();
}

/**
 * The PR of a branch: one into the meant branch first, merged before open. Without one, the stored
 * or linked PR stays, unless it is closed and went into another branch; then any merged or open one.
 * A merge of another commit than the approved one never takes the place of a stored or linked PR.
 * `kept` was read by itself, so its entry in the list, which may be older, does not count.
 * Null when `all` and `kept` hold nothing but closed PRs that nobody named.
 */
export function choosePr<T>(kept: T | null, all: T[], obs: (p: T) => PrObservation, meant: Meant | undefined): T | null {
  const list = all.filter((p) => !(kept && (obs(p).id === obs(kept).id || (obs(p).state === 'merged' && isOtherHead(obs(p).headSha, meant?.approvedHead)))));
  const live = (prs: T[]): T | undefined => prs.find((p) => obs(p).state === 'merged') ?? prs.find((p) => obs(p).state === 'open');
  return live(list.filter((p) => !goesElsewhere(obs(p), meant)))
    ?? (kept && !(obs(kept).state === 'closed' && goesElsewhere(obs(kept), meant)) ? kept : live(list) ?? kept);
}

/** Commit status published by the watcher to attest a proven local runner verification. */
export interface CommitStatusInput {
  context: string;
  state: 'success';
  description: string;
  targetUrl?: string | null | undefined;
}

export type DraftChecksResult =
  | { owned: false }
  | { owned: true; headSha: string | null; headMismatch: true }
  | { owned: true; headSha: string; headMismatch?: false; suitesComplete: boolean; checks: SubmissionCheckItem[] };

export type DraftReadyCheck = { status: 'ready'; nodeId: string } | { status: 'mismatch' | 'left'; reason: string };
export type MarkReadyOutcome = { ok: true } | { ok: false; reason: string };

export interface DeliveryProviderApi {
  key: 'github' | 'azdo';
  /**
   * Observe the PR (by `prUrl` when the finish protocol recorded one, else by head branch)
   * and its checks. `postMergeChecks` switches a merged PR's check target from the PR head
   * to the merge commit. With `meant`, a PR into another branch than the meant one (`base`, else the
   * default branch) gives way to one into it, and its checks are not read; a closed one gives way too. Throws ProviderHttpError on HTTP failure — the watcher backs off.
   */
  check(remote: RemoteRef, branch: string, prUrl: string | null, opts: { postMergeChecks: boolean; spentPrs?: readonly string[]; meant?: Meant }): Promise<DeliveryCheckResult>;
  /**
   * Best-effort: pull concise error excerpts for a failing verdict — the build-log issues (ADO
   * timeline) or check-run output (GitHub) behind the red checks — so the requeue note hands the
   * fixing worker the actual errors, not just check names. Called by the watcher ONLY when
   * checks.state === 'failing', with the just-observed `result` (so it can reuse the PR head sha /
   * failing-check URLs). A throw or empty array degrades the bounce to names-only.
   */
  describeFailures?(remote: RemoteRef, result: DeliveryCheckResult, opts: { postMergeChecks: boolean }): Promise<string[]>;
  /**
   * Open a PR from `branch` into `base` when given (the workspace's configured base branch), else
   * into the repository's default branch (looked up on the host). Called
   * by the watcher only for a delivering task with no PR of its own. Returns null when the host
   * reports that an open PR for the branch already exists — the next check's search finds it.
   * Throws ProviderHttpError for anything else (auth/scope, validation), and the watcher backs off.
   */
  openPullRequest(remote: RemoteRef, req: OpenPullRequest): Promise<PrObservation | null>;
  /**
   * Replace the description of the PR `prId` (the observation's id) verbatim. Called by the watcher
   * only when the board-managed section changed, with a body of at most `maxBodyLength`
   * characters. Throws ProviderHttpError on HTTP failure.
   */
  updatePullRequestBody(remote: RemoteRef, prId: string, body: string): Promise<void>;
  /**
   * Merge the open PR `prId`, but only while its head is still `headSha` (the approved commit).
   * Resolves `{ merged: false, reason }` when the host refuses the merge (branch protection, not
   * mergeable, head moved) — the watcher keeps waiting. Throws ProviderHttpError for auth, rate
   * limits and anything else. Optional: only GitHub merges; Azure DevOps leaves it to a human.
   */
  mergePullRequest?(remote: RemoteRef, prId: string, req: { headSha: string; method: MergeMethod }): Promise<MergeOutcome>;
  /**
   * Publish a commit status (e.g. `agentfactory/local-ci`) on an exact commit SHA to attest a
   * proven local runner verification before opening the PR. Throws ProviderHttpError on HTTP error.
   */
  publishCommitStatus?(remote: RemoteRef, headSha: string, status: CommitStatusInput): Promise<void>;
  /**
   * Close PR `prId` without merging and end its text with `line`, in one request; its branch stays.
   * Reads the PR right before and returns false, writing nothing, unless it is still an open draft
   * whose text holds `mark`. Optional: only GitHub gets early drafts.
   */
  closeDraft?(remote: RemoteRef, prId: string, mark: string, line: string): Promise<boolean>;
  /** Read checks for the exact submitted commit on an open draft carrying `mark`. Writes nothing. */
  readDraftChecks?(remote: RemoteRef, prId: string, mark: string, commitSha: string): Promise<DraftChecksResult>;
  /** Read PR `prId` (open draft + `mark` + `headSha`), then send one non-throwing GraphQL mark-ready call. */
  checkReadyDraft?(remote: RemoteRef, prId: string, mark: string, headSha: string): Promise<DraftReadyCheck>;
  markDraftReady?(remote: RemoteRef, nodeId: string): Promise<MarkReadyOutcome>;
  /** The longest PR description the host accepts. */
  readonly maxBodyLength: number;
}

export type MergeMethod = 'merge' | 'squash' | 'rebase';
export type MergeOutcome = { merged: true } | { merged: false; reason: string };

export interface OpenPullRequest {
  branch: string;
  /** The bare target branch name (e.g. `develop`); null/omitted = the host's default branch. */
  base?: string | null | undefined;
  title: string;
  body: string;
  draft?: boolean | undefined;
  /** Azure DevOps work item IDs to attach via `workItemRefs` when creating the PR. */
  workItemIds?: number[] | undefined;
}

/**
 * Cap + dedupe + truncate error excerpts before they go into a requeue note — bounds the comment
 * size regardless of how noisy a build log is. Shared by both providers.
 */
const MAX_EXCERPTS = 15;
const MAX_EXCERPT_LEN = 600;
export function capExcerpts(lines: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of lines) {
    const msg = raw.trim();
    if (!msg) continue;
    const clipped = msg.length > MAX_EXCERPT_LEN ? `${msg.slice(0, MAX_EXCERPT_LEN)}…` : msg;
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    out.push(clipped);
    if (out.length >= MAX_EXCERPTS) break;
  }
  return out;
}

/** An HTTP-level provider failure; `pauseUntilMs` set ⇒ a rate limit the whole watcher should respect. */
export class ProviderHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly pauseUntilMs: number | null = null,
  ) {
    super(message);
    this.name = 'ProviderHttpError';
  }
}
