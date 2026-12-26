import { classifyMergedPr, type RemoteRef, type DeliveryChecksState, type DeliveryChecksTarget, type DeliveryFailingCheck } from '@agentfactory/core';

/** What one provider poll observed about a task's PR. */
export interface PrObservation {
  id: string;
  url: string;
  state: 'open' | 'merged' | 'closed'; // closed = closed/abandoned WITHOUT merging
  headSha: string | null;
  mergeCommitSha: string | null;
  mergedAt?: string | null;
  approvedHeadIncluded?: boolean;
  mergeConflict?: { detail: string | null };
  /** The PR description as the host returned it ('' when empty); absent when the response did not
   *  carry one, so the watcher leaves the board-managed section alone. */
  body?: string;
}

/** One check the host reported, folded to the three states a verdict needs. */
export interface ObservedCheck {
  name: string;
  state: 'passing' | 'pending' | 'failing';
  url: string | null;
}

export interface DeliveryCheckResult {
  /** null = no PR found for the branch (recorded as pr_state 'not_found'; the watcher keeps waiting). */
  pr: PrObservation | null;
  checks: { state: DeliveryChecksState; failing: DeliveryFailingCheck[] };
  /** Every check behind `checks`, by name — what a workspace's requiredChecks are judged on. Absent
   *  when the poll read no checks (no PR, unknown commit, merge conflict). */
  observed?: ObservedCheck[];
  /** The commit the checks describe; only 'merge_commit' is post-merge evidence. Absent = head. */
  checksTarget?: DeliveryChecksTarget;
}

/** Commit status published by the watcher to attest a proven local runner verification. */
export interface CommitStatusInput {
  context: string;
  state: 'success';
  description: string;
  targetUrl?: string | null | undefined;
}

export interface DeliveryProviderApi {
  key: 'github' | 'azdo';
  /**
   * Observe the PR (by `prUrl` when the finish protocol recorded one, else by head branch)
   * and its checks. `postMergeChecks` switches a merged PR's check target from the PR head
   * to the merge commit. Throws ProviderHttpError on HTTP failure — the watcher backs off.
   */
  check(remote: RemoteRef, branch: string, prUrl: string | null, opts: { postMergeChecks: boolean; approvedHeadSha?: string | null; approvedAt?: string | null }): Promise<DeliveryCheckResult>;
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

/** Pick the PR for a delivery using core's `classifyMergedPr` (direct PR first, else branch list). */
export async function resolveDeliveryPr<T>(
  direct: (() => Promise<T>) | null, list: () => Promise<T[]>, toObs: (pr: T) => PrObservation,
  opts: { approvedHeadSha?: string | null | undefined; approvedAt?: string | null | undefined },
  containsCommit: (baseSha: string, headSha: string) => Promise<boolean>,
): Promise<{ pr: T; obs: PrObservation } | null> {
  const pick = async (prs: T[]): Promise<{ pr: T; obs: PrObservation } | null> => {
    const items = prs.map((pr) => ({ pr, obs: toObs(pr) }));
    const check: typeof items = [];
    for (const it of items) {
      if (it.obs.state !== 'merged') continue;
      const v = classifyMergedPr({ ...opts, headSha: it.obs.headSha, mergedAt: it.obs.mergedAt ?? null });
      if (v === 'counts') return it;
      if (v === 'needs_containment' && it.obs.headSha && opts.approvedHeadSha) check.push(it);
    }
    for (const it of check)
      if (await containsCommit(opts.approvedHeadSha!, it.obs.headSha!)) return { pr: it.pr, obs: { ...it.obs, approvedHeadIncluded: true } };
    return items.find((i) => i.obs.state === 'open') ?? items.find((i) => i.obs.state === 'closed') ?? null;
  };
  return (direct ? await pick([await direct()]) : null) ?? pick(await list());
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
