import { LOCAL_CI_STATUS_GENRE, LOCAL_CI_STATUS_NAME, isSpentPr, type DeliveryChecksState, type DeliveryFailingCheck } from '@agentfactory/core';
import type { FetchJson, FetchResponse } from '../types.js';
import { ProviderHttpError, capExcerpts, choosePr, goesElsewhere, mayGiveWay, type CommitStatusInput, type DeliveryCheckResult, type DeliveryProviderApi, type ObservedCheck, type PrObservation } from './types.js';
import { azdoGuard, basicPat } from './azdoHttp.js';
import { fitBody } from '../prBody.js';

/**
 * Azure DevOps via REST with a PAT. Reads need Code (Read); the one write — opening the PR once a
 * task is delivering — needs Code (Read & write).
 * PR search is the ado-bridge `Build-AdoPrSearchPath` shape, broadened from status=completed
 * to status=all so open/abandoned PRs classify too. "Checks" are the PR status records
 * (build-validation policies and external status writers post there); a merged/abandoned
 * PR keeps its final statuses, so the same read works pre- and post-merge. Blocking build-validation
 * policy evaluations fold in too, since a rejected or queued required build may post no status. With postMergeChecks,
 * a completed PR is judged on its merge commit instead: the commit's statuses plus the builds of
 * that commit on the target branch (CI pipelines post no PR status after completion).
 */

interface AdoPr {
  pullRequestId: number;
  status: 'active' | 'completed' | 'abandoned' | string;
  isDraft?: boolean;
  mergeStatus?: 'notSet' | 'queued' | 'conflicts' | 'succeeded' | 'rejectedByPolicy' | 'failure' | string;
  mergeFailureMessage?: string | null;
  lastMergeSourceCommit?: { commitId: string } | null;
  lastMergeCommit?: { commitId: string } | null;
  targetRefName?: string;
  repository?: { id?: string; project?: { id?: string } | null } | null;
  forkSource?: { repository?: { id?: string } | null } | null;
  creationDate?: string;
  closedDate?: string; // completed or abandoned at
  description?: string | null;
}
/** One branch-policy evaluation of a PR (`_apis/policy/evaluations`). */
interface AdoPolicyEvaluation {
  status?: string; // queued | running | approved | rejected | notApplicable | broken
  configuration?: {
    isBlocking?: boolean;
    type?: { id?: string; displayName?: string } | null;
    settings?: { displayName?: string } | null;
  } | null;
}
/** One Azure Pipelines build (`_apis/build/builds`). */
interface AdoBuild {
  id: number;
  status?: string; // notStarted | inProgress | cancelling | postponed | completed
  result?: string | null; // succeeded | partiallySucceeded | failed | canceled
  sourceVersion?: string;
  definition?: { id?: number; name?: string } | null;
  parameters?: string | Record<string, unknown> | null;
  templateParameters?: Record<string, unknown> | null;
}
interface AdoPrStatus {
  id?: number;
  iterationId?: number | null;
  creationDate?: string;
  updatedDate?: string;
  state: string; // succeeded | failed | error | pending | notSet | notApplicable
  context?: { name?: string; genre?: string } | null;
  targetUrl?: string | null;
}
/** One node of a build's execution tree; each carries any errors/warnings it raised. */
interface AdoTimeline {
  records?: Array<{ issues?: Array<{ type?: string; message?: string }> | null }>;
}

/**
 * A build id from a PR-status targetUrl. Build-validation statuses point at the build results page
 * (`_build/results?buildId=123`); older/vstfs links use `/Build/Build/123`. Null when neither shape
 * matches (e.g. an external non-build status), so that check is simply skipped.
 */
export function parseBuildId(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = /(?:[?&]buildId=|\/Build\/Build\/)(\d+)/i.exec(url);
  return m ? m[1]! : null;
}

const ADO_BUILD_URL = /^([^?#]*)(?:\/_build\/results\?(?:[^#]*?&)?buildId=|\/Build\/Build\/)(\d+)(?=$|[&#])/i;
const statusBuild = (url: string | null | undefined): { place: string; id: number } | null => {
  const m = url ? ADO_BUILD_URL.exec(url) : null;
  const id = m ? Number(m[2]) : NaN;
  return m && Number.isSafeInteger(id) ? { place: m[1]!.toLowerCase(), id } : null;
};

/** Human PR web URL (the REST payload's `url` is an API self-link, not a browser link). */
function prWebUrl(remote: { organization: string; project: string; repo: string }, id: number): string {
  const e = encodeURIComponent;
  return `https://dev.azure.com/${e(remote.organization)}/${e(remote.project)}/_git/${e(remote.repo)}/pullrequest/${id}`;
}

function toPr(remote: { organization: string; project: string; repo: string }, pr: AdoPr): PrObservation {
  const obs: PrObservation = {
    id: `!${pr.pullRequestId}`,
    url: prWebUrl(remote, pr.pullRequestId),
    state: pr.status === 'completed' ? 'merged' : pr.status === 'abandoned' ? 'closed' : 'open',
    ...(pr.isDraft ? { draft: true } : {}),
    headSha: pr.lastMergeSourceCommit?.commitId ?? null,
    mergeCommitSha: pr.lastMergeCommit?.commitId ?? null,
    ...(pr.status === 'completed' && pr.closedDate ? { mergedAt: pr.closedDate } : {}),
    // Azure DevOps omits the field when the description is empty
    body: pr.description ?? '',
    ...(pr.targetRefName ? { target: pr.targetRefName.replace(/^refs\/heads\//, '') } : {}),
  };
  if (obs.state === 'open' && pr.mergeStatus === 'conflicts') {
    return { ...obs, mergeConflict: { detail: pr.mergeFailureMessage?.trim() || 'Azure DevOps reports mergeStatus=conflicts' } };
  }
  return obs;
}

const statusTimestamp = (s: AdoPrStatus): number | null => {
  const raw = s.updatedDate ?? s.creationDate;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
};

/** True when `candidate` is strictly newer than `current` (or tied, preferring later array order). */
function isNewerAdoStatus(candidate: AdoPrStatus, current: AdoPrStatus): boolean {
  if (typeof candidate.id === 'number' && typeof current.id === 'number' && candidate.id !== current.id) {
    return candidate.id > current.id;
  }
  const candTs = statusTimestamp(candidate);
  const currTs = statusTimestamp(current);
  if (candTs !== null && currTs !== null && candTs !== currTs) {
    return candTs > currTs;
  }
  const candIter = typeof candidate.iterationId === 'number' && candidate.iterationId > 0 ? candidate.iterationId : 0;
  const currIter = typeof current.iterationId === 'number' && current.iterationId > 0 ? current.iterationId : 0;
  if (candIter !== currIter) return candIter > currIter;
  return true;
}

/**
 * Filter ADO PR statuses to the latest iteration (plus iteration-less PR-level statuses) and keep
 * only the newest status per `(context.genre, context.name)`. Azure DevOps' `/statuses` endpoint
 * returns every historical status posted across all iterations, so without this a repaired PR
 * would stay permanently failed on an earlier iteration's status.
 */
export function latestAdoPrStatuses(statuses: AdoPrStatus[]): AdoPrStatus[] {
  let maxIterationId = 0;
  for (const s of statuses) {
    if (typeof s.iterationId === 'number' && s.iterationId > maxIterationId) maxIterationId = s.iterationId;
  }
  const currentIter = maxIterationId > 0
    ? statuses.filter((s) => s.iterationId === maxIterationId || s.iterationId == null || s.iterationId <= 0)
    : statuses;

  const groups = new Map<string, Array<{ idx: number; status: AdoPrStatus; build: { place: string; id: number } | null }>>();
  const unkeyed: Array<{ idx: number; status: AdoPrStatus }> = [];
  currentIter.forEach((status, idx) => {
    const name = status.context?.name;
    if (!name) {
      unkeyed.push({ idx, status });
      return;
    }
    const key = `${status.context?.genre ?? ''}\0${name}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push({ idx, status, build: statusBuild(status.targetUrl) });
  });
  const winners = [...groups.values()].map((g) => {
    const max = new Map<string, number>();
    for (const e of g) if (e.build && e.build.id > (max.get(e.build.place) ?? -1)) max.set(e.build.place, e.build.id);
    return g.filter((e) => !e.build || e.build.id === max.get(e.build.place)).reduce((a, b) => (isNewerAdoStatus(b.status, a.status) ? b : a));
  });
  return [...unkeyed, ...winners]
    .sort((a, b) => a.idx - b.idx)
    .map((entry) => entry.status);
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const PASSING_ADO_STATUSES = new Set(['succeeded', 'notApplicable']), PASSING_BUILD_RESULTS = new Set(['succeeded', 'partiallySucceeded']);
const ADO_PAGE_SIZE = 100, ADO_MAX_PAGES = 5, ADO_BUILD_POLICY_TYPE_ID = '0609b952-1397-4640-95ec-e00a01b2c241';

const isLocalCiAdoStatus = (s: AdoPrStatus): boolean =>
  s.context?.genre === LOCAL_CI_STATUS_GENRE && s.context?.name === LOCAL_CI_STATUS_NAME;

/** Fold ADO PR statuses into one verdict (red beats pending beats green; none = no gate configured).
 *  Self-published local-CI attestation statuses (`agentfactory/local-ci`) are excluded from the
 *  legacy aggregate so the watcher never mistakes its own attestation for a completed host build. */
export function combineAdoStatuses(statuses: AdoPrStatus[], complete = true): { state: DeliveryChecksState; failing: DeliveryFailingCheck[] } {
  const failing: DeliveryFailingCheck[] = [];
  let pending = false, unknown = !complete;
  const external = statuses.filter((s) => !isLocalCiAdoStatus(s));
  for (const s of external) {
    const name = s.context?.name ?? 'status';
    if (s.state === 'failed' || s.state === 'error') failing.push({ name, url: s.targetUrl ?? null });
    else if (s.state === 'pending' || s.state === 'notSet') pending = true;
    else if (!PASSING_ADO_STATUSES.has(s.state)) unknown = true;
  }
  if (failing.length > 0) return { state: 'failing', failing };
  if (pending) return { state: 'pending', failing: [] };
  if (unknown) return { state: 'unknown', failing: [] };
  if (external.length === 0) return { state: 'none', failing: [] };
  return { state: 'passing', failing: [] };
}

/** Every PR status by name, in the states `combineAdoStatuses` folds them to. */
export function observedAdoStatuses(statuses: AdoPrStatus[]): ObservedCheck[] {
  return statuses.map((s) => ({
    name: s.context?.name ?? 'status', url: s.targetUrl ?? null,
    state: s.state === 'failed' || s.state === 'error' ? 'failing' : s.state === 'pending' || s.state === 'notSet' ? 'pending'
      : PASSING_ADO_STATUSES.has(s.state) ? 'passing' : 'unknown',
  }));
}

const POLICY_STATE: Record<string, string> = { approved: 'succeeded', rejected: 'failed', queued: 'pending', running: 'pending' };
const severity = (s: AdoPrStatus): number =>
  s.state === 'failed' || s.state === 'error' ? 3 : s.state === 'pending' || s.state === 'notSet' ? 2 : PASSING_ADO_STATUSES.has(s.state) ? 0 : 1;

/**
 * Add each blocking build-validation policy to the PR statuses as a status named by its display name.
 * A required build that is rejected or still queued may post no PR status, so without this it is
 * invisible. A policy and a status with the same name count once; the more severe one wins (a tie
 * keeps the status, which carries a link).
 */
export function mergeAdoPolicyEvaluations(statuses: AdoPrStatus[], evaluations: AdoPolicyEvaluation[]): AdoPrStatus[] {
  let merged = [...statuses];
  for (const ev of evaluations) {
    const cfg = ev.configuration;
    if (cfg?.isBlocking !== true || ev.status === 'notApplicable') continue;
    const typeId = cfg.type?.id?.trim().toLowerCase(), typeName = cfg.type?.displayName?.trim();
    const isBuild = typeId === ADO_BUILD_POLICY_TYPE_ID || typeName === 'Build';
    if (!isBuild && (typeId || typeName)) continue;
    const name = isBuild ? cfg.settings?.displayName?.trim() : undefined;
    const policy: AdoPrStatus = { state: name ? (POLICY_STATE[ev.status ?? ''] ?? 'unknown') : 'unknown', context: name ? { name } : null, targetUrl: null };
    if (!name) { merged.push(policy); continue; }
    const same = merged.filter((s) => s.context?.name === name);
    if (same.length > 0 && Math.max(...same.map(severity)) >= severity(policy)) continue;
    merged = [...merged.filter((s) => s.context?.name !== name), policy];
  }
  return merged;
}

const canonicalJson = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]`
  : !isObj(v) ? (JSON.stringify(v) ?? 'null')
  : `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
const normBuildParams = (v: unknown): string => {
  if (v == null || (typeof v === 'string' && !v.trim())) return '';
  if (typeof v === 'string') { const t = v.trim(); try { v = JSON.parse(t); } catch { return `s:${t}`; } }
  const c = canonicalJson(v);
  return c === '{}' ? '' : `j:${c}`;
};
function latestAdoCommitBuilds(builds: AdoBuild[], commitId: string): AdoBuild[] {
  const byKey = new Map<string, { idx: number; build: AdoBuild }>(), kept: Array<{ idx: number; build: AdoBuild }> = [];
  builds.forEach((build, idx) => {
    if (build.sourceVersion !== commitId) return;
    const defId = build.definition?.id;
    if (typeof defId !== 'number' || !Number.isFinite(defId)) { kept.push({ idx, build }); return; }
    const key = JSON.stringify([defId, normBuildParams(build.parameters), normBuildParams(build.templateParameters)]);
    const prev = byKey.get(key);
    if (!prev || build.id > prev.build.id) byKey.set(key, { idx, build });
  });
  return [...kept, ...byKey.values()].sort((a, b) => a.idx - b.idx).map((e) => e.build);
}

/**
 * Fold a merge commit's statuses and builds into one verdict (red beats pending beats green).
 * Only builds of `commitId` count; a failed/canceled build fails, an unfinished one is pending.
 */
export function combineAdoMergeCommitChecks(
  statuses: AdoPrStatus[], builds: AdoBuild[], commitId: string, buildUrl: (id: number) => string, complete = true,
): { state: DeliveryChecksState; failing: DeliveryFailingCheck[] } {
  const fromStatuses = combineAdoStatuses(statuses, complete);
  const failing = [...fromStatuses.failing];
  let pending = fromStatuses.state === 'pending', unknown = fromStatuses.state === 'unknown';
  const own = latestAdoCommitBuilds(builds, commitId);
  for (const b of own) {
    if (b.status !== 'completed') pending = true;
    else if (b.result === 'failed' || b.result === 'canceled') failing.push({ name: b.definition?.name ?? `build ${b.id}`, url: buildUrl(b.id) });
    else if (!b.result || !PASSING_BUILD_RESULTS.has(b.result)) unknown = true;
  }
  if (failing.length > 0) return { state: 'failing', failing };
  if (pending) return { state: 'pending', failing: [] };
  if (unknown) return { state: 'unknown', failing: [] };
  if (fromStatuses.state === 'none' && own.length === 0) return { state: 'none', failing: [] };
  return { state: 'passing', failing: [] };
}

/** A merge commit's statuses and own builds by name, in the states `combineAdoMergeCommitChecks` folds them to. */
export function observedAdoMergeCommitChecks(
  statuses: AdoPrStatus[], builds: AdoBuild[], commitId: string, buildUrl: (id: number) => string,
): ObservedCheck[] {
  return [
    ...observedAdoStatuses(statuses),
    ...latestAdoCommitBuilds(builds, commitId).map((b): ObservedCheck => ({
      name: b.definition?.name ?? `build ${b.id}`, url: buildUrl(b.id),
      state: b.status !== 'completed' ? 'pending' : b.result === 'failed' || b.result === 'canceled' ? 'failing'
        : b.result && PASSING_BUILD_RESULTS.has(b.result) ? 'passing' : 'unknown',
    })),
  ];
}

export function makeAzdoProvider(opts: { fetchJson: FetchJson; pat: string | null; apiVersion: string }): DeliveryProviderApi {
  const { fetchJson, pat, apiVersion } = opts;
  // Policy evaluations exist only as a preview resource; a plain version is rejected with 400.
  const previewApiVersion = apiVersion.includes('-preview') ? apiVersion : `${apiVersion}-preview.1`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(pat ? { Authorization: basicPat(pat) } : {}),
  };

  const guard = (res: FetchResponse, url: string, write = false): FetchResponse =>
    write ? azdoGuard(res, url, 'Code (Read & write), needed to open the PR,', [200, 201]) : azdoGuard(res, url, 'Code (Read)');
  const getRes = (url: string) => fetchJson(url, { headers }).then((r) => guard(r, url));
  const get = async (url: string): Promise<unknown> => (await getRes(url)).body;
  const extract = <T>(res: FetchResponse) => {
    const token = res.headers['x-ms-continuationtoken']?.trim() || '';
    const raw = isObj(res.body) && Array.isArray(res.body.value) ? (res.body.value as unknown[]) : null;
    const items = raw ? (raw.filter(isObj) as T[]) : [];
    return { items, rawLen: raw?.length ?? 0, ok: raw !== null && items.length === raw.length, token };
  };
  const getPaged = async <T>(nextUrl: (p: number, tok: string) => string, idKey: string, byTok = false): Promise<{ items: T[]; complete: boolean }> => {
    const items: T[] = [], seen = new Set<string | number>();
    let tok = '', dup = false;
    for (let p = 0; p < ADO_MAX_PAGES; p++) {
      const part = extract<T>(await getRes(nextUrl(p, tok)));
      for (const entry of part.items) {
        const id = (entry as Record<string, unknown>)[idKey];
        if (typeof id === 'number' || (typeof id === 'string' && id.length > 0)) {
          if (seen.has(id)) dup = true; else seen.add(id);
        }
        items.push(entry);
      }
      if (!part.ok) return { items, complete: false };
      // Token-paged endpoints (builds) end when x-ms-continuationtoken is absent, even on a full page; offset lists end on a short page.
      if (byTok ? !part.token : part.rawLen < ADO_PAGE_SIZE) return { items, complete: !dup && !part.token };
      tok = part.token;
    }
    return { items, complete: false };
  };
  const repoBase = (remote: { organization: string; project: string; repo: string }): string => {
    const e = encodeURIComponent;
    return `https://dev.azure.com/${e(remote.organization)}/${e(remote.project)}/_apis/git/repositories/${e(remote.repo)}`;
  };

  return {
    key: 'azdo',
    async check(remote, branch, prUrl, { postMergeChecks, spentPrs, meant }): Promise<DeliveryCheckResult> {
      if (remote.provider !== 'azdo') throw new Error('azdo provider got a non-azdo remote');
      const e = encodeURIComponent;
      const base = `https://dev.azure.com/${e(remote.organization)}/${e(remote.project)}/_apis/git/repositories/${e(remote.repo)}`;

      let pr: AdoPr | null = null;
      // No PR answer names the default branch: read it once, when no base branch is set or a target
      // differs from it (core judges by the setting as it is then, which may be gone).
      let defaultBranch: string | undefined;
      const observe = (p: AdoPr): PrObservation => ({ ...toPr(remote, p), ...(defaultBranch ? { defaultBranch } : {}) });
      const readDefault = async (prs: AdoPr[]): Promise<void> => {
        if (meant && defaultBranch === undefined && prs.some((p) => p.targetRefName && (!meant.base || goesElsewhere(observe(p), meant))))
          defaultBranch = ((await get(`${base}?api-version=${apiVersion}`)) as { defaultBranch?: string }).defaultBranch?.replace(/^refs\/heads\//, '') ?? '';
      };
      const num = prUrl && !isSpentPr(spentPrs, { url: prUrl }) ? /\/pullrequest\/(\d+)(?:$|[/?#])/i.exec(prUrl)?.[1] : undefined;
      if (num) {
        const direct = (await get(`${base}/pullrequests/${num}?api-version=${apiVersion}`)) as AdoPr;
        if (!isSpentPr(spentPrs, { id: `!${direct.pullRequestId}`, url: prWebUrl(remote, direct.pullRequestId) })) pr = direct;
      }
      const kept = pr;
      if (pr) await readDefault([pr]);
      if (!pr || mayGiveWay(observe(pr), meant)) {
        const list = (await get(
          `${base}/pullrequests?searchCriteria.sourceRefName=${e(`refs/heads/${branch}`)}&searchCriteria.status=all&$top=10&api-version=${apiVersion}`,
        )) as { value?: AdoPr[] };
        const isForeignFork = (p: AdoPr): boolean =>
          p.forkSource != null && (!p.repository?.id || p.forkSource.repository?.id !== p.repository.id);
        const prs = (list.value ?? []).filter((p) => !isForeignFork(p) && !isSpentPr(spentPrs, { id: `!${p.pullRequestId}`, url: prWebUrl(remote, p.pullRequestId) }));
        await readDefault(prs);
        // into the meant branch first; then a completed (merged) PR wins, then the active one, then the newest id (abandoned retries)
        pr = choosePr(pr, prs, observe, meant)
          ?? prs.sort((a, b) => b.pullRequestId - a.pullRequestId)[0] ?? null;
        // A list response cuts descriptions to 400 characters; the body sync of an open PR needs
        // the whole description, so read the PR itself.
        if (pr?.status === 'active' && pr !== kept) pr = (await get(`${base}/pullrequests/${pr.pullRequestId}?api-version=${apiVersion}`)) as AdoPr;
      }
      if (!pr) return { pr: null, checks: { state: 'unknown', failing: [] } };

      const obs = observe(pr);
      const passedOver = kept && kept.pullRequestId !== pr.pullRequestId ? { passedOver: observe(kept) } : {};
      if (goesElsewhere(obs, meant)) return { pr: obs, checks: { state: 'unknown', failing: [] }, ...passedOver };
      if (obs.state === 'open' && obs.mergeConflict) {
        return { pr: obs, ...passedOver, checks: { state: 'failing', failing: [{ name: 'merge conflict', url: obs.url }] } };
      }
      const mergeCommit = obs.state === 'merged' && postMergeChecks ? obs.mergeCommitSha : null;
      if (mergeCommit) {
        // Post-merge evidence: the merge commit's own statuses + the builds of that commit.
        const projectBase = `https://dev.azure.com/${e(remote.organization)}/${e(remote.project)}`;
        const repoId = pr.repository?.id ?? ((await get(`${base}?api-version=${apiVersion}`)) as { id?: string }).id ?? remote.repo;
        const commitStatuses = await getPaged<AdoPrStatus>((p) =>
          `${base}/commits/${e(mergeCommit)}/statuses?latestOnly=true&top=${ADO_PAGE_SIZE}&skip=${p * ADO_PAGE_SIZE}&api-version=${apiVersion}`, 'id');
        const buildsBase = `${projectBase}/_apis/build/builds?repositoryId=${e(repoId)}&repositoryType=TfsGit` +
          `${pr.targetRefName ? `&branchName=${e(pr.targetRefName)}` : ''}${pr.creationDate ? `&minTime=${e(pr.creationDate)}` : ''}&queryOrder=queueTimeDescending&$top=${ADO_PAGE_SIZE}&api-version=${apiVersion}`;
        const builds = await getPaged<AdoBuild>((_, t) => (t ? `${buildsBase}&continuationToken=${e(t)}` : buildsBase), 'id', true);
        const complete = commitStatuses.complete && builds.complete && builds.items.every((b) => typeof b.sourceVersion === 'string' && b.sourceVersion.trim().length > 0);
        const buildUrl = (id: number): string => `${projectBase}/_build/results?buildId=${id}`;
        const checks = combineAdoMergeCommitChecks(commitStatuses.items, builds.items, mergeCommit, buildUrl, complete);
        const observed = observedAdoMergeCommitChecks(commitStatuses.items, builds.items, mergeCommit, buildUrl);
        return { pr: obs, ...passedOver, checks, observed, ...(complete ? {} : { incomplete: true }), checksTarget: 'merge_commit' };
      }
      const statuses = extract<AdoPrStatus>(await getRes(`${base}/pullRequests/${pr.pullRequestId}/statuses?api-version=${apiVersion}`));
      const projectBase = `https://dev.azure.com/${e(remote.organization)}/${e(remote.project)}`;
      const projectId = pr.repository?.project?.id
        ?? ((await get(`https://dev.azure.com/${e(remote.organization)}/_apis/projects/${e(remote.project)}?api-version=${apiVersion}`)) as { id?: string }).id
        ?? remote.project;
      const artifactId = `vstfs:///CodeReview/CodeReviewId/${projectId}/${pr.pullRequestId}`;
      const evaluations = await getPaged<AdoPolicyEvaluation>((p) =>
        `${projectBase}/_apis/policy/evaluations?artifactId=${e(artifactId)}&$top=${ADO_PAGE_SIZE}&$skip=${p * ADO_PAGE_SIZE}&api-version=${previewApiVersion}`, 'evaluationId');
      const merged = mergeAdoPolicyEvaluations(latestAdoPrStatuses(statuses.items), evaluations.items);
      const complete = statuses.ok && !statuses.token && evaluations.complete && !merged.some((s) => s.state === 'unknown' && !s.context?.name);
      // Merge completion is independent of checks; preserve the provider's actual status evidence.
      // PR statuses describe the PR, never the merge commit, so they are not post-merge evidence.
      return { pr: obs, ...passedOver, checks: combineAdoStatuses(merged, complete), observed: observedAdoStatuses(merged), ...(complete ? {} : { incomplete: true }), checksTarget: 'head' };
    },

    async describeFailures(remote, result): Promise<string[]> {
      if (remote.provider !== 'azdo') return [];
      const e = encodeURIComponent;
      const projectBase = `https://dev.azure.com/${e(remote.organization)}/${e(remote.project)}`;
      // Each failing build-validation status targets a build; pull that build's timeline and
      // collect the error issues (the `##[error]` lines). Dedupe across builds/records.
      const buildIds = new Set<string>();
      for (const f of result.checks.failing) {
        const id = parseBuildId(f.url);
        if (id) buildIds.add(id);
      }
      const messages: string[] = [];
      for (const id of buildIds) {
        try {
          const tl = (await get(`${projectBase}/_apis/build/builds/${id}/timeline?api-version=${apiVersion}`)) as AdoTimeline;
          for (const rec of tl.records ?? []) {
            for (const issue of rec.issues ?? []) {
              if ((issue.type ?? '').toLowerCase() === 'error' && issue.message) messages.push(issue.message);
            }
          }
        } catch {
          // best-effort: a missing build, or a PAT without Build (Read) → this build yields no
          // excerpts; the bounce still carries the check names. Never throws to the watcher.
        }
      }
      return capExcerpts(messages);
    },

    async openPullRequest(remote, { branch, base: baseBranch, title, body, workItemIds, draft }): Promise<PrObservation | null> {
      if (remote.provider !== 'azdo') throw new Error('azdo provider got a non-azdo remote');
      const base = repoBase(remote);
      let targetRefName = baseBranch ? `refs/heads/${baseBranch}` : null;
      if (targetRefName === null) {
        const info = (await get(`${base}?api-version=${apiVersion}`)) as { defaultBranch?: string };
        if (!info.defaultBranch) throw new ProviderHttpError(`azdo reports no default branch for ${base}`, 0);
        targetRefName = info.defaultBranch;
      }
      const url = `${base}/pullrequests?api-version=${apiVersion}`;
      const payload: Record<string, unknown> = {
        sourceRefName: `refs/heads/${branch}`,
        targetRefName,
        title,
        description: fitBody(body, MAX_DESCRIPTION),
      };
      if (draft) payload.isDraft = true;
      if (workItemIds && workItemIds.length > 0) {
        payload.workItemRefs = workItemIds.map((id) => ({ id: String(id) }));
      }
      const res = await fetchJson(url, {
        headers, method: 'POST',
        body: JSON.stringify(payload),
      });
      // TF401179: an active PR for this source/target pair already exists — the search finds it next tick.
      if (res.status === 409) return null;
      return toPr(remote, guard(res, url, true).body as AdoPr);
    },

    async updatePullRequestBody(remote, prId, body): Promise<void> {
      if (remote.provider !== 'azdo') throw new Error('azdo provider got a non-azdo remote');
      const num = /^!(\d+)$/.exec(prId)?.[1];
      if (!num) throw new Error(`not an Azure DevOps PR id: ${prId}`);
      const url = `${repoBase(remote)}/pullrequests/${num}?api-version=${apiVersion}`;
      // Never truncate here: the text outside the markers belongs to humans.
      if (body.length > MAX_DESCRIPTION) throw new Error(`PR description of ${body.length} characters exceeds Azure DevOps' ${MAX_DESCRIPTION}`);
      const res = await fetchJson(url, { headers, method: 'PATCH', body: JSON.stringify({ description: body }) });
      guard(res, url, true);
    },

    async publishCommitStatus(remote, headSha, status: CommitStatusInput): Promise<void> {
      if (remote.provider !== 'azdo') throw new Error('azdo provider got a non-azdo remote');
      const slash = status.context.indexOf('/');
      const genre = slash > 0 ? status.context.slice(0, slash) : LOCAL_CI_STATUS_GENRE;
      const name = slash > 0 ? status.context.slice(slash + 1) : status.context;
      const url = `${repoBase(remote)}/commits/${encodeURIComponent(headSha)}/statuses?api-version=${apiVersion}`;
      const payload: Record<string, unknown> = {
        state: 'succeeded',
        description: status.description.slice(0, 140),
        context: { genre, name },
      };
      if (status.targetUrl) payload.targetUrl = status.targetUrl;
      const res = await fetchJson(url, { headers, method: 'POST', body: JSON.stringify(payload) });
      azdoGuard(res, url, 'Code (Status) / Code (Read & write), needed to publish local CI attestation,', [200, 201]);
    },

    maxBodyLength: MAX_DESCRIPTION,
  };
}

/** Azure DevOps rejects a PR description longer than this. */
const MAX_DESCRIPTION = 4000;
