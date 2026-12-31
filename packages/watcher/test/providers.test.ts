import { describe, it, expect } from 'vitest';
import { makeGitHubProvider, combineChecks } from '../src/providers/github.js';
import { makeAzdoProvider, combineAdoStatuses, parseBuildId } from '../src/providers/azdo.js';
import { ProviderHttpError, type DeliveryCheckResult } from '../src/providers/types.js';
import { parseRemoteUrl } from '@agentfactory/core';
import { fakeFetch, ghPr, GH_ORIGIN, ADO_ORIGIN } from './helpers.js';

const ghRemote = parseRemoteUrl(GH_ORIGIN)!;
const adoRemote = parseRemoteUrl(ADO_ORIGIN)!;

describe('combineChecks (github)', () => {
  const run = (status: string, conclusion: string | null, name = 'build') =>
    ({ name, status, conclusion, html_url: 'https://x/run', details_url: null });

  it('red beats pending beats green', () => {
    expect(combineChecks([run('completed', 'failure'), run('in_progress', null)], []).state).toBe('failing');
    expect(combineChecks([run('completed', 'success'), run('queued', null)], []).state).toBe('pending');
    expect(combineChecks([run('completed', 'success')], []).state).toBe('passing');
  });
  it('no checks at all is "none" (check-less repos flow through)', () => {
    expect(combineChecks([], []).state).toBe('none');
  });
  it('neutral and skipped conclusions stay passing; stale is unknown (not passing)', () => {
    expect(combineChecks([run('completed', 'neutral'), run('completed', 'skipped')], []).state).toBe('passing');
    expect(combineChecks([run('completed', 'stale')], []).state).toBe('unknown');
  });
  it('timed_out, cancelled and action_required fail, with names + urls collected', () => {
    const r = combineChecks([run('completed', 'timed_out', 'e2e'), run('completed', 'cancelled', 'lint'), run('completed', 'action_required', 'deploy')], []);
    expect(r.state).toBe('failing');
    expect(r.failing.map((f) => f.name)).toEqual(['e2e', 'lint', 'deploy']);
    expect(r.failing[0]!.url).toBe('https://x/run');
  });
  it('legacy commit statuses fold in (failure/error fail, pending pends)', () => {
    expect(combineChecks([], [{ state: 'failure', context: 'ci/old', target_url: null }]).state).toBe('failing');
    expect(combineChecks([], [{ state: 'pending', context: 'ci/old', target_url: null }]).state).toBe('pending');
    expect(combineChecks([], [{ state: 'success', context: 'ci/old', target_url: null }]).state).toBe('passing');
  });
});

describe('github provider', () => {
  it('resolves the PR from a pr link and classifies merged + green head checks', async () => {
    const fetchJson = fakeFetch([
      ['/pulls/42', { body: ghPr({ merged: true, state: 'closed' }) }],
      ['/commits/headsha/check-runs', { body: { check_runs: [{ name: 'build', status: 'completed', conclusion: 'success', html_url: null, details_url: null }] } }],
      ['/commits/headsha/status', { body: { statuses: [] } }],
      ['/commits/headsha/check-suites', { body: { check_suites: [] } }],
    ]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const r = await p.check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(r.pr).toMatchObject({ id: '#42', state: 'merged' });
    expect(r.checks.state).toBe('passing');
  });

  it('falls back to head-branch search and prefers a merged PR over a newer closed one', async () => {
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ number: 50, state: 'closed', merged_at: null }), ghPr({ number: 42, state: 'closed', merged_at: '2026-01-01T00:00:00Z' })] }],
      ['/commits/headsha/check-runs', { body: { check_runs: [] } }],
      ['/commits/headsha/status', { body: { statuses: [] } }],
      ['/commits/headsha/check-suites', { body: { check_suites: [] } }],
    ]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const r = await p.check(ghRemote, 'feature/x', null, { postMergeChecks: false });
    expect(r.pr).toMatchObject({ id: '#42', state: 'merged' });
    expect(r.checks.state).toBe('none');
  });

  it('no PR found → pr null, checks unknown', async () => {
    const fetchJson = fakeFetch([['/pulls?head=', { body: [] }]]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const r = await p.check(ghRemote, 'feature/x', null, { postMergeChecks: false });
    expect(r.pr).toBeNull();
    expect(r.checks.state).toBe('unknown');
  });

  it('classifies an open PR with merge conflicts without waiting for CI', async () => {
    const fetchJson = fakeFetch([
      ['/pulls/42', { body: ghPr({ mergeable: false, mergeable_state: 'dirty' }) }],
    ]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const r = await p.check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(r.pr).toMatchObject({ id: '#42', state: 'open', mergeConflict: { detail: 'GitHub reports mergeable_state=dirty' } });
    expect(r.checks).toMatchObject({ state: 'failing', failing: [{ name: 'merge conflict', url: 'https://github.com/acme/widgets/pull/42' }] });
    expect(fetchJson.calls).toHaveLength(1);
  });

  it('describeFailures lifts check-run output for the failing runs only', async () => {
    const fetchJson = fakeFetch([['/commits/headsha/check-runs', { body: { check_runs: [
      { name: 'build', status: 'completed', conclusion: 'failure', html_url: null, details_url: null, output: { title: 'Build failed', summary: 'NU1903 Microsoft.OpenApi 2.0.0' } },
      { name: 'lint', status: 'completed', conclusion: 'success', html_url: null, details_url: null, output: { summary: 'all good' } },
    ] } }]]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const result: DeliveryCheckResult = {
      pr: { id: '#42', url: 'x', state: 'open', headSha: 'headsha', mergeCommitSha: 'mergesha' },
      checks: { state: 'failing', failing: [{ name: 'build', url: null }] },
    };
    const errors = await p.describeFailures!(ghRemote, result, { postMergeChecks: false });
    expect(errors.some((e) => e.includes('NU1903'))).toBe(true);
    expect(errors.some((e) => e.startsWith('build:'))).toBe(true);
    expect(errors.some((e) => e.includes('all good'))).toBe(false); // passing run excluded
  });

  it('postMergeChecks moves a merged PR\'s check target to the merge commit', async () => {
    const fetchJson = fakeFetch([
      ['/pulls/42', { body: ghPr({ merged: true, state: 'closed' }) }],
      ['/commits/mergesha/check-runs', { body: { check_runs: [{ name: 'post', status: 'in_progress', conclusion: null, html_url: null, details_url: null }] } }],
      ['/commits/mergesha/status', { body: { statuses: [] } }],
    ]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const r = await p.check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: true });
    expect(r.checks.state).toBe('pending');
    expect(r.checksTarget).toBe('merge_commit');
  });

  it('a merged PR without postMergeChecks reports PR-head check evidence', async () => {
    const fetchJson = fakeFetch([
      ['/pulls/42', { body: ghPr({ merged: true, state: 'closed' }) }],
      ['/commits/headsha/check-runs', { body: { check_runs: [] } }],
      ['/commits/headsha/status', { body: { statuses: [] } }],
      ['/commits/headsha/check-suites', { body: { check_suites: [] } }],
    ]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const r = await p.check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(r.checksTarget).toBe('head');
  });

  it('postMergeChecks without a merge sha falls back to the head and says so', async () => {
    const fetchJson = fakeFetch([
      ['/pulls/42', { body: ghPr({ merged: true, state: 'closed', merge_commit_sha: null }) }],
      ['/commits/headsha/check-runs', { body: { check_runs: [] } }],
      ['/commits/headsha/status', { body: { statuses: [] } }],
      ['/commits/headsha/check-suites', { body: { check_suites: [] } }],
    ]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const r = await p.check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: true });
    expect(r.checksTarget).toBe('head');
  });

  it('rate limit (403 + remaining 0) throws with a pause anchored to x-ratelimit-reset', async () => {
    const reset = 1_900_000_000; // epoch seconds
    const fetchJson = fakeFetch([['/pulls/42', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }]]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    await expect(p.check(ghRemote, 'b', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false })).rejects.toSatisfy(
      (e: unknown) => e instanceof ProviderHttpError && e.pauseUntilMs === reset * 1000,
    );
  });

  it('a plain 500 throws without a global pause', async () => {
    const fetchJson = fakeFetch([['/pulls/42', { status: 500 }]]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    await expect(p.check(ghRemote, 'b', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false })).rejects.toSatisfy(
      (e: unknown) => e instanceof ProviderHttpError && e.pauseUntilMs === null,
    );
  });

  it('reports draft: true when GitHub returns a draft PR', async () => {
    const fetchJson = fakeFetch([
      ['/pulls/42', { body: ghPr({ draft: true }) }],
      ['/commits/headsha/check-runs', { body: { check_runs: [] } }],
      ['/commits/headsha/status', { body: { statuses: [] } }],
      ['/commits/headsha/check-suites', { body: { check_suites: [] } }],
    ]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const r = await p.check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(r.pr).toMatchObject({ id: '#42', state: 'open', draft: true });
  });

  it('requests check runs with no filter (GitHub default latest) and keeps failing if the response holds old red and new green runs of one name', async () => {
    const fetchJson = fakeFetch([
      ['/pulls/42', { body: ghPr() }],
      ['/commits/headsha/check-runs', { body: { check_runs: [
        { id: 1, name: 'build', status: 'completed', conclusion: 'failure', html_url: 'https://x/1', details_url: null },
        { id: 2, name: 'build', status: 'completed', conclusion: 'success', html_url: 'https://x/2', details_url: null },
      ] } }],
      ['/commits/headsha/status', { body: { statuses: [] } }],
    ]);
    const p = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const r = await p.check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    const runsUrl = fetchJson.calls.find((u) => u.includes('/check-runs'))!;
    expect(new URL(runsUrl).searchParams.has('filter')).toBe(false);
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'build', url: 'https://x/1' }] });
  });
});

describe('combineAdoStatuses', () => {
  it('failed/error fail; pending/notSet pend; empty is none; else passing', () => {
    expect(combineAdoStatuses([{ state: 'failed', context: { name: 'CI' }, targetUrl: 'https://x' }]).state).toBe('failing');
    expect(combineAdoStatuses([{ state: 'succeeded' }, { state: 'pending' }]).state).toBe('pending');
    expect(combineAdoStatuses([]).state).toBe('none');
    expect(combineAdoStatuses([{ state: 'succeeded' }, { state: 'notApplicable' }]).state).toBe('passing');
  });
});

describe('azdo provider', () => {
  const adoPr = (over: Partial<Record<string, unknown>> = {}) => ({
    pullRequestId: 7,
    status: 'active',
    lastMergeSourceCommit: { commitId: 'srcsha' },
    lastMergeCommit: { commitId: 'mrgsha' },
    repository: { id: 'repo-guid', project: { id: 'proj-guid' } },
    ...over,
  });

  it('searches by source ref, prefers completed, and maps completed → merged', async () => {
    const fetchJson = fakeFetch([
      ['/pullrequests?searchCriteria.sourceRefName=', { body: { value: [adoPr({ pullRequestId: 9, status: 'abandoned' }), adoPr({ status: 'completed' })] } }],
      ['/pullRequests/7/statuses', { body: { value: [{ state: 'succeeded', context: { name: 'Build' } }] } }],
      ['/_apis/policy/evaluations?', { body: { value: [] } }],
    ]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const r = await p.check(adoRemote, 'feature/x', null, { postMergeChecks: false });
    expect(r.pr).toMatchObject({ id: '!7', state: 'merged' });
    expect(r.pr!.url).toBe('https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7');
    expect(r.checks.state).toBe('passing');
  });

  it('a merged PR retains its pending/notSet status without inventing a passing check', async () => {
    const fetchJson = fakeFetch([
      ['/pullrequests/7?api-version', { body: adoPr({ status: 'completed' }) }],
      ['/pullRequests/7/statuses', { body: { value: [{ state: 'succeeded', context: { name: 'Build' } }, { state: 'notSet', context: { name: 'optional' } }] } }],
      ['/_apis/policy/evaluations?', { body: { value: [] } }],
    ]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const r = await p.check(adoRemote, 'feature/x', 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7', { postMergeChecks: false });
    expect(r.pr).toMatchObject({ state: 'merged' });
    expect(r.checks.state).toBe('pending'); // merge completion is independent of the recorded checks
  });

  it('a merged PR retains its failed status as evidence', async () => {
    const fetchJson = fakeFetch([
      ['/pullrequests/7?api-version', { body: adoPr({ status: 'completed' }) }],
      ['/pullRequests/7/statuses', { body: { value: [{ state: 'failed', context: { name: 'Build' }, targetUrl: 'https://x' }] } }],
      ['/_apis/policy/evaluations?', { body: { value: [] } }],
    ]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const r = await p.check(adoRemote, 'feature/x', 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7', { postMergeChecks: false });
    expect(r.checks.state).toBe('failing');
    expect(r.checksTarget).toBe('head'); // PR statuses describe the PR, never the merge commit
  });

  describe('postMergeChecks on a completed PR reads the merge commit', () => {
    const PR7 = 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7';
    const completed = adoPr({ status: 'completed', targetRefName: 'refs/heads/main', repository: { id: 'repo-guid', project: { id: 'proj-guid' } } });
    const build = (over: Record<string, unknown>) => ({ id: 31, status: 'completed', result: 'succeeded', sourceVersion: 'mrgsha', definition: { name: 'CI' }, ...over });

    it('a failed build of the merge commit is failing merge_commit evidence (PR statuses ignored)', async () => {
      const fetchJson = fakeFetch([
        ['/pullrequests/7?api-version', { body: completed }],
        ['/commits/mrgsha/statuses', { body: { value: [{ state: 'succeeded', context: { name: 'scan' } }] } }],
        ['/_apis/build/builds?', { body: { value: [build({ result: 'failed' }), build({ id: 30, sourceVersion: 'othersha', result: 'succeeded' })] } }],
      ]);
      const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
      const r = await p.check(adoRemote, 'feature/x', PR7, { postMergeChecks: true });
      expect(r.checksTarget).toBe('merge_commit');
      expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'CI', url: 'https://dev.azure.com/acme/Widgets/_build/results?buildId=31' }] });
      expect(parseBuildId(r.checks.failing[0]!.url)).toBe('31');
      expect(fetchJson.calls.some((u) => u.includes('/pullRequests/7/statuses'))).toBe(false);
      const buildsUrl = fetchJson.calls.find((u) => u.includes('/_apis/build/builds?'))!;
      expect(buildsUrl).toContain('repositoryId=repo-guid');
      expect(buildsUrl).toContain(`branchName=${encodeURIComponent('refs/heads/main')}`);
    });

    it('a running merge-commit build is pending; no builds or statuses is none', async () => {
      let builds: unknown[] = [build({ status: 'inProgress', result: null })];
      const fetchJson = fakeFetch([
        ['/pullrequests/7?api-version', { body: completed }],
        ['/commits/mrgsha/statuses', { body: { value: [] } }],
        ['/_apis/build/builds?', { get body() { return { value: builds }; } }],
      ]);
      const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
      expect((await p.check(adoRemote, 'feature/x', PR7, { postMergeChecks: true })).checks.state).toBe('pending');
      builds = [build({ sourceVersion: 'othersha', result: 'failed' })];
      const r = await p.check(adoRemote, 'feature/x', PR7, { postMergeChecks: true });
      expect(r).toMatchObject({ checks: { state: 'none' }, checksTarget: 'merge_commit' });
    });

    it('a failed commit status on the merge commit is failing too', async () => {
      const fetchJson = fakeFetch([
        ['/pullrequests/7?api-version', { body: completed }],
        ['/commits/mrgsha/statuses', { body: { value: [{ state: 'failed', context: { name: 'deploy' }, targetUrl: 'https://x' }] } }],
        ['/_apis/build/builds?', { body: { value: [build({})] } }],
      ]);
      const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
      const r = await p.check(adoRemote, 'feature/x', PR7, { postMergeChecks: true });
      expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'deploy', url: 'https://x' }] });
    });

    it('without a merge commit id it falls back to the PR statuses as head evidence', async () => {
      const fetchJson = fakeFetch([
        ['/pullrequests/7?api-version', { body: { ...completed, lastMergeCommit: null } }],
        ['/pullRequests/7/statuses', { body: { value: [{ state: 'failed', context: { name: 'Build' } }] } }],
        ['/_apis/policy/evaluations?', { body: { value: [] } }],
      ]);
      const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
      const r = await p.check(adoRemote, 'feature/x', PR7, { postMergeChecks: true });
      expect(r).toMatchObject({ checks: { state: 'failing' }, checksTarget: 'head' });
    });
  });

  it('an OPEN PR with a pending status still waits', async () => {
    const fetchJson = fakeFetch([
      ['/pullrequests/7?api-version', { body: adoPr({ status: 'active' }) }],
      ['/pullRequests/7/statuses', { body: { value: [{ state: 'pending', context: { name: 'Build' } }] } }],
      ['/_apis/policy/evaluations?', { body: { value: [] } }],
    ]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const r = await p.check(adoRemote, 'feature/x', 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7', { postMergeChecks: true });
    expect(r.pr).toMatchObject({ state: 'open' });
    expect(r.checks.state).toBe('pending'); // unmerged → genuinely gating, keep waiting
  });

  it('classifies an active PR with merge conflicts without waiting for statuses', async () => {
    const fetchJson = fakeFetch([
      ['/pullrequests/7?api-version', { body: adoPr({ status: 'active', mergeStatus: 'conflicts', mergeFailureMessage: 'Conflicts in src/app.ts' }) }],
    ]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const r = await p.check(adoRemote, 'feature/x', 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7', { postMergeChecks: false });
    expect(r.pr).toMatchObject({ id: '!7', state: 'open', mergeConflict: { detail: 'Conflicts in src/app.ts' } });
    expect(r.checks).toMatchObject({ state: 'failing', failing: [{ name: 'merge conflict', url: 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7' }] });
    expect(fetchJson.calls).toHaveLength(1);
  });

  it('resolves a pr link directly and maps abandoned → closed', async () => {
    const fetchJson = fakeFetch([
      ['/pullrequests/7?api-version', { body: adoPr({ status: 'abandoned' }) }],
      ['/pullRequests/7/statuses', { body: { value: [] } }],
      ['/_apis/policy/evaluations?', { body: { value: [] } }],
    ]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const r = await p.check(adoRemote, 'feature/x', 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7', { postMergeChecks: false });
    expect(r.pr).toMatchObject({ state: 'closed' });
    expect(r.checks.state).toBe('none');
  });

  it('429 throws with a retry-after pause', async () => {
    const fetchJson = fakeFetch([['/pullrequests?', { status: 429, headers: { 'retry-after': '30' } }]]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    await expect(p.check(adoRemote, 'b', null, { postMergeChecks: false })).rejects.toSatisfy(
      (e: unknown) => e instanceof ProviderHttpError && e.pauseUntilMs !== null,
    );
  });

  it('parseBuildId reads the id from a results url and a vstfs link, null otherwise', () => {
    expect(parseBuildId('https://dev.azure.com/o/p/_build/results?buildId=123&view=results')).toBe('123');
    expect(parseBuildId('vstfs:///Build/Build/456')).toBe('456');
    expect(parseBuildId('https://external/status')).toBeNull();
    expect(parseBuildId(null)).toBeNull();
  });

  it('describeFailures pulls error issues from the failing build timeline (warnings excluded)', async () => {
    const fetchJson = fakeFetch([
      ['/_apis/build/builds/555/timeline', { body: { records: [
        { issues: [{ type: 'error', message: "NU1903: Package 'Microsoft.OpenApi' 2.0.0 vulnerability" }, { type: 'warning', message: 'noise' }] },
        { issues: [{ type: 'error', message: 'CS1061: MaterialProjectPurchase has no WarehouseID' }] },
      ] } }],
    ]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const result: DeliveryCheckResult = {
      pr: { id: '!7', url: 'x', state: 'open', headSha: null, mergeCommitSha: null },
      checks: { state: 'failing', failing: [{ name: 'CE-Adapter - Build', url: 'https://dev.azure.com/acme/Widgets/_build/results?buildId=555' }] },
    };
    const errors = await p.describeFailures!(adoRemote, result, { postMergeChecks: false });
    expect(errors).toContain("NU1903: Package 'Microsoft.OpenApi' 2.0.0 vulnerability");
    expect(errors).toContain('CS1061: MaterialProjectPurchase has no WarehouseID');
    expect(errors.some((e) => e.includes('noise'))).toBe(false);
  });

  it('describeFailures degrades to [] when the build timeline is forbidden (PAT lacks Build read)', async () => {
    const fetchJson = fakeFetch([['/_apis/build/builds/555/timeline', { status: 203, body: '<html/>' }]]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const result: DeliveryCheckResult = {
      pr: { id: '!7', url: 'x', state: 'open', headSha: null, mergeCommitSha: null },
      checks: { state: 'failing', failing: [{ name: 'Build', url: 'https://x/_build/results?buildId=555' }] },
    };
    expect(await p.describeFailures!(adoRemote, result, { postMergeChecks: false })).toEqual([]);
  });

  it('ignores failed statuses from older PR iterations once a newer iteration passes', async () => {
    const fetchJson = fakeFetch([
      ['/pullrequests/7?api-version', { body: adoPr({ status: 'active' }) }],
      ['/pullRequests/7/statuses', { body: { value: [
        { id: 1, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: 'https://old' },
        { id: 2, iterationId: 1, state: 'failed', context: { genre: 'lint', name: 'OldCheckOnlyOnIter1' } },
        { id: 3, iterationId: 2, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: 'https://rerun-fail' },
        { id: 4, iterationId: 2, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: 'https://pass' },
        { id: 5, state: 'failed', context: { genre: 'pr', name: 'Security' }, creationDate: '2026-01-01T00:00:00Z' },
        { id: 6, state: 'succeeded', context: { genre: 'pr', name: 'Security' }, creationDate: '2026-01-01T01:00:00Z' },
      ] } }],
      ['/_apis/policy/evaluations?', { body: { value: [] } }],
    ]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const r = await p.check(adoRemote, 'feature/x', 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7', { postMergeChecks: false });
    expect(r.checks).toEqual({ state: 'passing', failing: [] });
    expect(r.observed).toEqual([
      { name: 'Build', url: 'https://pass', state: 'passing' },
      { name: 'Security', url: null, state: 'passing' },
    ]);
  });

  it('keeps iteration-less PR statuses that are still failing alongside a passing latest iteration', async () => {
    const fetchJson = fakeFetch([
      ['/pullrequests/7?api-version', { body: adoPr({ status: 'active' }) }],
      ['/pullRequests/7/statuses', { body: { value: [
        { id: 1, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' } },
        { id: 2, iterationId: 2, state: 'succeeded', context: { genre: 'ci', name: 'Build' } },
        { id: 3, iterationId: null, state: 'failed', context: { genre: 'gate', name: 'Compliance' }, targetUrl: 'https://gate' },
      ] } }],
      ['/_apis/policy/evaluations?', { body: { value: [] } }],
    ]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const r = await p.check(adoRemote, 'feature/x', 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7', { postMergeChecks: false });
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'Compliance', url: 'https://gate' }] });
  });

  it('reports draft: true when Azure DevOps returns isDraft: true', async () => {
    const fetchJson = fakeFetch([
      ['/pullrequests/7?api-version', { body: adoPr({ status: 'active', isDraft: true }) }],
      ['/pullRequests/7/statuses', { body: { value: [] } }],
      ['/_apis/policy/evaluations?', { body: { value: [] } }],
    ]);
    const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    const r = await p.check(adoRemote, 'feature/x', 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7', { postMergeChecks: false });
    expect(r.pr).toMatchObject({ id: '!7', state: 'open', draft: true });
  });
});
