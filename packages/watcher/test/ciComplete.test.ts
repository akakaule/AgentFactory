import { describe, it, expect } from 'vitest';
import { POST_MERGE_CHECK_PUBLICATION_MS, isFailureMarker, openCore, parseRemoteUrl } from '@agentfactory/core';
import { makeGitHubProvider, combineChecks, observedChecks } from '../src/providers/github.js';
import { makeAzdoProvider, combineAdoStatuses, combineAdoMergeCommitChecks, mergeAdoPolicyEvaluations } from '../src/providers/azdo.js';
import { ProviderHttpError, type DeliveryCheckResult } from '../src/providers/types.js';
import { judgeChecks } from '../src/requiredChecks.js';
import { Watcher } from '../src/watcher.js';
import type { FetchJson, FetchResponse } from '../src/types.js';
import { ADO_ORIGIN, GH_ORIGIN, deliverTask, ghPr, makeConfig, makeCore, makeDeps } from './helpers.js';

const ghRemote = parseRemoteUrl(GH_ORIGIN)!;
const adoRemote = parseRemoteUrl(ADO_ORIGIN)!;
const A = 'a'.repeat(40);
const M = 'm'.repeat(40);
const GH_REPO = 'https://api.github.com/repos/acme/widgets';
const ADO_PR7 = 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7';

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const ok = (body: unknown, headers: Record<string, string> = {}): FetchResponse => ({ status: 200, headers, body });

const ghProvider = (fetchJson: FetchJson, now = () => 0) =>
  makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now });
const adoProvider = (fetchJson: FetchJson) =>
  makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });

const adoPr = (over: Partial<Record<string, unknown>> = {}) => ({
  pullRequestId: 7,
  status: 'active',
  targetRefName: 'refs/heads/main',
  lastMergeSourceCommit: { commitId: A },
  lastMergeCommit: { commitId: M },
  repository: { id: 'repo-guid', project: { id: 'proj-guid' } },
  ...over,
});

function deliverApproved(core: ReturnType<typeof makeCore>, headSha = A): string {
  const t = core.createTask({ title: 'Ship', spec: 'spec', acceptanceCriteria: 'ac' });
  core.updateStatus(t.key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'worker-1' });
  const sub = core.submitResult(t.key, { summary: 'done', revision: { headSha, source: 'origin' } }).submission!;
  core.reviewApprove(t.key, null, null, { submissionId: sub.id, headSha });
  return t.key;
}

function ghRun(name: string, status: string, conclusion: string | null) {
  return { name, status, conclusion, html_url: `https://gh/${name}`, details_url: null };
}

function ghStatus(context: string, state: string) {
  return { context, state, target_url: `https://gh/st/${context}` };
}

describe('claim 1: GitHub check() pages /commits/<sha>/status', () => {
  it('follows page 2 of commit statuses and catches a failing status (bounces, never merges)', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merged = false;
    const statusUrls: string[] = [];
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { merged = true; return ok({ merged: true }); }
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({ check_runs: [] });
      if (url.includes('/status')) {
        statusUrls.push(url);
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        if (page === 1) return ok({ statuses: range(100).map((i) => ghStatus(`s${i}`, 'success')) });
        if (page === 2) return ok({ statuses: [ghStatus('late-red', 'failure')] });
        return ok({ statuses: [] });
      }
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(statusUrls.some((u) => u.includes('per_page=100'))).toBe(true);
    expect(statusUrls.some((u) => u.includes('page=2'))).toBe(true);
    expect(merged).toBe(false);
    expect(core.getTask(key).status).toBe('queued');
    expect(core.getTask(key).delivery).toMatchObject({ checksState: 'failing' });
  });

  it('follows page 2 of commit statuses and sees a pending status (waits, never merges)', async () => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({ check_runs: [] });
      if (url.includes('/status')) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        if (page === 1) return ok({ statuses: range(100).map((i) => ghStatus(`s${i}`, 'success')) });
        if (page === 2) return ok({ statuses: [ghStatus('late-pending', 'pending')] });
        return ok({ statuses: [] });
      }
      throw new Error(`unrouted ${url}`);
    };
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(r.checks.state).toBe('pending');
  });

  it('normal case: fewer than 100 statuses makes exactly one /status request', async () => {
    let statusCalls = 0;
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'success')] });
      if (url.includes('/status')) { statusCalls++; return ok({ statuses: [ghStatus('lint', 'success')] }); }
      if (url.includes('/check-suites')) return ok({ check_suites: [] });
      throw new Error(`unrouted ${url}`);
    };
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(statusCalls).toBe(1);
    expect(r.checks.state).toBe('passing');
  });
});

describe('claim 2: GitHub truncated lists at 10 pages are never green', () => {
  it('10 full pages of passing check-runs -> unknown, never merges, never spends a repair', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { merged = true; return ok({ merged: true }); }
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({ check_runs: range(100).map((i) => ghRun(`r${i}`, 'completed', 'success')) });
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    const t = core.getTask(key);
    expect(merged).toBe(false);
    expect(t.status).toBe('delivering');
    expect(t.delivery!.checksState).toBe('unknown');
    expect(t.activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body))).toHaveLength(0);
    expect(core.getRetryBudget(key, 'delivery')?.attemptsUsed ?? 0).toBe(0);
  });

  it('10 full pages of passing statuses -> unknown, never merges', async () => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({ check_runs: [] });
      if (url.includes('/status')) return ok({ statuses: range(100).map((i) => ghStatus(`s${i}`, 'success')) });
      throw new Error(`unrouted ${url}`);
    };
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(r.checks.state).toBe('unknown');
  });
});

describe('claim 3: GitHub 200 without list field is malformed, never empty/complete', () => {
  it('check(): missing check_runs field with empty statuses -> unknown (not none)', async () => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({});
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(r.checks.state).toBe('unknown');
  });

  it('check(): passing check-runs + missing statuses field -> unknown, never merges or bounces', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { merged = true; return ok({ merged: true }); }
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('build', 'completed', 'success')] });
      if (url.includes('/status')) return ok({});
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(merged).toBe(false);
    expect(core.getTask(key).status).toBe('delivering');
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');
  });

  it('check(): page 2 of check-runs missing check_runs field -> unknown, never passing', async () => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        return page === 1 ? ok({ check_runs: range(100).map((i) => ghRun(`r${i}`, 'completed', 'success')) }) : ok({});
      }
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(r.checks.state).toBe('unknown');
  });

  it('readDraftChecks(): missing statuses or check_runs field -> suitesComplete false (never passed)', async () => {
    const mark = '<!-- mark -->';
    const makeFetch = (missing: 'statuses' | 'check_runs'): FetchJson => async (url) => {
      if (url === `${GH_REPO}/pulls/42`) return ok(ghPr({ draft: true, body: mark, head: { sha: A } }));
      if (url.includes('/check-suites')) return ok({ check_suites: [{ status: 'completed', conclusion: 'success', latest_check_runs_count: 1 }] });
      if (url.includes('/check-runs')) return ok(missing === 'check_runs' ? {} : { check_runs: [ghRun('ci', 'completed', 'success')] });
      if (url.includes('/status')) return ok(missing === 'statuses' ? {} : { statuses: [ghStatus('ci', 'success')] });
      throw new Error(`unrouted ${url}`);
    };
    const r1 = await ghProvider(makeFetch('statuses')).readDraftChecks!(ghRemote, '#42', mark, A);
    expect(r1).toMatchObject({ owned: true, suitesComplete: false });
    const r2 = await ghProvider(makeFetch('check_runs')).readDraftChecks!(ghRemote, '#42', mark, A);
    expect(r2).toMatchObject({ owned: true, suitesComplete: false });
  });
});

describe('claim 4: GitHub unknown conclusions and status states are never passing', () => {
  it('startup_failure is failing in check() and bounces the task', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    const runs = [ghRun('ci', 'completed', 'startup_failure')];
    expect(combineChecks(runs, []).state).toBe('failing');
    expect(observedChecks(runs, [])[0]!.state).toBe('failing');
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/check-runs')) return ok({ check_runs: runs });
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(core.getTask(key).status).toBe('queued');
    expect(core.getTask(key).delivery!.checksState).toBe('failing');
  });

  it.each([null, 'stale', 'brand_new_conclusion'] as const)(
    'completed check run with conclusion %s is unknown (never passing)',
    (conclusion) => {
      const runs = [ghRun('ci', 'completed', conclusion)];
      expect(combineChecks(runs, []).state).toBe('unknown');
      expect(observedChecks(runs, [])[0]!.state).toBe('unknown');
    },
  );

  it('commit status with unknown state is unknown, never passing', () => {
    const statuses = [ghStatus('ci', 'brand_new_state')];
    expect(combineChecks([], statuses).state).toBe('unknown');
    expect(observedChecks([], statuses)[0]!.state).not.toBe('passing');
  });

  it('traps: skipped and neutral stay passing; complete empty list stays none', () => {
    expect(combineChecks([ghRun('a', 'completed', 'skipped'), ghRun('b', 'completed', 'neutral')], []).state).toBe('passing');
    expect(combineChecks([], []).state).toBe('none');
  });

  it('end-to-end: unknown conclusion does not merge and does not spend a repair', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { merged = true; return ok({ merged: true }); }
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'stale')] });
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(merged).toBe(false);
    expect(core.getTask(key).status).toBe('delivering');
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');
    expect(core.getRetryBudget(key, 'delivery')?.attemptsUsed ?? 0).toBe(0);
  });
});

describe('claim 5: Azure DevOps missing value list is never empty/complete', () => {
  it.each([
    ['PR statuses missing value', { prStatuses: {}, policies: { value: [{ status: 'approved', configuration: { isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: 'CI' } } }] } }],
    ['policy evaluations missing value', { prStatuses: { value: [{ state: 'succeeded', context: { name: 'CI' } }] }, policies: {} }],
    ['both PR statuses and policies missing value', { prStatuses: {}, policies: {} }],
  ] as const)('open PR with %s -> unknown (never passing or none)', async (_label, bodies) => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr());
      if (url.includes('/pullRequests/7/statuses')) return ok(bodies.prStatuses);
      if (url.includes('/policy/evaluations')) return ok(bodies.policies);
      throw new Error(`unrouted ${url}`);
    };
    const r = await adoProvider(fetchJson).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: false });
    expect(r.checks.state).toBe('unknown');
  });

  it.each([
    ['commit statuses missing value', { commitStatuses: {}, builds: { value: [{ id: 1, status: 'completed', result: 'succeeded', sourceVersion: M, definition: { name: 'CI' } }] } }],
    ['builds missing value', { commitStatuses: { value: [{ state: 'succeeded', context: { name: 'scan' } }] }, builds: {} }],
    ['both commit statuses and builds missing value', { commitStatuses: {}, builds: {} }],
  ] as const)('merged PR postMergeChecks with %s -> unknown (never passing or none)', async (_label, bodies) => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr({ status: 'completed' }));
      if (url.includes(`/commits/${M}/statuses`)) return ok(bodies.commitStatuses);
      if (url.includes('/_apis/build/builds')) return ok(bodies.builds);
      throw new Error(`unrouted ${url}`);
    };
    const r = await adoProvider(fetchJson).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: true });
    expect(r.checks.state).toBe('unknown');
  });
});

describe('claim 6: Azure DevOps paging (builds, commit statuses, policy evaluations)', () => {
  it('follows x-ms-continuationtoken on merge-commit builds and catches a failing build on page 2', async () => {
    const buildCalls: string[] = [];
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr({ status: 'completed' }));
      if (url.includes(`/commits/${M}/statuses`)) return ok({ value: [] });
      if (url.includes('/_apis/build/builds')) {
        buildCalls.push(url);
        const token = new URL(url).searchParams.get('continuationToken');
        if (!token) {
          return ok(
            { value: [{ id: 1, status: 'completed', result: 'succeeded', sourceVersion: M, definition: { name: 'fast' } }] },
            { 'x-ms-continuationtoken': 'page-2-tok' },
          );
        }
        return ok({ value: [{ id: 2, status: 'completed', result: 'failed', sourceVersion: M, definition: { name: 'slow' } }] });
      }
      throw new Error(`unrouted ${url}`);
    };
    const r = await adoProvider(fetchJson).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: true });
    expect(buildCalls.some((u) => u.includes('continuationToken=page-2-tok'))).toBe(true);
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'slow', url: 'https://dev.azure.com/acme/Widgets/_build/results?buildId=2' }] });
  });

  it('builds still returning x-ms-continuationtoken after max pages -> unknown, never passing', async () => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr({ status: 'completed' }));
      if (url.includes(`/commits/${M}/statuses`)) return ok({ value: [] });
      if (url.includes('/_apis/build/builds')) {
        return ok(
          { value: [{ id: 1, status: 'completed', result: 'succeeded', sourceVersion: M, definition: { name: 'fast' } }] },
          { 'x-ms-continuationtoken': 'more' },
        );
      }
      throw new Error(`unrouted ${url}`);
    };
    const r = await adoProvider(fetchJson).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: true });
    expect(r.checks.state).toBe('unknown');
  });

  it('pages commit statuses via top/skip and sees a failure on page 2', async () => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr({ status: 'completed' }));
      if (url.includes(`/commits/${M}/statuses`)) {
        const skip = Number(new URL(url).searchParams.get('skip') ?? '0');
        if (skip === 0) return ok({ value: range(100).map((i) => ({ state: 'succeeded', context: { name: `s${i}` } })) });
        return ok({ value: [{ state: 'failed', context: { name: 'deploy' }, targetUrl: 'https://ado/deploy' }] });
      }
      if (url.includes('/_apis/build/builds')) return ok({ value: [] });
      throw new Error(`unrouted ${url}`);
    };
    const r = await adoProvider(fetchJson).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: true });
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'deploy', url: 'https://ado/deploy' }] });
  });

  it('pages policy evaluations via $top/$skip and sees a rejected blocking build on page 2', async () => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr());
      if (url.includes('/pullRequests/7/statuses')) return ok({ value: [] });
      if (url.includes('/policy/evaluations')) {
        const skip = Number(new URL(url).searchParams.get('$skip') ?? '0');
        if (skip === 0) {
          return ok({
            value: range(100).map((i) => ({
              status: 'approved',
              configuration: { isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: `B${i}` } },
            })),
          });
        }
        return ok({
          value: [{ status: 'rejected', configuration: { isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: 'LateBuild' } } }],
        });
      }
      throw new Error(`unrouted ${url}`);
    };
    const r = await adoProvider(fetchJson).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: false });
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'LateBuild', url: null }] });
  });
});

describe('claim 7: Azure DevOps unknown policy/status/build states are never passing', () => {
  it.each(['broken', 'brand_new_policy_status'] as const)(
    'blocking Build policy with status %s is never skipped or passing',
    (status) => {
      const merged = mergeAdoPolicyEvaluations(
        [{ state: 'succeeded', context: { name: 'Other' } }],
        [{ status, configuration: { isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: 'CI' } } }],
      );
      expect(combineAdoStatuses(merged).state).toBe('unknown');
    },
  );

  it('broken blocking Build policy overrides a same-named succeeded PR status', () => {
    const merged = mergeAdoPolicyEvaluations(
      [{ state: 'succeeded', context: { name: 'CI' } }],
      [{ status: 'broken', configuration: { isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: 'CI' } } }],
    );
    expect(combineAdoStatuses(merged).state).toBe('unknown');
  });

  it('unknown ADO status state and unknown completed build result are unknown, never passing', () => {
    expect(combineAdoStatuses([{ state: 'unexpected_state', context: { name: 'CI' } }]).state).toBe('unknown');
    expect(combineAdoMergeCommitChecks([], [{ id: 1, status: 'completed', result: null, sourceVersion: M, definition: { name: 'CI' } }], M, () => 'u').state).toBe('unknown');
    expect(combineAdoMergeCommitChecks([], [{ id: 1, status: 'completed', result: 'mystery', sourceVersion: M, definition: { name: 'CI' } }], M, () => 'u').state).toBe('unknown');
  });
});

describe('both providers: halfway error, mixed lists, ciMode required, and traps', () => {
  it('pin: GitHub HTTP 500 on page 2 throws and records a failed provider check without merging or bouncing', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { merged = true; return ok({ merged: true }); }
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/check-runs')) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        if (page === 1) return ok({ check_runs: range(100).map((i) => ghRun(`r${i}`, 'completed', 'success')) });
        return { status: 500, headers: {}, body: { message: 'boom' } };
      }
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    await expect(ghProvider(fetchJson).check(ghRemote, 'feature/x', null, { postMergeChecks: false }))
      .rejects.toBeInstanceOf(ProviderHttpError);
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    const t = core.getTask(key);
    expect(merged).toBe(false);
    expect(t.status).toBe('delivering');
    expect(t.submission?.lastObservation?.error).toContain('500');
    expect(core.getRetryBudget(key, 'delivery')?.attemptsUsed ?? 0).toBe(0);
  });

  it('pin: ADO HTTP 500 on page 2 of builds throws and records a failed provider check', async () => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr({ status: 'completed' }));
      if (url.includes(`/commits/${M}/statuses`)) return ok({ value: [] });
      if (url.includes('/_apis/build/builds')) {
        const token = new URL(url).searchParams.get('continuationToken');
        if (!token) return ok({ value: [] }, { 'x-ms-continuationtoken': 'p2' });
        return { status: 500, headers: {}, body: { message: 'ado boom' } };
      }
      throw new Error(`unrouted ${url}`);
    };
    await expect(adoProvider(fetchJson).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: true }))
      .rejects.toBeInstanceOf(ProviderHttpError);
  });

  it('trap: a seen failure stays failing even when the other list is incomplete or malformed', async () => {
    const ghFetch: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({ check_runs: range(100).map((i) => ghRun(`r${i}`, 'completed', 'success')) });
      if (url.includes('/status')) return ok({ statuses: [ghStatus('red-status', 'failure')] });
      throw new Error(`unrouted ${url}`);
    };
    const rGh = await ghProvider(ghFetch).check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(rGh.checks).toEqual({ state: 'failing', failing: [{ name: 'red-status', url: 'https://gh/st/red-status' }] });

    const adoFetch: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr());
      if (url.includes('/pullRequests/7/statuses')) return ok({ value: [{ state: 'failed', context: { name: 'Build' }, targetUrl: 'https://b' }] });
      if (url.includes('/policy/evaluations')) return ok({});
      throw new Error(`unrouted ${url}`);
    };
    const rAdo = await adoProvider(adoFetch).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: false });
    expect(rAdo.checks).toEqual({ state: 'failing', failing: [{ name: 'Build', url: 'https://b' }] });
  });

  it('ciMode required: required check green on page 1 + truncated list -> unknown, never merges', async () => {
    const core = makeCore(GH_ORIGIN);
    core.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['build'] });
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { merged = true; return ok({ merged: true }); }
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/check-runs')) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        return ok({
          check_runs: range(100).map((i) => ghRun(page === 1 && i === 1 ? 'build' : `p${page}-${i}`, 'completed', 'success')),
        });
      }
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(merged).toBe(false);
    expect(core.getTask(key).status).toBe('delivering');
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');
  });

  it('ciMode required: required check with unknown conclusion -> unknown, never passing', async () => {
    const core = makeCore(GH_ORIGIN);
    core.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['build'] });
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { merged = true; return ok({ merged: true }); }
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('build', 'completed', 'stale')] });
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(merged).toBe(false);
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');
  });

  it('judgeChecks preserves unknown when result has no observed checks', () => {
    const res: DeliveryCheckResult = {
      pr: { id: '#42', url: 'https://gh/42', state: 'open', headSha: A, mergeCommitSha: null },
      checks: { state: 'unknown', failing: [] },
    };
    expect(judgeChecks('required', ['build'], res).checks.state).toBe('unknown');
  });

  it('trap: merged PR with incomplete CI still completes to done, and done task stops watching after publication window', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let clock = Date.now();
    let polls = 0;
    const mergedPr = ghPr({ state: 'closed', merged: true, merged_at: '2026-12-30T00:00:00.000Z', head: { sha: A }, merge_commit_sha: M });
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls?head=')) { polls++; return ok([mergedPr]); }
      if (url.includes('/pulls/42')) { polls++; return ok(mergedPr); }
      if (url.includes('/check-runs')) return ok({ check_runs: range(100).map((i) => ghRun(`r${i}`, 'completed', 'success')) });
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson, { now: () => clock }));
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');

    // Inside POST_MERGE_CHECK_PUBLICATION_MS (+30m): still polled
    polls = 0;
    clock += POST_MERGE_CHECK_PUBLICATION_MS / 2;
    await w.tick();
    expect(polls).toBe(1);

    // Past POST_MERGE_CHECK_PUBLICATION_MS (+61m): watcher must stop polling the done task
    polls = 0;
    clock += POST_MERGE_CHECK_PUBLICATION_MS;
    await w.tick();
    expect(polls).toBe(0);
  });

  it('trap: merged PR on ADO with missing builds value still completes to done', async () => {
    const core = makeCore(ADO_ORIGIN);
    const key = deliverTask(core);
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pullrequests?searchCriteria')) return ok({ value: [adoPr({ status: 'completed' })] });
      if (url.includes(`/commits/${M}/statuses`)) return ok({ value: [] });
      if (url.includes('/_apis/build/builds')) return ok({});
      if (url.includes('/repositories/widgets?')) return ok({ defaultBranch: 'refs/heads/main' });
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN })).tick();
    expect(core.getTask(key).status).toBe('done');
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');
  });

  it('readDraftChecks end-to-end: missing statuses field keeps review card from passing', async () => {
    const core = openCore(':memory:', { resolveOrigin: () => GH_ORIGIN });
    core.updateWorkspace('default', { draftAtReview: true, requiredChecks: ['ci'] });
    const t = core.createTask({ title: 'Draft', spec: 's', acceptanceCriteria: '1. Green' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(t.key, { summary: 'done', revision: { headSha: A, baseSha: null, source: 'origin' } });
    let draftBody = '';
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'POST' && url === `${GH_REPO}/pulls`) {
        draftBody = (JSON.parse(init.body!) as { body: string }).body;
        return { status: 201, headers: {}, body: ghPr({ draft: true, body: draftBody, head: { sha: A } }) };
      }
      if (url === GH_REPO) return ok({ default_branch: 'main' });
      if (url.includes('/pulls?head=')) return ok([]);
      if (url === `${GH_REPO}/pulls/42`) return ok(ghPr({ draft: true, body: draftBody, head: { sha: A } }));
      if (url.includes('/check-suites')) return ok({ check_suites: [{ status: 'completed', conclusion: 'success', latest_check_runs_count: 1 }] });
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'success')] });
      if (url.includes('/status')) return ok({}); // missing statuses field
      throw new Error(`unrouted ${url}`);
    };
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson, { now: () => Date.parse('2030-01-01T00:00:00.000Z') }));
    await w.tick(); // opens draft
    await w.tick(); // watches draft checks
    const look = core.lookAtReview(t.key, null);
    expect(look.lines.some((l) => l.text.includes('passed (CI)'))).toBe(false);
    expect(look.cards.map((c) => c.kind)).toContain('ci_running');
  });
});

describe('counterexamples from design review', () => {
  it('GitHub short page contradicting total_count -> unknown in check() and suitesComplete false in readDraftChecks()', async () => {
    const mark = '<!-- mark -->';
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ draft: true, body: mark, head: { sha: A } }));
      if (url.includes('/check-suites')) return ok({ total_count: 1, check_suites: [{ status: 'completed', conclusion: 'success', latest_check_runs_count: 1 }] });
      if (url.includes('/check-runs')) return ok({ total_count: 5, check_runs: [ghRun('ci', 'completed', 'success')] });
      if (url.includes('/status')) return ok({ total_count: 0, statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false });
    expect(r.checks.state).toBe('unknown');
    expect(r.incomplete).toBe(true);
    const d = await ghProvider(fetchJson).readDraftChecks!(ghRemote, '#42', mark, A);
    expect(d).toMatchObject({ owned: true, suitesComplete: false });
  });

  it('malformed non-object entries in GitHub and ADO lists -> unknown (seen failure stays failing)', async () => {
    const ghBad: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'success'), null, 'bad'] });
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    expect((await ghProvider(ghBad).check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false })).checks.state).toBe('unknown');

    const ghBadRed: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({ check_runs: [null, ghRun('ci', 'completed', 'failure')] });
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    expect((await ghProvider(ghBadRed).check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false })).checks.state).toBe('failing');

    const adoBad: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr());
      if (url.includes('/pullRequests/7/statuses')) return ok({ value: [{ state: 'succeeded', context: { name: 'CI' } }, null] });
      if (url.includes('/policy/evaluations')) return ok({ value: [] });
      throw new Error(`unrouted ${url}`);
    };
    expect((await adoProvider(adoBad).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: false })).checks.state).toBe('unknown');
  });

  it('ADO short offset page with x-ms-continuationtoken -> unknown', async () => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr());
      if (url.includes('/pullRequests/7/statuses')) return ok({ value: [{ state: 'succeeded', context: { name: 'CI' } }] });
      if (url.includes('/policy/evaluations')) return ok({ value: [] }, { 'x-ms-continuationtoken': 'unexpected-more' });
      throw new Error(`unrouted ${url}`);
    };
    const r = await adoProvider(fetchJson).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: false });
    expect(r.checks.state).toBe('unknown');
    expect(r.incomplete).toBe(true);
  });

  it('ADO builds bounds query with minTime=creationDate when present, omits when absent, and rejects missing sourceVersion', async () => {
    const urls: string[] = [];
    const created = '2030-01-01T10:00:00Z';
    const makeFetch = (prOver: Record<string, unknown>, builds: unknown[]): FetchJson => async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr({ status: 'completed', ...prOver }));
      if (url.includes(`/commits/${M}/statuses`)) return ok({ value: [] });
      if (url.includes('/_apis/build/builds')) { urls.push(url); return ok({ value: builds }); }
      throw new Error(`unrouted ${url}`);
    };
    const r1 = await adoProvider(makeFetch({ creationDate: created }, [
      { id: 1, status: 'completed', result: 'partiallySucceeded', sourceVersion: M, definition: { name: 'CI' } },
    ])).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: true });
    expect(urls.at(-1)).toContain(`minTime=${encodeURIComponent(created)}`);
    expect(r1.checks.state).toBe('passing'); // partiallySucceeded stays passing

    const r2 = await adoProvider(makeFetch({}, [
      { id: 1, status: 'completed', result: 'succeeded', sourceVersion: M, definition: { name: 'CI' } },
      { id: 2, status: 'completed', result: 'succeeded', definition: { name: 'NoSha' } },
    ])).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: true });
    expect(urls.at(-1)).not.toContain('minTime=');
    expect(r2.checks.state).toBe('unknown');
    expect(r2.incomplete).toBe(true);
  });

  it('ADO blocking Build policy without name -> unknown (also under ciMode required); notApplicable stays skipped', async () => {
    const unnamed = mergeAdoPolicyEvaluations(
      [{ state: 'succeeded', context: { name: 'Other' } }],
      [{ status: 'approved', configuration: { isBlocking: true, type: { displayName: 'Build' }, settings: {} } }],
    );
    expect(combineAdoStatuses(unnamed).state).toBe('unknown');

    const fetchUnnamed: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr());
      if (url.includes('/pullRequests/7/statuses')) return ok({ value: [{ state: 'succeeded', context: { name: 'CI' } }] });
      if (url.includes('/policy/evaluations')) return ok({ value: [{ status: 'approved', configuration: { isBlocking: true, type: { displayName: 'Build' }, settings: {} } }] });
      throw new Error(`unrouted ${url}`);
    };
    const r = await adoProvider(fetchUnnamed).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: false });
    expect(judgeChecks('required', ['CI'], r).checks.state).toBe('unknown');

    const notApp = mergeAdoPolicyEvaluations(
      [{ state: 'succeeded', context: { name: 'Other' } }],
      [{ status: 'notApplicable', configuration: { isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: 'Optional' } } }],
    );
    expect(combineAdoStatuses(notApp).state).toBe('passing');
  });

  it('GitHub readDraftChecks: unknown run, unknown status, or unknown completed suite sets suitesComplete false; startup_failure fails', async () => {
    const mark = '<!-- mark -->';
    const callDraft = (spec: { suites?: unknown[]; runs?: unknown[]; statuses?: unknown[] }) => {
      const fetchJson: FetchJson = async (url) => {
        if (url === `${GH_REPO}/pulls/42`) return ok(ghPr({ draft: true, body: mark, head: { sha: A } }));
        if (url.includes('/check-suites')) return ok({ check_suites: spec.suites ?? [{ status: 'completed', conclusion: 'success', latest_check_runs_count: 1 }] });
        if (url.includes('/check-runs')) return ok({ check_runs: spec.runs ?? [ghRun('ci', 'completed', 'success')] });
        if (url.includes('/status')) return ok({ statuses: spec.statuses ?? [] });
        throw new Error(`unrouted ${url}`);
      };
      return ghProvider(fetchJson).readDraftChecks!(ghRemote, '#42', mark, A);
    };
    // Passing required run + stale/null other run -> suitesComplete false
    expect(await callDraft({ runs: [ghRun('ci', 'completed', 'success'), ghRun('other', 'completed', 'stale')] })).toMatchObject({ owned: true, suitesComplete: false });
    expect(await callDraft({ runs: [ghRun('ci', 'completed', 'success'), ghRun('other', 'completed', null)] })).toMatchObject({ owned: true, suitesComplete: false });
    // Completed suite with null/stale conclusion -> suitesComplete false
    expect(await callDraft({ suites: [{ status: 'completed', conclusion: null, latest_check_runs_count: 1 }] })).toMatchObject({ owned: true, suitesComplete: false });
    expect(await callDraft({ suites: [{ status: 'completed', conclusion: 'stale', latest_check_runs_count: 1 }] })).toMatchObject({ owned: true, suitesComplete: false });
    // Unknown status state -> suitesComplete false (and not failed)
    const unkSt = await callDraft({ statuses: [ghStatus('ext', 'weird')] });
    expect(unkSt).toMatchObject({ owned: true, suitesComplete: false });
    if (unkSt.owned && !unkSt.headMismatch) expect(unkSt.checks.some((c) => c.outcome === 'failed')).toBe(false);
    // startup_failure -> failed
    const sf = await callDraft({ runs: [ghRun('ci', 'completed', 'startup_failure')] });
    if (sf.owned && !sf.headMismatch) expect(sf.checks).toContainEqual({ name: 'ci', outcome: 'failed' });
  });

  it('ciMode required: unrequired unknown passes when complete; required failure stays failing when incomplete; both post-merge shortcuts return unknown when incomplete; none unchanged', async () => {
    // 1. Complete read: required 'build' passes, unrequired 'lint' is unknown (stale) -> passing + auto-merges,
    //    and recorded checks map unknown -> pending (unverified in evidence, never passed)
    const core1 = makeCore(GH_ORIGIN);
    core1.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['build'] });
    const k1 = deliverApproved(core1);
    let merged1 = false;
    const f1: FetchJson = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { merged1 = true; return ok({ merged: true }); }
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('build', 'completed', 'success'), ghRun('lint', 'completed', 'stale')] });
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig(), makeDeps(core1, f1)).tick();
    expect(merged1).toBe(true);
    expect(core1.getTask(k1).delivery!.checksState).toBe('passing');
    expect(core1.getTask(k1).delivery!.checks).toContainEqual({ name: 'lint', state: 'pending', url: 'https://gh/lint' });
    expect(core1.getTask(k1).evidence?.find((e) => e.label === 'lint')?.state).toBe('unverified');

    // 2. Incomplete read omits checks so partial page-1 passing items cannot read passed in task.evidence
    const core2 = makeCore(GH_ORIGIN);
    core2.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['build'] });
    const k2 = deliverApproved(core2);
    const f2: FetchJson = async (url) => {
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('build', 'completed', 'success')] });
      if (url.includes('/status')) return ok({}); // malformed -> incomplete
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig(), makeDeps(core2, f2)).tick();
    expect(core2.getTask(k2).delivery!.checksState).toBe('unknown');
    expect(core2.getTask(k2).delivery!.checks).toBeUndefined();
    expect(core2.getTask(k2).evidence?.filter((e) => e.source === 'provider')).toEqual([]);

    // 3. Incomplete read with seen required failure -> stays failing and bounces
    const core3 = makeCore(GH_ORIGIN);
    core3.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['build'] });
    const k3 = deliverApproved(core3);
    const f3: FetchJson = async (url) => {
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('build', 'completed', 'failure')] });
      if (url.includes('/status')) return ok({});
      throw new Error(`unrouted ${url}`);
    };
    await new Watcher(makeConfig(), makeDeps(core3, f3)).tick();
    expect(core3.getTask(k3).status).toBe('queued');
    expect(core3.getTask(k3).delivery!.checksState).toBe('failing');

    // 4. Both post-merge shortcuts under ciMode required return unknown when incomplete (not none, not passing)
    const mergedPr = ghPr({ state: 'closed', merged: true, merged_at: '2030-01-01T00:00:00Z', head: { sha: A }, merge_commit_sha: M });
    for (const runs of [[], [ghRun('build', 'completed', 'success')]]) {
      const c = makeCore(GH_ORIGIN);
      c.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['build', 'deploy'] });
      const k = deliverApproved(c);
      const fm: FetchJson = async (url) => {
        if (url.includes('/pulls?head=')) return ok([mergedPr]);
        if (url.includes('/check-runs')) return ok({ check_runs: runs });
        if (url.includes('/status')) return ok({});
        throw new Error(`unrouted ${url}`);
      };
      await new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(c, fm)).tick();
      expect(c.getTask(k).status).toBe('done');
      expect(c.getTask(k).delivery!.checksState).toBe('unknown');
    }

    // 5. ciMode none stays none even when read was incomplete
    const core5 = makeCore(GH_ORIGIN);
    core5.updateWorkspace('default', { ciMode: 'none' });
    const k5 = deliverApproved(core5);
    await new Watcher(makeConfig(), makeDeps(core5, f2)).tick();
    expect(core5.getTask(k5).delivery).toMatchObject({ checksState: 'none', ciMode: 'none' });
  });

  it('done task with incomplete post-merge checks: polled inside publication window (catches late red), stops outside it', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let clock = Date.parse('2030-01-01T00:00:00.000Z');
    let polls = 0;
    let red = false;
    const mergedPr = ghPr({ state: 'closed', merged: true, merged_at: '2030-01-01T00:00:00.000Z', head: { sha: A }, merge_commit_sha: M });
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls?head=') || url.includes('/pulls/42')) { polls++; return ok(url.includes('/pulls?') ? [mergedPr] : mergedPr); }
      if (url.includes('/check-runs')) return ok({ check_runs: red ? [ghRun('deploy', 'completed', 'failure')] : [] });
      if (url.includes('/status')) return ok(red ? { statuses: [] } : {});
      throw new Error(`unrouted ${url}`);
    };
    // Case A: outside core's real publication window (core uses wall-clock now(), so use Date.now() baseline)
    const now0 = Date.now();
    clock = now0;
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson, { now: () => clock }));
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { checksState: 'unknown' } });

    // Inside publication window (+30m): still polled!
    polls = 0;
    clock = now0 + POST_MERGE_CHECK_PUBLICATION_MS / 2;
    await w.tick();
    expect(polls).toBe(1);

    // Outside publication window (+61m): stops polling!
    polls = 0;
    clock = now0 + POST_MERGE_CHECK_PUBLICATION_MS + 60_000;
    await w.tick();
    expect(polls).toBe(0);

    // Back inside window with a late red check -> creates follow-up
    red = true;
    clock = now0 + POST_MERGE_CHECK_PUBLICATION_MS / 2;
    await w.tick();
    expect(core.getTask(key).delivery!.checksState).toBe('failing');
    expect(core.getTask(key).dependents).toHaveLength(1);
  });
});

describe('review follow-up fixes (PR #225)', () => {
  it('GitHub getPaged: duplicate id across pages hiding another entry -> incomplete/unknown, never merges', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { merged = true; return ok({ merged: true }); }
      if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
      if (url.includes('/check-runs')) return ok({ total_count: 0, check_runs: [] });
      if (url.includes('/status')) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        if (page === 1) return ok({ total_count: 101, statuses: range(100).map((i) => ({ id: i, ...ghStatus(`s${i}`, 'success') })) });
        return ok({ total_count: 101, statuses: [{ id: 100, ...ghStatus('s100', 'success') }] }); // shifted duplicate, hides #101
      }
      throw new Error(`unrouted ${url}`);
    };
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', null, { postMergeChecks: false });
    expect(r.incomplete).toBe(true);
    expect(r.checks.state).toBe('unknown');

    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(merged).toBe(false);
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');

    // Also catches duplicate id across pages even without total_count
    const noTotalFetch: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        if (page === 1) return ok({ check_runs: range(100).map((i) => ({ id: i, ...ghRun(`r${i}`, 'completed', 'success') })) });
        return ok({ check_runs: [{ id: 50, ...ghRun('r50', 'completed', 'success') }] });
      }
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    expect((await ghProvider(noTotalFetch).check(ghRemote, 'feature/x', 'https://github.com/acme/widgets/pull/42', { postMergeChecks: false })).checks.state).toBe('unknown');
  });

  it('early draft: completed failing suite with non-zero runs_count and only passing runs fails (never passes), without duplicating a listed failed run', async () => {
    const core = openCore(':memory:', { resolveOrigin: () => GH_ORIGIN });
    core.updateWorkspace('default', { draftAtReview: true, requiredChecks: ['ci'] });
    const t = core.createTask({ title: 'Suite fail', spec: 's', acceptanceCriteria: '1. Green' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(t.key, { summary: 'done', revision: { headSha: A, baseSha: null, source: 'origin' } });
    let draftBody = '';
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'POST' && url === `${GH_REPO}/pulls`) {
        draftBody = (JSON.parse(init.body!) as { body: string }).body;
        return { status: 201, headers: {}, body: ghPr({ draft: true, body: draftBody, head: { sha: A } }) };
      }
      if (url === GH_REPO) return ok({ default_branch: 'main' });
      if (url.includes('/pulls?head=')) return ok([]);
      if (url === `${GH_REPO}/pulls/42`) return ok(ghPr({ draft: true, body: draftBody, head: { sha: A } }));
      if (url.includes('/check-suites')) return ok({ check_suites: [{ status: 'completed', conclusion: 'failure', latest_check_runs_count: 1, app: { name: 'GitHub Actions' } }] });
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'success')] });
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson, { now: () => Date.parse('2030-01-01T00:00:00.000Z') }));
    await w.tick();
    await w.tick();
    const look = core.lookAtReview(t.key, null);
    expect(look.lines.some((l) => l.text.includes('passed (CI)'))).toBe(false);
    expect(look.cards.map((c) => c.kind)).toContain('ci_failed');

    // Ordinary case: failed run already listed -> no second red suite item added
    const mark = '<!-- mark -->';
    const ordFetch: FetchJson = async (url) => {
      if (url === `${GH_REPO}/pulls/42`) return ok(ghPr({ draft: true, body: mark, head: { sha: A } }));
      if (url.includes('/check-suites')) return ok({ check_suites: [{ status: 'completed', conclusion: 'failure', latest_check_runs_count: 1, app: { name: 'GitHub Actions' } }] });
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'failure')] });
      if (url.includes('/status')) return ok({ statuses: [] });
      throw new Error(`unrouted ${url}`);
    };
    const res = await ghProvider(ordFetch).readDraftChecks!(ghRemote, '#42', mark, A);
    expect(res.owned && !res.headMismatch && res.checks.filter((c) => c.outcome === 'failed')).toEqual([{ name: 'ci', outcome: 'failed' }]);
  });

  it('GitHub entry without non-empty name/context is left out and marks read incomplete; merged PR still completes against real core', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    const mergedPr = ghPr({ state: 'closed', merged: true, merged_at: '2026-12-30T00:00:00Z', head: { sha: A }, merge_commit_sha: M });
    const fetchMerged: FetchJson = async (url) => {
      if (url.includes('/pulls?head=')) return ok([mergedPr]);
      if (url.includes('/check-runs')) return ok({ check_runs: [{}, { name: '   ', status: 'completed', conclusion: 'success' }, ghRun('ci', 'completed', 'success')] });
      if (url.includes('/status')) return ok({ statuses: [{}, { context: '', state: 'success' }] });
      throw new Error(`unrouted ${url}`);
    };
    const provRes = await ghProvider(fetchMerged).check(ghRemote, 'feature/x', null, { postMergeChecks: false });
    expect(provRes.incomplete).toBe(true);
    expect(provRes.checks.state).toBe('unknown');
    expect(provRes.observed?.every((o) => typeof o.name === 'string' && o.name.trim().length > 0)).toBe(true);

    await new Watcher(makeConfig(), makeDeps(core, fetchMerged)).tick();
    expect(core.getTask(key).status).toBe('done');
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');

    // Early draft path also drops nameless entries and marks suitesComplete false
    const mark = '<!-- mark -->';
    const draftFetch: FetchJson = async (url) => {
      if (url === `${GH_REPO}/pulls/42`) return ok(ghPr({ draft: true, body: mark, head: { sha: A } }));
      if (url.includes('/check-suites')) return ok({ check_suites: [{ status: 'completed', conclusion: 'success', latest_check_runs_count: 1 }] });
      if (url.includes('/check-runs')) return ok({ check_runs: [{}, ghRun('ci', 'completed', 'success')] });
      if (url.includes('/status')) return ok({ statuses: [{ context: '   ', state: 'success' }] });
      throw new Error(`unrouted ${url}`);
    };
    const draftRes = await ghProvider(draftFetch).readDraftChecks!(ghRemote, '#42', mark, A);
    expect(draftRes).toMatchObject({ owned: true, suitesComplete: false });
    if (draftRes.owned && !draftRes.headMismatch) {
      expect(draftRes.checks.every((c) => typeof c.name === 'string' && c.name.trim().length > 0)).toBe(true);
    }
  });

  it('ADO Build policy recognized by type GUID without displayName; blocking policy with neither type id nor name -> unknown', async () => {
    const byGuid = mergeAdoPolicyEvaluations(
      [{ state: 'succeeded', context: { name: 'CI' } }],
      [{ status: 'rejected', configuration: { isBlocking: true, type: { id: '0609b952-1397-4640-95ec-e00a01b2c241' }, settings: { displayName: 'CI' } } }],
    );
    expect(combineAdoStatuses(byGuid).state).toBe('failing');

    const fetchNoType: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr());
      if (url.includes('/pullRequests/7/statuses')) return ok({ value: [{ state: 'succeeded', context: { name: 'CI' } }] });
      if (url.includes('/policy/evaluations')) return ok({ value: [{ status: 'approved', configuration: { isBlocking: true, type: {}, settings: { displayName: 'Mystery' } } }] });
      throw new Error(`unrouted ${url}`);
    };
    const r = await adoProvider(fetchNoType).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: false });
    expect(r.checks.state).toBe('unknown');
    expect(judgeChecks('required', ['CI'], r).checks.state).toBe('unknown');
  });

  it('ADO build with whitespace-only sourceVersion -> incomplete/unknown', async () => {
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr({ status: 'completed' }));
      if (url.includes(`/commits/${M}/statuses`)) return ok({ value: [] });
      if (url.includes('/_apis/build/builds')) {
        return ok({
          value: [
            { id: 1, status: 'completed', result: 'succeeded', sourceVersion: M, definition: { name: 'CI' } },
            { id: 2, status: 'completed', result: 'succeeded', sourceVersion: '   ', definition: { name: 'BlankSha' } },
          ],
        });
      }
      throw new Error(`unrouted ${url}`);
    };
    const r = await adoProvider(fetchJson).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: true });
    expect(r.incomplete).toBe(true);
    expect(r.checks.state).toBe('unknown');
  });

  it('ADO getPaged: duplicate id across pages on commit statuses, builds, and policy evaluations (evaluationId) -> incomplete/unknown', async () => {
    // Shifting commit statuses page hides a failed status -> unknown in both legacy and required modes
    const statusShift: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr({ status: 'completed' }));
      if (url.includes(`/commits/${M}/statuses`)) {
        const skip = Number(new URL(url).searchParams.get('skip') ?? '0');
        if (skip === 0) return ok({ value: range(100).map((i) => ({ id: i, state: 'succeeded', context: { name: i === 1 ? 'CI' : `s${i}` } })) });
        return ok({ value: [{ id: 100, state: 'succeeded', context: { name: 's100' } }] }); // shifted duplicate hiding a failed status
      }
      if (url.includes('/_apis/build/builds')) return ok({ value: [] });
      throw new Error(`unrouted ${url}`);
    };
    const rSt = await adoProvider(statusShift).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: true });
    expect(rSt.incomplete).toBe(true);
    expect(rSt.checks.state).toBe('unknown');
    expect(judgeChecks('required', ['CI'], rSt).checks.state).toBe('unknown');

    // Duplicate build id across continuation pages -> incomplete/unknown
    const buildShift: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr({ status: 'completed' }));
      if (url.includes(`/commits/${M}/statuses`)) return ok({ value: [] });
      if (url.includes('/_apis/build/builds')) {
        const tok = new URL(url).searchParams.get('continuationToken');
        if (!tok) return ok({ value: [{ id: 10, status: 'completed', result: 'succeeded', sourceVersion: M, definition: { name: 'CI' } }] }, { 'x-ms-continuationtoken': 'p2' });
        return ok({ value: [{ id: 10, status: 'completed', result: 'succeeded', sourceVersion: M, definition: { name: 'CI' } }] });
      }
      throw new Error(`unrouted ${url}`);
    };
    const rBuild = await adoProvider(buildShift).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: true });
    expect(rBuild.incomplete).toBe(true);
    expect(rBuild.checks.state).toBe('unknown');

    // Duplicate evaluationId across policy evaluation pages -> incomplete/unknown
    const polShift: FetchJson = async (url) => {
      if (url.includes('/pullrequests/7?api-version')) return ok(adoPr());
      if (url.includes('/pullRequests/7/statuses')) return ok({ value: [] });
      if (url.includes('/policy/evaluations')) {
        const skip = Number(new URL(url).searchParams.get('$skip') ?? '0');
        if (skip === 0) {
          return ok({
            value: range(100).map((i) => ({
              evaluationId: `ev-${i}`, status: 'approved',
              configuration: { isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: `B${i}` } },
            })),
          });
        }
        return ok({
          value: [{ evaluationId: 'ev-100', status: 'approved', configuration: { isBlocking: true, type: { displayName: 'Build' }, settings: { displayName: 'B100' } } }],
        });
      }
      throw new Error(`unrouted ${url}`);
    };
    const rPol = await adoProvider(polShift).check(adoRemote, 'feature/x', ADO_PR7, { postMergeChecks: false });
    expect(rPol.incomplete).toBe(true);
    expect(rPol.checks.state).toBe('unknown');
  });
});
