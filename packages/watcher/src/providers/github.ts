import { LOCAL_CI_STATUS_CONTEXT, isSpentPr, type RemoteRef, type DeliveryChecksState, type DeliveryFailingCheck, type SubmissionCheckItem } from '@agentfactory/core';
import type { FetchJson, FetchResponse } from '../types.js';
import { ProviderHttpError, capExcerpts, type CommitStatusInput, type DeliveryCheckResult, type DeliveryProviderApi, type DraftChecksResult, type DraftReadyCheck, type MarkReadyOutcome, type MergeOutcome, type ObservedCheck, type PrObservation } from './types.js';

/**
 * GitHub via REST with a token — deliberately not the `gh` CLI: a long-lived poller wants the
 * rate-limit headers (principled global pauses), no process spawn per task per poll, and no
 * dependency on `gh auth` state on whatever host runs the watcher. ~3 calls per task per poll
 * against a 5,000/h authed budget.
 */

interface GitHubPr {
  number: number;
  node_id?: string;
  html_url: string;
  state: 'open' | 'closed';
  draft?: boolean;
  merged?: boolean;               // present on GET /pulls/{n}, absent on the list endpoint
  merged_at: string | null;       // list endpoint's merge signal
  mergeable?: boolean | null;      // null while GitHub is still computing mergeability
  mergeable_state?: string | null; // undocumented REST detail; "dirty" means merge conflicts
  head: { sha: string };
  merge_commit_sha: string | null;
  body?: string | null;
}
interface CheckRun {
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | string;
  conclusion: string | null; // success | failure | neutral | cancelled | timed_out | action_required | skipped | stale
  html_url: string | null;
  details_url: string | null;
  output?: { title?: string | null; summary?: string | null } | null; // the annotated failure text
}
interface CommitStatus { state: string; context: string; target_url: string | null; }
interface CheckSuite {
  id?: number | string;
  status: string; conclusion: string | null; latest_check_runs_count?: number;
  created_at?: string | null; updated_at?: string | null;
  html_url?: string | null;
  app?: { id?: number | null; slug?: string | null; name?: string | null } | null;
}
interface WorkflowRun { id?: number | string; check_suite_id?: number; workflow_id?: number; status?: string; conclusion?: string | null; }
type SuiteWorkflow = { wf: number; completed: boolean; passing: boolean };

const IDLE_APP_SUITE_MS = 10 * 60_000;
const isGitHubActionsSuite = (s: CheckSuite): boolean => {
  const slug = s.app?.slug?.trim();
  return slug ? slug === 'github-actions' : s.app?.name?.trim() === 'GitHub Actions';
};
const isIdleAppSuite = (s: CheckSuite, nowMs: number): boolean => {
  if (s.status === 'completed' || (s.latest_check_runs_count ?? 0) > 0 || isGitHubActionsSuite(s)) return false;
  const at = Date.parse(s.updated_at ?? s.created_at ?? '');
  return Number.isFinite(at) && nowMs - at > IDLE_APP_SUITE_MS;
};

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);
const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const FAILING_STATUS_STATES = new Set(['failure', 'error']);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isKnownConclusion = (c: string | null): boolean => c !== null && (PASSING_CONCLUSIONS.has(c) || FAILING_CONCLUSIONS.has(c));
const runState = (r: CheckRun): ObservedCheck['state'] => r.status !== 'completed' ? 'pending'
  : r.conclusion !== null && FAILING_CONCLUSIONS.has(r.conclusion) ? 'failing' : r.conclusion !== null && PASSING_CONCLUSIONS.has(r.conclusion) ? 'passing' : 'unknown';
const statusState = (s: CommitStatus): ObservedCheck['state'] =>
  s.state === 'pending' ? 'pending' : FAILING_STATUS_STATES.has(s.state) ? 'failing' : s.state === 'success' ? 'passing' : 'unknown';
const SUITE_FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
const suiteIsLater = (a: CheckSuite, b: CheckSuite): boolean => {
  const ta = Date.parse(a.created_at ?? ''), tb = Date.parse(b.created_at ?? '');
  return Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb ? ta > tb : typeof a.id === 'number' && typeof b.id === 'number' && a.id > b.id;
};
const isReplacedCancelled = (c: CheckSuite, suites: CheckSuite[], workflows?: ReadonlyMap<number, SuiteWorkflow>): boolean => {
  const cw = typeof c.id === 'number' ? workflows?.get(c.id) : undefined;
  if (!isGitHubActionsSuite(c) || typeof c.id !== 'number' || (workflows && !cw?.completed)) return false;
  return suites.some((s) => s !== c && s.status === 'completed' && s.conclusion !== null && PASSING_CONCLUSIONS.has(s.conclusion)
    && isGitHubActionsSuite(s) && typeof s.id === 'number' && suiteIsLater(s, c)
    && (!workflows || (!!workflows.get(s.id)?.passing && workflows.get(s.id)?.wf === cw!.wf)));
};
const failingSuites = (suites: CheckSuite[], runs: CheckRun[], conclusions = FAILING_CONCLUSIONS, suffix = ''): DeliveryFailingCheck[] =>
  runs.some((r) => runState(r) === 'failing') ? []
    : suites.filter((s) => s.status === 'completed' && s.conclusion !== null && conclusions.has(s.conclusion))
      .map((s) => ({ name: `${s.app?.name?.trim() || 'workflow'}${suffix}`, url: typeof s.html_url === 'string' && s.html_url.trim() ? s.html_url.trim() : null }));
const hasUnknownSuite = (suites: CheckSuite[]): boolean =>
  suites.some((s) => s.status === 'completed' && !isKnownConclusion(s.conclusion));
const hasUnresolvedSuite = (suites: CheckSuite[], workflows?: ReadonlyMap<number, SuiteWorkflow>): boolean =>
  suites.some((s) => s.status === 'completed' && (!isKnownConclusion(s.conclusion)
    || s.conclusion === 'action_required' || (s.conclusion === 'cancelled' && !isReplacedCancelled(s, suites, workflows))));
const hasPendingActionsSuite = (suites: CheckSuite[]): boolean =>
  suites.some((s) => s.status !== 'completed' && isGitHubActionsSuite(s));
const CHECK_RUNS_PER_PAGE = 100;
const CHECK_RUNS_MAX_PAGES = 10;
const MARK_READY_MUTATION = 'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}';

function toPr(pr: GitHubPr): PrObservation {
  const merged = pr.merged === true || pr.merged_at !== null;
  const detail =
    pr.mergeable_state === 'dirty'
      ? 'GitHub reports mergeable_state=dirty'
      : pr.mergeable === false
        ? 'GitHub reports mergeable=false'
        : null;
  const obs: PrObservation = {
    id: `#${pr.number}`,
    url: pr.html_url,
    state: merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
    ...(pr.draft ? { draft: true } : {}),
    headSha: pr.head.sha,
    mergeCommitSha: pr.merge_commit_sha,
    ...(pr.merged_at ? { mergedAt: pr.merged_at } : {}),
    ...(pr.body !== undefined ? { body: pr.body ?? '' } : {}),
  };
  return detail ? { ...obs, mergeConflict: { detail } } : obs;
}

/** Fold check-runs + legacy commit statuses into one verdict (red beats pending beats green).
 *  Self-published local-CI attestation statuses (`agentfactory/local-ci`) are excluded from the
 *  legacy aggregate so the watcher never mistakes its own pre-PR status for a completed host CI run;
 *  they stay visible in `observedChecks` for explicit `requiredChecks` and deduplication. */
export function combineChecks(runs: CheckRun[], statuses: CommitStatus[], complete = true): { state: DeliveryChecksState; failing: DeliveryFailingCheck[] } {
  const failing: DeliveryFailingCheck[] = [];
  let pending = false, unknown = !complete;
  for (const r of runs) {
    if (r.status !== 'completed') pending = true;
    else if (r.conclusion !== null && FAILING_CONCLUSIONS.has(r.conclusion)) failing.push({ name: r.name, url: r.html_url ?? r.details_url ?? null });
    else if (r.conclusion === null || !PASSING_CONCLUSIONS.has(r.conclusion)) unknown = true;
  }
  const externalStatuses = statuses.filter((s) => s.context !== LOCAL_CI_STATUS_CONTEXT);
  for (const s of externalStatuses) {
    if (s.state === 'pending') pending = true;
    else if (FAILING_STATUS_STATES.has(s.state)) failing.push({ name: s.context, url: s.target_url ?? null });
    else if (s.state !== 'success') unknown = true;
  }
  if (failing.length > 0) return { state: 'failing', failing };
  if (pending) return { state: 'pending', failing: [] };
  if (unknown) return { state: 'unknown', failing: [] };
  if (runs.length === 0 && externalStatuses.length === 0) return { state: 'none', failing: [] };
  return { state: 'passing', failing: [] };
}

/** Every check-run and commit status by name, in the states `combineChecks` folds them to. */
export function observedChecks(runs: CheckRun[], statuses: CommitStatus[]): ObservedCheck[] {
  return [
    ...runs.map((r): ObservedCheck => ({ name: r.name, url: r.html_url ?? r.details_url ?? null, state: runState(r) })),
    ...statuses.map((s): ObservedCheck => ({ name: s.context, url: s.target_url ?? null, state: statusState(s) })),
  ];
}

export function makeGitHubProvider(opts: { fetchJson: FetchJson; token: string | null; apiBase: string; now: () => number }): DeliveryProviderApi {
  const { fetchJson, token, apiBase, now } = opts;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'agentfactory-watcher',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  /** `writeScope` names the permission a write needs, for the auth-failure message. */
  const guard = (res: FetchResponse, url: string, writeScope?: string): FetchResponse => {
    if (res.status === 200 || (writeScope && res.status === 201)) return res;
    // Primary rate limit: remaining 0 + a reset epoch. Secondary/abuse: 429 or retry-after.
    const remaining = Number(res.headers['x-ratelimit-remaining'] ?? NaN);
    const reset = Number(res.headers['x-ratelimit-reset'] ?? NaN);
    const retryRaw = res.headers['retry-after'];
    const retrySecs = retryRaw !== undefined ? Number(retryRaw) : NaN;
    const retryMs = Number.isFinite(retrySecs) ? now() + retrySecs * 1000 : retryRaw ? Date.parse(retryRaw) : NaN;
    const msg = typeof (res.body as { message?: unknown } | null)?.message === 'string' ? (res.body as { message: string }).message : '';
    const secondary = res.status === 403 && (Number.isFinite(retryMs) || /secondary rate limit|rate limit exceeded|abuse detection/i.test(msg));
    if (res.status === 429 || secondary || ((res.status === 403 || res.status === 401) && remaining === 0)) {
      const pause = Number.isFinite(retryMs) ? retryMs : Number.isFinite(reset) ? reset * 1000 : now() + 60_000;
      throw new ProviderHttpError(`github ${res.status} for ${url}`, res.status, pause);
    }
    // Auth (not rate limit): a bad/missing token is 401; a token without repo read scope is 403
    // with rate-limit budget remaining. Both mean "fix the token", not "back off and retry".
    if (res.status === 401 || res.status === 403) {
      const scope = writeScope ?? 'repo read scope';
      throw new ProviderHttpError(
        `github auth failed (${res.status}) — the token is missing, invalid, or lacks ${scope}: ${url}`,
        res.status,
      );
    }
    throw new ProviderHttpError(`github ${res.status} for ${url}`, res.status);
  };

  const get = async (url: string): Promise<unknown> => guard(await fetchJson(url, { headers }), url).body;
  // Every page up to CHECK_RUNS_MAX_PAGES; `complete` is true only when a short page ended the list.
  // `items` may be the caller's own list: it keeps what was read when a later request throws.
  const getPaged = async <T>(path: string, field: string, nameKey?: string, items: T[] = []): Promise<{ items: T[]; complete: boolean }> => {
    const seen = new Set<string | number>();
    let malformed = false, total: number | null = null, distinct = 0;
    for (let page = 1; page <= CHECK_RUNS_MAX_PAGES; page++) {
      const body = await get(`${path}${path.includes('?') ? '&' : '?'}per_page=${CHECK_RUNS_PER_PAGE}&page=${page}`);
      if (!isObj(body) || !Array.isArray(body[field])) return { items, complete: false };
      if (typeof body.total_count === 'number' && Number.isFinite(body.total_count)) total = Math.max(total ?? 0, body.total_count);
      const raw = body[field] as unknown[];
      for (const entry of raw) {
        if (!isObj(entry) || (nameKey && (typeof entry[nameKey] !== 'string' || !entry[nameKey].trim()))) { malformed = true; continue; }
        const id = entry.id, hasId = typeof id === 'number' || (typeof id === 'string' && id.length > 0);
        if (hasId && seen.has(id)) malformed = true;
        else { if (hasId) seen.add(id); distinct++; }
        items.push(entry as T);
      }
      if (raw.length < CHECK_RUNS_PER_PAGE) return { items, complete: !malformed && (total === null || distinct >= total) };
    }
    return { items, complete: false };
  };
  const readCommitChecks = async (repo: string, sha: string, into: { runs: CheckRun[]; statuses: CommitStatus[] } = { runs: [], statuses: [] }) => {
    const runs = await getPaged<CheckRun>(`${repo}/commits/${sha}/check-runs`, 'check_runs', 'name', into.runs);
    const statuses = await getPaged<CommitStatus>(`${repo}/commits/${sha}/status`, 'statuses', 'context', into.statuses);
    return { runs: runs.items, statuses: statuses.items, complete: runs.complete && statuses.complete };
  };
  /** The named checks on a merge commit in the host's own words, made valid: the board refuses a whole report over one bad field. */
  const readNamedChecks = async (repo: string, sha: string, names: readonly string[]) => {
    const text = (v: unknown): string | null => typeof v === 'string' && v ? v : null;
    const into: { runs: CheckRun[]; statuses: CommitStatus[] } = { runs: [], statuses: [] };
    const named = () => [
      ...into.runs.map((r) => ({ name: r.name, url: text(r.html_url) ?? text(r.details_url), result: r.status !== 'completed' ? 'pending' : text(r.conclusion) ?? 'unknown' })),
      ...into.statuses.map((s) => ({ name: s.context, url: text(s.target_url), result: s.state === 'error' ? 'failure' : text(s.state) ?? 'unknown' })),
    ].filter((c) => names.includes(c.name));
    try { const { complete } = await readCommitChecks(repo, sha, into); return { checks: named(), complete }; }
    catch (readError) { return { checks: named(), complete: false, readError }; }
  };
  const readSuiteWorkflows = async (repo: string, sha: string): Promise<Map<number, SuiteWorkflow> | null> => {
    const map = new Map<number, SuiteWorkflow>();
    try {
      const page = await getPaged<WorkflowRun>(`${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}`, 'workflow_runs', 'status');
      if (!page.complete) return null;
      for (const { check_suite_id: sid, workflow_id: wf, status, conclusion } of page.items) {
        if (typeof sid !== 'number' || !Number.isInteger(sid) || typeof wf !== 'number' || !Number.isInteger(wf)) return null;
        const prev = map.get(sid);
        if (prev && prev.wf !== wf) return null;
        const done = status === 'completed', pass = done && typeof conclusion === 'string' && PASSING_CONCLUSIONS.has(conclusion);
        map.set(sid, { wf, completed: (prev?.completed ?? true) && done, passing: (prev?.passing ?? true) && pass });
      }
      return map;
    } catch { return null; }
  };
  const repoUrl = (remote: { owner: string; repo: string }): string =>
    `${apiBase}/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}`;

  const prApiUrl = (remote: RemoteRef, prId: string): string => {
    if (remote.provider !== 'github') throw new Error('github provider got a non-github remote');
    const num = /^#(\d+)$/.exec(prId)?.[1];
    if (!num) throw new Error(`not a GitHub PR id: ${prId}`);
    return `${repoUrl(remote)}/pulls/${num}`;
  };
  const patchPr = async (url: string, fields: { body: string; state?: 'closed' }, what: string): Promise<void> => {
    guard(await fetchJson(url, { headers, method: 'PATCH', body: JSON.stringify(fields) }), url, `Pull requests: write (needed to ${what} the PR)`);
  };

  return {
    key: 'github',
    async check(remote, branch, prUrl, { postMergeChecks, spentPrs, verifyMerge }): Promise<DeliveryCheckResult> {
      if (remote.provider !== 'github') throw new Error('github provider got a non-github remote');
      const repo = `${apiBase}/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}`;

      // The finish protocol's pr link is authoritative when present (unless spent by an earlier
      // completion); head-branch search is the fallback. state=all → a merged/closed PR is still
      // found after its branch is deleted, with spent PRs excluded.
      let pr: GitHubPr | null = null;
      const num = prUrl && !isSpentPr(spentPrs, { url: prUrl }) ? /\/pull\/(\d+)(?:$|[/?#])/.exec(prUrl)?.[1] : undefined;
      if (num) {
        const direct = (await get(`${repo}/pulls/${num}`)) as GitHubPr;
        if (!isSpentPr(spentPrs, { id: `#${direct.number}`, url: direct.html_url })) pr = direct;
      }
      if (!pr) {
        const list = ((await get(
          `${repo}/pulls?head=${encodeURIComponent(`${remote.owner}:${branch}`)}&state=all&sort=updated&direction=desc&per_page=10`,
        )) as GitHubPr[]).filter((p) => !isSpentPr(spentPrs, { id: `#${p.number}`, url: p.html_url }));
        // a merged PR wins, then the open one, then the most recently updated (a closed retry
        // can be updated more recently than the PR that is still open)
        pr = list.find((p) => p.merged_at !== null) ?? list.find((p) => p.state === 'open') ?? list[0] ?? null;
      }
      if (!pr) return { pr: null, checks: { state: 'unknown', failing: [] } };

      const obs = toPr(pr);
      if (obs.state === 'open' && obs.mergeConflict) {
        return { pr: obs, checks: { state: 'failing', failing: [{ name: 'merge conflict', url: obs.url }] } };
      }
      if (verifyMerge && obs.state === 'merged') {
        const sha = FULL_SHA.test(obs.mergeCommitSha ?? '') ? obs.mergeCommitSha! : null, at = Date.parse(pr.merged_at ?? '');
        const { readError, ...read } = verifyMerge !== 'find' && sha ? await readNamedChecks(repo, sha, verifyMerge) : {};
        return { pr: obs, checks: { state: 'unknown', failing: [] }, ...(readError !== undefined ? { readError } : {}), postMerge: {
          sha, mergedAt: Number.isFinite(at) ? new Date(at).toISOString() : null, ...read,
          ...(readError !== undefined ? { error: (readError instanceof Error ? readError.message : String(readError)).slice(0, 500) || 'no reason given' } : {}),
        } };
      }
      // Pre-merge semantics check the PR head; postMergeChecks moves a merged PR's target to
      // the merge commit (falling back to the head when the API returns no merge sha).
      const onMergeCommit = obs.state === 'merged' && postMergeChecks && !!obs.mergeCommitSha;
      const sha = onMergeCommit ? obs.mergeCommitSha : obs.headSha;
      const checksTarget = onMergeCommit ? 'merge_commit' : 'head';
      if (!sha) return { pr: obs, checks: { state: 'unknown', failing: [] }, checksTarget };

      const { runs, statuses, complete: runsComplete } = await readCommitChecks(repo, sha);
      let checks = combineChecks(runs, statuses, runsComplete);
      const observed = observedChecks(runs, statuses);
      let complete = runsComplete;
      if (checks.state === 'passing' || checks.state === 'none') {
        let suitesPage: { items: CheckSuite[]; complete: boolean };
        try { suitesPage = await getPaged<CheckSuite>(`${repo}/commits/${sha}/check-suites`, 'check_suites', 'status'); }
        catch (err) {
          if (obs.state !== 'merged') throw err;
          return { pr: obs, checks: { state: 'unknown', failing: [] }, observed, incomplete: true, checksTarget };
        }
        const suiteFails = failingSuites(suitesPage.items, runs, SUITE_FAILING_CONCLUSIONS, ' (workflow)');
        complete = suitesPage.complete;
        if (suiteFails.length > 0) {
          checks = { state: 'failing', failing: suiteFails };
          observed.push(...suiteFails.map((f): ObservedCheck => ({ ...f, state: 'failing', suite: true })));
        } else if (hasPendingActionsSuite(suitesPage.items)) {
          checks = { state: obs.state === 'merged' ? 'unknown' : 'pending', failing: [] };
        } else if (!complete || hasUnresolvedSuite(suitesPage.items)) {
          checks = { state: 'unknown', failing: [] };
        } else if (suitesPage.items.some((s) => s.status === 'completed' && s.conclusion === 'cancelled')) {
          const workflows = obs.state === 'open' ? await readSuiteWorkflows(repo, sha) : null;
          if (!workflows || hasUnresolvedSuite(suitesPage.items, workflows)) checks = { state: 'unknown', failing: [] };
        }
      }
      return { pr: obs, checks, observed, ...(complete ? {} : { incomplete: true }), checksTarget };
    },

    async describeFailures(remote, result, { postMergeChecks }): Promise<string[]> {
      if (remote.provider !== 'github' || !result.pr) return [];
      const pr = result.pr;
      const sha = pr.state === 'merged' && postMergeChecks ? (pr.mergeCommitSha ?? pr.headSha) : pr.headSha;
      if (!sha) return [];
      const repo = `${apiBase}/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}`;
      const messages: string[] = [];
      try {
        // Re-read the check-runs and lift the `output` (title/summary) of the failing ones — that
        // is where a workflow surfaces the actual error. Extra calls only at the bounce moment.
        for (const run of (await getPaged<CheckRun>(`${repo}/commits/${sha}/check-runs`, 'check_runs', 'name')).items) {
          if (run.status !== 'completed' || run.conclusion === null || !FAILING_CONCLUSIONS.has(run.conclusion)) continue;
          const parts = [run.output?.title, run.output?.summary].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
          if (parts.length) messages.push(`${run.name}: ${parts.join(' — ')}`);
        }
      } catch {
        // best-effort: a hiccup here just drops back to check names in the bounce note.
      }
      return capExcerpts(messages);
    },

    async openPullRequest(remote, { branch, base, title, body, draft }): Promise<PrObservation | null> {
      if (remote.provider !== 'github') throw new Error('github provider got a non-github remote');
      const repo = repoUrl(remote);
      let target = base ?? null;
      if (target === null) {
        const info = (await get(repo)) as { default_branch?: string };
        if (!info.default_branch) throw new ProviderHttpError(`github reports no default branch for ${repo}`, 0);
        target = info.default_branch;
      }
      const url = `${repo}/pulls`;
      const res = await fetchJson(url, {
        headers, method: 'POST', body: JSON.stringify({ title, head: branch, base: target, body, ...(draft ? { draft: true } : {}) }),
      });
      if (res.status === 422) {
        // "A pull request already exists for owner:branch" — the search finds it next tick. Any
        // other validation failure (e.g. no commits between base and head, drafts unsupported) is a real error.
        const errBody = res.body as { message?: string; errors?: Array<{ message?: string }> } | null;
        const messages = (errBody?.errors ?? []).map((e) => e.message ?? '');
        if (messages.some((m) => /already exists/i.test(m))) return null;
        throw new ProviderHttpError(`github 422 opening a PR for ${branch}: ${messages.filter(Boolean).join('; ') || errBody?.message || 'validation failed'}`, 422);
      }
      return toPr(guard(res, url, 'Pull requests: write (needed to open the PR)').body as GitHubPr);
    },

    async updatePullRequestBody(remote, prId, body): Promise<void> {
      await patchPr(prApiUrl(remote, prId), { body }, 'update');
    },

    async closeDraft(remote, prId, mark, line): Promise<boolean> {
      const url = prApiUrl(remote, prId);
      const pr = (await get(url)) as GitHubPr;
      if (pr.state !== 'open' || pr.draft !== true || !pr.body?.includes(mark)) return false;
      await patchPr(url, { state: 'closed', body: `${pr.body}\n\n${line}` }, 'close');
      return true;
    },

    async checkReadyDraft(remote, prId, mark, headSha): Promise<DraftReadyCheck> {
      const pr = (await get(prApiUrl(remote, prId))) as GitHubPr;
      const left = pr.state !== 'open' ? `is ${pr.state}` : pr.draft !== true ? 'is already ready' : !pr.body?.includes(mark) ? 'does not carry our mark' : null;
      if (left) return { status: 'left', reason: `PR ${prId} ${left}` };
      if (pr.head?.sha?.toLowerCase() !== headSha.toLowerCase()) return { status: 'mismatch', reason: `PR ${prId} head ${pr.head?.sha?.slice(0, 7) ?? 'unknown'} is not the approved commit ${headSha.slice(0, 7)}` };
      return pr.node_id ? { status: 'ready', nodeId: pr.node_id } : { status: 'left', reason: `PR ${prId} has no node_id` };
    },

    async markDraftReady(_remote, nodeId): Promise<MarkReadyOutcome> {
      const url = `${apiBase.replace(/\/v3\/?$/, '').replace(/\/+$/, '')}/graphql`;
      let res: FetchResponse;
      try { res = await fetchJson(url, { headers, method: 'POST', body: JSON.stringify({ query: MARK_READY_MUTATION, variables: { id: nodeId } }) }); }
      catch { return { ok: false, reason: 'no answer' }; }
      const b = res.body as { data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: boolean } } }; errors?: unknown[] } | null;
      return res.status === 200 && !b?.errors?.length && b?.data?.markPullRequestReadyForReview?.pullRequest?.isDraft === false ? { ok: true } : { ok: false, reason: `HTTP ${res.status}` };
    },

    async readDraftChecks(remote, prId, mark, commitSha): Promise<DraftChecksResult> {
      if (remote.provider !== 'github') throw new Error('github provider got a non-github remote');
      const pr = (await get(prApiUrl(remote, prId))) as GitHubPr;
      if (pr.state !== 'open' || pr.draft !== true || !pr.body?.includes(mark)) return { owned: false };
      if (!pr.head?.sha || pr.head.sha.toLowerCase() !== commitSha.toLowerCase()) {
        return { owned: true, headSha: pr.head?.sha ?? null, headMismatch: true };
      }
      const repo = repoUrl(remote);
      const suitesPage = await getPaged<CheckSuite>(`${repo}/commits/${commitSha}/check-suites`, 'check_suites', 'status');
      const { runs, statuses: allStatuses, complete: commitComplete } = await readCommitChecks(repo, commitSha);
      const statuses = allStatuses.filter((s) => s.context !== LOCAL_CI_STATUS_CONTEXT);
      const checks: SubmissionCheckItem[] = [
        ...runs.map((r): SubmissionCheckItem => ({
          name: r.name,
          outcome: r.status !== 'completed' ? 'running' : r.conclusion === 'success' ? 'success' : r.conclusion === 'skipped' ? 'skipped'
            : r.conclusion !== null && FAILING_CONCLUSIONS.has(r.conclusion) ? 'failed' : 'neutral',
        })),
        ...statuses.map((s): SubmissionCheckItem => ({
          name: s.context,
          outcome: s.state === 'success' ? 'success' : s.state === 'pending' ? 'running' : FAILING_STATUS_STATES.has(s.state) ? 'failed' : 'neutral',
        })),
        ...failingSuites(suitesPage.items, runs).map((f): SubmissionCheckItem => ({ name: f.name, outcome: 'failed' })),
      ];
      const activeSuites = suitesPage.items.filter((s) => !isIdleAppSuite(s, now()));
      const hasUnknown = runs.some((r) => runState(r) === 'unknown') || statuses.some((s) => statusState(s) === 'unknown')
        || hasUnknownSuite(activeSuites);
      const suitesComplete = activeSuites.length > 0 && suitesPage.complete && commitComplete && !hasUnknown
        && activeSuites.every((s) => s.status === 'completed') && checks.every((c) => c.outcome !== 'running');
      return { owned: true, headSha: commitSha, suitesComplete, checks };
    },

    async mergePullRequest(remote, prId, { headSha, method }): Promise<MergeOutcome> {
      if (remote.provider !== 'github') throw new Error('github provider got a non-github remote');
      const num = /^#(\d+)$/.exec(prId)?.[1];
      if (!num) throw new Error(`not a GitHub PR id: ${prId}`);
      const url = `${repoUrl(remote)}/pulls/${num}/merge`;
      // `sha` makes GitHub refuse (409) when the head moved past the approved commit
      const res = await fetchJson(url, { headers, method: 'PUT', body: JSON.stringify({ sha: headSha, merge_method: method }) });
      // 405 not mergeable (branch protection, required reviews, draft), 409 head moved, 422 invalid
      if (res.status === 405 || res.status === 409 || res.status === 422) {
        const message = (res.body as { message?: string } | null)?.message;
        return { merged: false, reason: `github ${res.status}: ${message || 'merge refused'}` };
      }
      guard(res, url, 'Contents: write (needed to merge the PR)');
      return { merged: true };
    },

    async publishCommitStatus(remote, headSha, status: CommitStatusInput): Promise<void> {
      if (remote.provider !== 'github') throw new Error('github provider got a non-github remote');
      const url = `${repoUrl(remote)}/statuses/${encodeURIComponent(headSha)}`;
      const payload: Record<string, unknown> = {
        state: status.state,
        context: status.context,
        description: status.description.slice(0, 140),
      };
      if (status.targetUrl) payload.target_url = status.targetUrl;
      guard(
        await fetchJson(url, { headers, method: 'POST', body: JSON.stringify(payload) }),
        url,
        'Commit statuses: write (needed to publish local CI attestation)',
      );
    },

    maxBodyLength: MAX_BODY,
  };
}

/** GitHub rejects a PR body longer than this. */
const MAX_BODY = 65536;
