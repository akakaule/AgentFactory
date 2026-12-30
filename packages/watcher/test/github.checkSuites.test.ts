import { describe, it, expect } from 'vitest';
import { POST_MERGE_CHECK_PUBLICATION_MS, isFailureMarker, parseRemoteUrl } from '@agentfactory/core';
import { makeGitHubProvider } from '../src/providers/github.js';
import { Watcher } from '../src/watcher.js';
import type { FetchJson, FetchResponse } from '../src/types.js';
import { GH_ORIGIN, ghPr, makeConfig, makeCore, makeDeps } from './helpers.js';

const ghRemote = parseRemoteUrl(GH_ORIGIN)!;
const A = 'a'.repeat(40);
const M = 'm'.repeat(40);
const GH_REPO = 'https://api.github.com/repos/acme/widgets';
const PR_URL = 'https://github.com/acme/widgets/pull/42';
const NOW = Date.parse('2030-01-01T00:00:00.000Z');

const ok = (body: unknown): FetchResponse => ({ status: 200, headers: {}, body });
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const ghProvider = (fetchJson: FetchJson, now = () => NOW) =>
  makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now });

function ghRun(name: string, status: string, conclusion: string | null) {
  return { name, status, conclusion, html_url: `https://gh/${name}`, details_url: null };
}

function deliverApproved(core: ReturnType<typeof makeCore>, headSha = A): string {
  const t = core.createTask({ title: 'Ship', spec: 'spec', acceptanceCriteria: 'ac' });
  core.updateStatus(t.key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'worker-1' });
  const sub = core.submitResult(t.key, { summary: 'done', revision: { headSha, source: 'origin' } }).submission!;
  core.reviewApprove(t.key, null, null, { submissionId: sub.id, headSha });
  return t.key;
}

function suiteHost(opts: {
  pr?: Record<string, unknown>;
  runs?: unknown;
  statuses?: unknown;
  suites?: unknown;
  workflowRuns?: unknown | ((url: string) => FetchResponse | Promise<FetchResponse>);
  onMerge?: () => void;
  onSuiteCall?: (url: string) => void;
  onWorkflowRunsCall?: (url: string) => void;
}): FetchJson {
  const pr = opts.pr ?? ghPr({ head: { sha: A }, merge_commit_sha: M });
  return async (url, init) => {
    if (init.method === 'PUT' && url.endsWith('/merge')) { opts.onMerge?.(); return ok({ merged: true }); }
    if (url.includes('/pulls?head=')) return ok([pr]);
    if (url.includes('/pulls/42')) return ok(pr);
    if (url.includes('/check-runs')) return ok(opts.runs ?? { check_runs: [] });
    if (url.includes('/status')) return ok(opts.statuses ?? { statuses: [] });
    if (url.includes('/check-suites')) {
      opts.onSuiteCall?.(url);
      return ok(opts.suites ?? { check_suites: [] });
    }
    if (url.includes('/actions/runs')) {
      opts.onWorkflowRunsCall?.(url);
      if (typeof opts.workflowRuns === 'function') return opts.workflowRuns(url);
      if (opts.workflowRuns !== undefined) return ok(opts.workflowRuns);
    }
    throw new Error(`unrouted ${url}`);
  };
}

describe('GitHub check() sees a workflow check-suite that failed without a run', () => {
  it('startup_failure suite with no runs fails check() and bounces delivering task without merging', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson = suiteHost({
      runs: { check_runs: [] },
      suites: {
        check_suites: [{
          id: 1, status: 'completed', conclusion: 'startup_failure', latest_check_runs_count: 0,
          url: `${GH_REPO}/check-suites/1`,
          app: { slug: 'github-actions', name: 'GitHub Actions' },
        }],
      },
      onMerge: () => { merged = true; },
    });

    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'GitHub Actions (workflow)', url: null }] });
    expect(r.observed).toEqual([{ name: 'GitHub Actions (workflow)', state: 'failing', url: null, suite: true }]);

    await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, fetchJson, { now: () => NOW })).tick();
    const task = core.getTask(key);
    expect(merged).toBe(false);
    expect(task.status).toBe('queued');
    expect(task.delivery).toMatchObject({
      checksState: 'failing',
      failing: [{ name: 'GitHub Actions (workflow)', url: null }],
    });
    expect(task.delivery!.checks).toEqual([{ name: 'GitHub Actions (workflow)', url: null, state: 'failing' }]);
    expect(task.activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body))).toHaveLength(1);
  });

  it('failing suite alongside a passing run still fails (never green or auto-merged)', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson = suiteHost({
      runs: { check_runs: [ghRun('build', 'completed', 'success')] },
      suites: {
        check_suites: [
          { id: 1, status: 'completed', conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions', name: 'GitHub Actions' } },
          { id: 2, status: 'completed', conclusion: 'startup_failure', latest_check_runs_count: 0, html_url: 'https://github.com/acme/widgets/actions/runs/99', app: { slug: 'github-actions', name: 'GitHub Actions' } },
        ],
      },
      onMerge: () => { merged = true; },
    });

    await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, fetchJson, { now: () => NOW })).tick();
    expect(merged).toBe(false);
    expect(core.getTask(key).status).toBe('queued');
    expect(core.getTask(key).delivery!.failing).toEqual([
      { name: 'GitHub Actions (workflow)', url: 'https://github.com/acme/widgets/actions/runs/99' },
    ]);
  });

  it.each(['failure', 'timed_out', 'startup_failure'] as const)(
    'completed suite with conclusion %s fails; falls back to "workflow" when app name is absent',
    async (conclusion) => {
      const fetchJson = suiteHost({
        suites: {
          check_suites: [{ id: 1, status: 'completed', conclusion, latest_check_runs_count: 0, url: `${GH_REPO}/check-suites/1` }],
        },
      });
      const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
      expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'workflow (workflow)', url: null }] });
    },
  );

  it('pages /commits/<sha>/check-suites and catches a failing suite on page 2', async () => {
    const suiteUrls: string[] = [];
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'success')] });
      if (url.includes('/status')) return ok({ statuses: [] });
      if (url.includes('/check-suites')) {
        suiteUrls.push(url);
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        if (page === 1) return ok({ check_suites: range(100).map((i) => ({ id: i, status: 'completed', conclusion: 'success' })) });
        return ok({ check_suites: [{ id: 101, status: 'completed', conclusion: 'startup_failure', app: { name: 'GitHub Actions' } }] });
      }
      throw new Error(`unrouted ${url}`);
    };
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(suiteUrls.some((u) => u.includes('page=2'))).toBe(true);
    expect(r.checks.state).toBe('failing');
    expect(r.checks.failing).toEqual([{ name: 'GitHub Actions (workflow)', url: null }]);
  });

  it('only reads /check-suites when runs and statuses say passing or none (1 extra call when green, 0 when pending/failing/unknown)', async () => {
    const countSuites = async (runs: unknown, statuses: unknown = { statuses: [] }) => {
      let suiteCalls = 0;
      const fetchJson = suiteHost({ runs, statuses, onSuiteCall: () => { suiteCalls++; } });
      await ghProvider(fetchJson).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
      return suiteCalls;
    };

    expect(await countSuites({ check_runs: [ghRun('ci', 'completed', 'success')] })).toBe(1);
    expect(await countSuites({ check_runs: [] })).toBe(1);
    expect(await countSuites({ check_runs: [ghRun('ci', 'in_progress', null)] })).toBe(0);
    expect(await countSuites({ check_runs: [ghRun('ci', 'completed', 'failure')] })).toBe(0);
    expect(await countSuites({ check_runs: [ghRun('ci', 'completed', 'stale')] })).toBe(0);
    expect(await countSuites({ check_runs: [] }, {})).toBe(0); // malformed statuses -> already unknown
  });

  it('incomplete/malformed suite list or completed suite with unknown conclusion -> unknown (never merges or bounces)', async () => {
    const cases: Array<[string, FetchJson]> = [
      ['missing check_suites field', suiteHost({ runs: { check_runs: [ghRun('ci', 'completed', 'success')] }, suites: {} })],
      ['malformed suite entry without status', suiteHost({ runs: { check_runs: [ghRun('ci', 'completed', 'success')] }, suites: { check_suites: [{}] } })],
      ['duplicate suite id across pages', async (url) => {
        if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
        if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'success')] });
        if (url.includes('/status')) return ok({ statuses: [] });
        if (url.includes('/check-suites')) {
          const page = Number(new URL(url).searchParams.get('page') ?? '1');
          if (page === 1) return ok({ check_suites: range(100).map((i) => ({ id: i, status: 'completed', conclusion: 'success' })) });
          return ok({ check_suites: [{ id: 50, status: 'completed', conclusion: 'success' }] });
        }
        throw new Error(`unrouted ${url}`);
      }],
      ['short page contradicting total_count', suiteHost({
        runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
        suites: { total_count: 2, check_suites: [{ id: 1, status: 'completed', conclusion: 'success' }] },
      })],
      ['10 full pages of passing suites', async (url) => {
        if (url.includes('/pulls?head=')) return ok([ghPr({ head: { sha: A } })]);
        if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'success')] });
        if (url.includes('/status')) return ok({ statuses: [] });
        if (url.includes('/check-suites')) {
          const page = Number(new URL(url).searchParams.get('page') ?? '1');
          return ok({ check_suites: range(100).map((i) => ({ id: page * 1000 + i, status: 'completed', conclusion: 'success' })) });
        }
        throw new Error(`unrouted ${url}`);
      }],
      ['completed suite with null conclusion', suiteHost({
        runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
        suites: { check_suites: [{ id: 1, status: 'completed', conclusion: null }] },
      })],
      ['completed suite with stale conclusion', suiteHost({
        runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
        suites: { check_suites: [{ id: 1, status: 'completed', conclusion: 'stale' }] },
      })],
    ];

    // Completed suite with unknown conclusion (brand_new)
    cases.push(['completed suite with brand_new conclusion', suiteHost({
      runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
      suites: { check_suites: [{ id: 1, status: 'completed', conclusion: 'brand_new' }] },
    })]);

    for (const [, fetchJson] of cases) {
      const core = makeCore(GH_ORIGIN);
      const key = deliverApproved(core);
      let merged = false;
      const wrapped: FetchJson = async (u, init) => {
        if (init.method === 'PUT' && u.endsWith('/merge')) { merged = true; return ok({ merged: true }); }
        return fetchJson(u, init);
      };
      await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, wrapped, { now: () => NOW })).tick();
      expect(merged).toBe(false);
      expect(core.getTask(key).status).toBe('delivering');
      expect(core.getTask(key).delivery!.checksState).toBe('unknown');
      expect(core.getRetryBudget(key, 'delivery')?.attemptsUsed ?? 0).toBe(0);
    }
  });
});

describe('traps for GitHub check-suites in check()', () => {
  it('trap 1: idle app suites (queued forever, isIdleAppSuite) do not make an ordinary delivery red, pending or unknown', async () => {
    const oldTs = new Date(NOW - 60 * 60_000).toISOString();
    const fetchJson = suiteHost({
      runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
      suites: {
        check_suites: [
          { id: 1, status: 'completed', conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions', name: 'GitHub Actions' } },
          { id: 2, status: 'queued', conclusion: null, latest_check_runs_count: 0, created_at: oldTs, updated_at: oldTs, app: { slug: 'vercel', name: 'Vercel' } },
        ],
      },
    });
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(r.checks).toEqual({ state: 'passing', failing: [] });
  });

  it('trap 2: completed suite with success, neutral or skipped and no run changes nothing; empty suite list keeps today\'s result', async () => {
    for (const conclusion of ['success', 'neutral', 'skipped'] as const) {
      const noneRes = await ghProvider(suiteHost({
        runs: { check_runs: [] },
        suites: { check_suites: [{ id: 1, status: 'completed', conclusion, latest_check_runs_count: 0 }] },
      })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
      expect(noneRes.checks).toEqual({ state: 'none', failing: [] });

      const passRes = await ghProvider(suiteHost({
        runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
        suites: { check_suites: [{ id: 1, status: 'completed', conclusion, latest_check_runs_count: 0 }] },
      })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
      expect(passRes.checks).toEqual({ state: 'passing', failing: [] });
    }

    const emptyNone = await ghProvider(suiteHost({ runs: { check_runs: [] }, suites: { check_suites: [] } }))
      .check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(emptyNone.checks).toEqual({ state: 'none', failing: [] });

    const emptyPass = await ghProvider(suiteHost({ runs: { check_runs: [ghRun('ci', 'completed', 'success')] }, suites: { check_suites: [] } }))
      .check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(emptyPass.checks).toEqual({ state: 'passing', failing: [] });
  });

  it('trap 3: a suite that failed and was run again with success is not red', async () => {
    let rerun = false;
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls/42')) return ok(ghPr({ head: { sha: A } }));
      if (url.includes('/check-runs')) return ok({ check_runs: rerun ? [ghRun('ci', 'completed', 'success')] : [] });
      if (url.includes('/status')) return ok({ statuses: [] });
      if (url.includes('/check-suites')) {
        return ok({
          check_suites: [{
            id: 1,
            status: 'completed',
            conclusion: rerun ? 'success' : 'startup_failure',
            latest_check_runs_count: rerun ? 1 : 0,
            app: { slug: 'github-actions', name: 'GitHub Actions' },
          }],
        });
      }
      throw new Error(`unrouted ${url}`);
    };
    const p = ghProvider(fetchJson);
    expect((await p.check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false })).checks.state).toBe('failing');
    rerun = true;
    expect((await p.check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false })).checks).toEqual({ state: 'passing', failing: [] });

    // Also while being re-run (in_progress with stale failure conclusion from prior attempt): pending, not red
    const rerunning = await ghProvider(suiteHost({
      runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
      suites: { check_suites: [{ id: 1, status: 'in_progress', conclusion: 'failure', latest_check_runs_count: 1, app: { slug: 'github-actions', name: 'GitHub Actions' } }] },
    })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(rerunning.checks).toEqual({ state: 'pending', failing: [] });
  });

  it('trap 4: ciMode required ignores a failed suite outside requiredChecks (no bounce) while recording it in delivery.checks', async () => {
    const core = makeCore(GH_ORIGIN);
    core.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['build'] });
    const key = deliverApproved(core);
    const fetchJson = suiteHost({
      runs: { check_runs: [ghRun('build', 'completed', 'success')] },
      suites: {
        check_suites: [{
          id: 2, status: 'completed', conclusion: 'startup_failure', latest_check_runs_count: 0,
          html_url: 'https://github.com/acme/widgets/actions/runs/77',
          app: { slug: 'github-actions', name: 'GitHub Actions' },
        }],
      },
    });
    await new Watcher(makeConfig(), makeDeps(core, fetchJson, { now: () => NOW })).tick();
    const task = core.getTask(key);
    expect(task.status).toBe('delivering');
    expect(task.delivery).toMatchObject({ checksState: 'passing', ciMode: 'required', failing: [] });
    expect(task.delivery!.checks).toEqual([
      { name: 'build', url: 'https://gh/build', state: 'passing' },
      { name: 'GitHub Actions (workflow)', url: 'https://github.com/acme/widgets/actions/runs/77', state: 'failing' },
    ]);

    // Incomplete suite list under ciMode required -> unknown (never merges)
    const core2 = makeCore(GH_ORIGIN);
    core2.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['build'] });
    const key2 = deliverApproved(core2);
    await new Watcher(makeConfig(), makeDeps(core2, suiteHost({ runs: { check_runs: [ghRun('build', 'completed', 'success')] }, suites: {} }), { now: () => NOW })).tick();
    expect(core2.getTask(key2).delivery!.checksState).toBe('unknown');
  });

  it('trap 5: ciMode none takes no verdict from suites', async () => {
    const core = makeCore(GH_ORIGIN);
    core.updateWorkspace('default', { ciMode: 'none' });
    const key = deliverApproved(core);
    const fetchJson = suiteHost({
      runs: { check_runs: [] },
      suites: { check_suites: [{ id: 1, status: 'completed', conclusion: 'startup_failure', app: { name: 'GitHub Actions' } }] },
    });
    await new Watcher(makeConfig(), makeDeps(core, fetchJson, { now: () => NOW })).tick();
    const task = core.getTask(key);
    expect(task.status).toBe('delivering');
    expect(task.delivery).toMatchObject({ checksState: 'none', ciMode: 'none', failing: [] });
  });

  it('trap 6: merged PR still completes to done; post-merge reads merge commit suites and done task stops watching past window', async () => {
    const mergedPr = ghPr({ state: 'closed', merged: true, merged_at: '2030-01-01T00:00:00Z', head: { sha: A }, merge_commit_sha: M });

    // Pre-merge mode: failing suite on head still completes the task and never bounces
    const core1 = makeCore(GH_ORIGIN);
    const k1 = deliverApproved(core1);
    await new Watcher(makeConfig({ postMergeChecks: false }), makeDeps(core1, suiteHost({
      pr: mergedPr,
      suites: { check_suites: [{ id: 1, status: 'completed', conclusion: 'startup_failure', app: { name: 'GitHub Actions' } }] },
    }), { now: () => NOW })).tick();
    expect(core1.getTask(k1).status).toBe('done');
    expect(core1.getTask(k1).delivery!.checksState).toBe('failing');

    // Post-merge mode: incomplete merge-commit suites -> completes to done, polls inside window, stops past window
    const core2 = makeCore(GH_ORIGIN);
    const k2 = deliverApproved(core2);
    let clock = Date.now();
    let polls = 0;
    const suiteShas: string[] = [];
    const fetchPostMerge: FetchJson = async (url) => {
      if (url.includes('/pulls?head=') || url.includes('/pulls/42')) { polls++; return ok(url.includes('/pulls?') ? [mergedPr] : mergedPr); }
      if (url.includes('/check-runs')) return ok({ check_runs: [] });
      if (url.includes('/status')) return ok({ statuses: [] });
      if (url.includes('/check-suites')) { suiteShas.push(url); return ok({}); }
      throw new Error(`unrouted ${url}`);
    };
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core2, fetchPostMerge, { now: () => clock }));
    await w.tick();
    expect(core2.getTask(k2).status).toBe('done');
    expect(core2.getTask(k2).delivery!.checksState).toBe('unknown');
    expect(suiteShas.every((u) => u.includes(`/commits/${M}/check-suites`))).toBe(true);

    polls = 0;
    clock += POST_MERGE_CHECK_PUBLICATION_MS / 2;
    await w.tick();
    expect(polls).toBe(1);

    polls = 0;
    clock += POST_MERGE_CHECK_PUBLICATION_MS;
    await w.tick();
    expect(polls).toBe(0);
  });

  it('trap 7: non-completed github-actions suite counts as pending until completed with success; other apps waiting change nothing', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let done = false;
    let merged = false;
    const fetchJson: FetchJson = async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { merged = true; return ok({ merged: true }); }
      if (url.includes('/pulls?head=') || url.includes('/pulls/42')) {
        const pr = ghPr({ head: { sha: A } });
        return ok(url.includes('/pulls?') ? [pr] : pr);
      }
      if (url.includes('/check-runs')) {
        return ok({ check_runs: done ? [ghRun('lint', 'completed', 'success'), ghRun('test', 'completed', 'success')] : [ghRun('lint', 'completed', 'success')] });
      }
      if (url.includes('/status')) return ok({ statuses: [] });
      if (url.includes('/check-suites')) {
        return ok({
          check_suites: [
            { id: 1, status: 'completed', conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions', name: 'GitHub Actions' } },
            { id: 2, status: done ? 'completed' : 'queued', conclusion: done ? 'success' : null, latest_check_runs_count: done ? 1 : 0, created_at: new Date(NOW).toISOString(), app: { slug: 'github-actions', name: 'GitHub Actions' } },
          ],
        });
      }
      throw new Error(`unrouted ${url}`);
    };
    const w = new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, fetchJson, { now: () => NOW }));
    await w.tick();
    expect(merged).toBe(false);
    expect(core.getTask(key).status).toBe('delivering');
    expect(core.getTask(key).delivery!.checksState).toBe('pending');
    // Listed run gives no second line in delivery.checks
    expect(core.getTask(key).delivery!.checks).toEqual([{ name: 'lint', url: 'https://gh/lint', state: 'passing' }]);

    // Once that github-actions suite completes with success -> green and merges
    done = true;
    await w.tick();
    expect(core.getTask(key).delivery!.checksState).toBe('passing');
    expect(merged).toBe(true);

    // Other apps' waiting suites (even brand-new) change nothing
    const otherApp = await ghProvider(suiteHost({
      runs: { check_runs: [ghRun('lint', 'completed', 'success')] },
      suites: {
        check_suites: [
          { id: 1, status: 'completed', conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions', name: 'GitHub Actions' } },
          { id: 2, status: 'queued', conclusion: null, latest_check_runs_count: 0, created_at: new Date(NOW).toISOString(), app: { slug: 'other-ci', name: 'Other CI' } },
        ],
      },
    })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(otherApp.checks).toEqual({ state: 'passing', failing: [] });

    // A pending run already listed gives no second line and costs no /check-suites call
    let suiteCalls = 0;
    const withPendingRun = await ghProvider(suiteHost({
      runs: { check_runs: [ghRun('test', 'in_progress', null)] },
      suites: { check_suites: [{ id: 1, status: 'in_progress', conclusion: null, app: { slug: 'github-actions', name: 'GitHub Actions' } }] },
      onSuiteCall: () => { suiteCalls++; },
    })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(suiteCalls).toBe(0);
    expect(withPendingRun.checks).toEqual({ state: 'pending', failing: [] });
    expect(withPendingRun.observed).toEqual([{ name: 'test', url: 'https://gh/test', state: 'pending' }]);

    // ciMode required: required check green stays passing; ciMode none stays none
    const coreReq = makeCore(GH_ORIGIN);
    coreReq.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['lint'] });
    const kReq = deliverApproved(coreReq);
    const waitingHost = suiteHost({
      runs: { check_runs: [ghRun('lint', 'completed', 'success')] },
      suites: { check_suites: [{ id: 2, status: 'queued', conclusion: null, app: { slug: 'github-actions', name: 'GitHub Actions' } }] },
    });
    await new Watcher(makeConfig(), makeDeps(coreReq, waitingHost, { now: () => NOW })).tick();
    expect(coreReq.getTask(kReq).delivery).toMatchObject({ checksState: 'passing', ciMode: 'required', failing: [] });

    const coreNone = makeCore(GH_ORIGIN);
    coreNone.updateWorkspace('default', { ciMode: 'none' });
    const kNone = deliverApproved(coreNone);
    await new Watcher(makeConfig(), makeDeps(coreNone, waitingHost, { now: () => NOW })).tick();
    expect(coreNone.getTask(kNone).delivery).toMatchObject({ checksState: 'none', ciMode: 'none', failing: [] });

    // Merged PR still completes its task while the github-actions suite waits
    const coreMerged = makeCore(GH_ORIGIN);
    const kMerged = deliverApproved(coreMerged);
    const mergedPr = ghPr({ state: 'closed', merged: true, merged_at: '2030-01-01T00:00:00Z', head: { sha: A }, merge_commit_sha: M });
    await new Watcher(makeConfig({ postMergeChecks: false }), makeDeps(coreMerged, suiteHost({
      pr: mergedPr,
      runs: { check_runs: [] },
      suites: { check_suites: [{ id: 2, status: 'queued', conclusion: null, app: { slug: 'github-actions', name: 'GitHub Actions' } }] },
    }), { now: () => NOW })).tick();
    expect(coreMerged.getTask(kMerged).status).toBe('done');
    expect(coreMerged.getTask(kMerged).delivery!.checksState).toBe('unknown');
  });
});

describe('cancelled and action_required suites without a failing run', () => {
  it('cancelled suite replaced by a later green suite of the same workflow (created_at, or higher id when equal/missing) -> passing, merges once, 1 extra request, no repair', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merges = 0;
    const wfCalls: string[] = [];
    const fetchJson = suiteHost({
      runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
      suites: {
        check_suites: [
          { id: 10, status: 'completed', conclusion: 'cancelled', latest_check_runs_count: 0, created_at: '2030-01-01T00:00:00Z', app: { slug: 'github-actions', name: 'GitHub Actions' } },
          { id: 9, status: 'completed', conclusion: 'success', latest_check_runs_count: 1, created_at: '2030-01-01T00:01:00Z', app: { slug: 'github-actions', name: 'GitHub Actions' } },
        ],
      },
      workflowRuns: {
        total_count: 2,
        workflow_runs: [
          { id: 100, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
          { id: 101, check_suite_id: 9, workflow_id: 501, status: 'completed', conclusion: 'success' },
        ],
      },
      onMerge: () => { merges++; },
      onWorkflowRunsCall: (u) => { wfCalls.push(u); },
    });
    await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, fetchJson, { now: () => NOW })).tick();
    expect(merges).toBe(1);
    expect(wfCalls).toEqual([`${GH_REPO}/actions/runs?head_sha=${A}&per_page=100&page=1`]);
    expect(core.getTask(key).delivery!.checksState).toBe('passing');
    expect(core.getRetryBudget(key, 'delivery')?.attemptsUsed ?? 0).toBe(0);

    // Equal created_at: higher id replaces when same workflow_id
    let eqCalls = 0;
    const eqHigher = await ghProvider(suiteHost({
      runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
      suites: {
        check_suites: [
          { id: 10, status: 'completed', conclusion: 'cancelled', created_at: '2030-01-01T00:00:00Z', app: { slug: 'github-actions' } },
          { id: 11, status: 'completed', conclusion: 'skipped', created_at: '2030-01-01T00:00:00Z', app: { slug: 'github-actions' } },
        ],
      },
      workflowRuns: {
        workflow_runs: [
          { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
          { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'skipped' },
        ],
      },
      onWorkflowRunsCall: () => { eqCalls++; },
    })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(eqHigher.checks).toEqual({ state: 'passing', failing: [] });
    expect(eqCalls).toBe(1);

    // Missing created_at: higher id replaces (neutral counts too) when same workflow_id
    let missingCalls = 0;
    const missingHigher = await ghProvider(suiteHost({
      runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
      suites: {
        check_suites: [
          { id: 10, status: 'completed', conclusion: 'cancelled', app: { slug: 'github-actions' } },
          { id: 11, status: 'completed', conclusion: 'neutral', app: { slug: 'github-actions' } },
        ],
      },
      workflowRuns: {
        workflow_runs: [
          { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
          { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'neutral' },
        ],
      },
      onWorkflowRunsCall: () => { missingCalls++; },
    })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(missingHigher.checks).toEqual({ state: 'passing', failing: [] });
    expect(missingCalls).toBe(1);

    // Earlier green suite of the same workflow does NOT replace cancelled -> unknown, no extra request
    let earlierCalls = 0;
    const earlierGreen = await ghProvider(suiteHost({
      runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
      suites: {
        check_suites: [
          { id: 10, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:00:00Z', app: { slug: 'github-actions' } },
          { id: 11, status: 'completed', conclusion: 'cancelled', created_at: '2030-01-01T00:01:00Z', app: { slug: 'github-actions' } },
        ],
      },
      workflowRuns: {
        workflow_runs: [
          { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'success' },
          { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
        ],
      },
      onWorkflowRunsCall: () => { earlierCalls++; },
    })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(earlierGreen.checks).toEqual({ state: 'unknown', failing: [] });
    expect(earlierCalls).toBe(0);

    // Different app does NOT replace cancelled -> unknown, no extra request
    let otherAppCalls = 0;
    const otherApp = await ghProvider(suiteHost({
      runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
      suites: {
        check_suites: [
          { id: 10, status: 'completed', conclusion: 'cancelled', created_at: '2030-01-01T00:00:00Z', app: { slug: 'github-actions' } },
          { id: 11, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:01:00Z', app: { slug: 'other-app' } },
        ],
      },
      workflowRuns: {
        workflow_runs: [
          { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
          { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' },
        ],
      },
      onWorkflowRunsCall: () => { otherAppCalls++; },
    })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(otherApp.checks).toEqual({ state: 'unknown', failing: [] });
    expect(otherAppCalls).toBe(0);
  });

  it.each(['cancelled', 'action_required'] as const)(
    '%s suite alone -> unknown, never merges, never bounces or spends a repair',
    async (conclusion) => {
      const core = makeCore(GH_ORIGIN);
      const key = deliverApproved(core);
      let merged = false;
      const fetchJson = suiteHost({
        runs: { check_runs: [] },
        suites: {
          check_suites: [{ id: 1, status: 'completed', conclusion, latest_check_runs_count: 0, app: { slug: 'github-actions', name: 'GitHub Actions' } }],
        },
        onMerge: () => { merged = true; },
      });
      await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, fetchJson, { now: () => NOW })).tick();
      const task = core.getTask(key);
      expect(merged).toBe(false);
      expect(task.status).toBe('delivering');
      expect(task.delivery!.checksState).toBe('unknown');
      expect(task.activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body))).toHaveLength(0);
      expect(core.getRetryBudget(key, 'delivery')?.attemptsUsed ?? 0).toBe(0);
    },
  );

  it.each(['cancelled', 'action_required'] as const)(
    '%s suite beside a real startup_failure stays failing, and beside a waiting github-actions suite stays pending',
    async (conclusion) => {
      const withFail = await ghProvider(suiteHost({
        suites: {
          check_suites: [
            { id: 1, status: 'completed', conclusion, latest_check_runs_count: 0, app: { slug: 'github-actions', name: 'GitHub Actions' } },
            { id: 2, status: 'completed', conclusion: 'startup_failure', latest_check_runs_count: 0, app: { slug: 'github-actions', name: 'GitHub Actions' } },
          ],
        },
      })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
      expect(withFail.checks).toEqual({ state: 'failing', failing: [{ name: 'GitHub Actions (workflow)', url: null }] });

      const withWaiting = await ghProvider(suiteHost({
        suites: {
          check_suites: [
            { id: 1, status: 'completed', conclusion, latest_check_runs_count: 0, app: { slug: 'github-actions', name: 'GitHub Actions' } },
            { id: 2, status: 'queued', conclusion: null, latest_check_runs_count: 0, app: { slug: 'github-actions', name: 'GitHub Actions' } },
          ],
        },
      })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
      expect(withWaiting.checks).toEqual({ state: 'pending', failing: [] });
    },
  );

  it.each(['cancelled', 'action_required'] as const)(
    'merged PR with %s suite completes its task and the done task stops being watched past the publication window',
    async (conclusion) => {
      const core = makeCore(GH_ORIGIN);
      const key = deliverApproved(core);
      const mergedPr = ghPr({ state: 'closed', merged: true, merged_at: '2030-01-01T00:00:00Z', head: { sha: A }, merge_commit_sha: M });
      let clock = Date.now();
      let polls = 0;
      const fetchJson: FetchJson = async (url) => {
        if (url.includes('/pulls?head=') || url.includes('/pulls/42')) { polls++; return ok(url.includes('/pulls?') ? [mergedPr] : mergedPr); }
        if (url.includes('/check-runs')) return ok({ check_runs: [] });
        if (url.includes('/status')) return ok({ statuses: [] });
        if (url.includes('/check-suites')) return ok({ check_suites: [{ id: 1, status: 'completed', conclusion, latest_check_runs_count: 0, app: { slug: 'github-actions', name: 'GitHub Actions' } }] });
        throw new Error(`unrouted ${url}`);
      };
      const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson, { now: () => clock }));
      await w.tick();
      expect(core.getTask(key).status).toBe('done');
      expect(core.getTask(key).delivery!.checksState).toBe('unknown');

      polls = 0;
      clock += POST_MERGE_CHECK_PUBLICATION_MS + 60_000;
      await w.tick();
      expect(polls).toBe(0);
    },
  );

  it.each(['cancelled', 'action_required'] as const)(
    'a %s check RUN stays failing as today, and readDraftChecks keeps %s suites failed',
    async (conclusion) => {
      const runRes = await ghProvider(suiteHost({
        runs: { check_runs: [ghRun('ci', 'completed', conclusion)] },
      })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
      expect(runRes.checks.state).toBe('failing');

      const mark = '<!-- mark -->';
      const draftRes = await ghProvider(suiteHost({
        pr: ghPr({ draft: true, body: mark, head: { sha: A } }),
        suites: { check_suites: [{ id: 1, status: 'completed', conclusion, latest_check_runs_count: 0, app: { slug: 'github-actions', name: 'GitHub Actions' } }] },
      })).readDraftChecks!(ghRemote, '#42', mark, A);
      expect(draftRes.owned && !draftRes.headMismatch && draftRes.checks).toEqual([{ name: 'GitHub Actions', outcome: 'failed' }]);
    },
  );
});

describe('review follow-up fixes (PR #227)', () => {
  it('1. failing suite name cannot collide with a required check named after the app (or "workflow"); early draft keeps its names', async () => {
    for (const [reqName, app, expectedSuite] of [
      ['GitHub Actions', { slug: 'github-actions', name: 'GitHub Actions' }, 'GitHub Actions (workflow)'],
      ['GitHub Actions (workflow)', { slug: 'github-actions', name: 'GitHub Actions' }, 'GitHub Actions (workflow)'],
      ['workflow', null, 'workflow (workflow)'],
    ] as const) {
      const core = makeCore(GH_ORIGIN);
      core.updateWorkspace('default', { ciMode: 'required', requiredChecks: [reqName] });
      const key = deliverApproved(core);
      let merged = false;
      const fetchJson = suiteHost({
        runs: { check_runs: [ghRun(reqName, 'completed', 'success')] },
        suites: { check_suites: [{ id: 2, status: 'completed', conclusion: 'startup_failure', latest_check_runs_count: 0, app }] },
        onMerge: () => { merged = true; },
      });
      await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, fetchJson, { now: () => NOW })).tick();
      const task = core.getTask(key);
      expect(merged).toBe(true);
      expect(task.status).toBe('delivering');
      expect(task.delivery).toMatchObject({ checksState: 'passing', ciMode: 'required', failing: [] });
      expect(task.delivery!.checks).toEqual([
        { name: reqName, url: `https://gh/${reqName}`, state: 'passing' },
        { name: expectedSuite, url: null, state: 'failing' },
      ]);
      expect(task.delivery!.checks!.every((c) => !('suite' in c))).toBe(true);
      expect(core.getRetryBudget(key, 'delivery')?.attemptsUsed ?? 0).toBe(0);
    }

    // Early draft keeps bare app name / "workflow"
    const mark = '<!-- mark -->';
    const draftRes = await ghProvider(suiteHost({
      pr: ghPr({ draft: true, body: mark, head: { sha: A } }),
      suites: { check_suites: [{ id: 1, status: 'completed', conclusion: 'startup_failure', app: { slug: 'github-actions', name: 'GitHub Actions' } }, { id: 2, status: 'completed', conclusion: 'startup_failure' }] },
    })).readDraftChecks!(ghRemote, '#42', mark, A);
    expect(draftRes.owned && !draftRes.headMismatch && draftRes.checks).toEqual([
      { name: 'GitHub Actions', outcome: 'failed' },
      { name: 'workflow', outcome: 'failed' },
    ]);
  });

  it('2. merged PR keeps its merge (unknown + incomplete, no throw) if /check-suites fails; open PR still errors and does not merge', async () => {
    const mergedPr = ghPr({ state: 'closed', merged: true, merged_at: '2030-01-01T00:00:00Z', head: { sha: A }, merge_commit_sha: M });
    const suite403 = (pr: Record<string, unknown>, onMerge?: () => void): FetchJson => async (url, init) => {
      if (init.method === 'PUT' && url.endsWith('/merge')) { onMerge?.(); return ok({ merged: true }); }
      if (url.includes('/pulls?head=')) return ok([pr]);
      if (url.includes('/pulls/42')) return ok(pr);
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'success')] });
      if (url.includes('/status')) return ok({ statuses: [] });
      if (url.includes('/check-suites')) return { status: 403, headers: { 'x-ratelimit-remaining': '99' }, body: { message: 'Resource not accessible' } };
      throw new Error(`unrouted ${url}`);
    };

    const provMerged = await ghProvider(suite403(mergedPr)).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(provMerged.pr).toMatchObject({ id: '#42', state: 'merged' });
    expect(provMerged.checks).toEqual({ state: 'unknown', failing: [] });
    expect(provMerged.incomplete).toBe(true);

    const coreMerged = makeCore(GH_ORIGIN);
    const kMerged = deliverApproved(coreMerged);
    await new Watcher(makeConfig({ postMergeChecks: false }), makeDeps(coreMerged, suite403(mergedPr), { now: () => NOW })).tick();
    expect(coreMerged.getTask(kMerged).status).toBe('done');
    expect(coreMerged.getTask(kMerged).delivery!.checksState).toBe('unknown');

    // Open PR: /check-suites 403 still throws and records a check failure, never merges
    const openPr = ghPr({ head: { sha: A } });
    await expect(ghProvider(suite403(openPr)).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false })).rejects.toThrow(/403/);
    const coreOpen = makeCore(GH_ORIGIN);
    const kOpen = deliverApproved(coreOpen);
    let mergedOpen = false;
    await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(coreOpen, suite403(openPr, () => { mergedOpen = true; }), { now: () => NOW })).tick();
    expect(mergedOpen).toBe(false);
    expect(coreOpen.getTask(kOpen).status).toBe('delivering');
    expect(coreOpen.getTask(kOpen).submission?.lastObservation?.error).toMatch(/403/);
  });

  it('3. waiting GitHub Actions suite without slug (identified by name "GitHub Actions") still counts as pending; another slug does not', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson = suiteHost({
      runs: { check_runs: [ghRun('lint', 'completed', 'success')] },
      suites: {
        check_suites: [{ id: 2, status: 'queued', conclusion: null, latest_check_runs_count: 0, app: { id: 15368, name: 'GitHub Actions' } }],
      },
      onMerge: () => { merged = true; },
    });
    await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, fetchJson, { now: () => NOW })).tick();
    expect(merged).toBe(false);
    expect(core.getTask(key).delivery!.checksState).toBe('pending');

    // Explicit non-Actions slug is never treated as GitHub Actions even if name matches
    const impostor = await ghProvider(suiteHost({
      runs: { check_runs: [ghRun('lint', 'completed', 'success')] },
      suites: {
        check_suites: [{ id: 2, status: 'queued', conclusion: null, latest_check_runs_count: 0, app: { slug: 'third-party', name: 'GitHub Actions' } }],
      },
    })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(impostor.checks).toEqual({ state: 'passing', failing: [] });
  });

  it('4. waiting GitHub Actions suite on a merge commit counts as unknown (watched inside post-merge window, stopped outside it)', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    const mergedPr = ghPr({ state: 'closed', merged: true, merged_at: '2030-01-01T00:00:00Z', head: { sha: A }, merge_commit_sha: M });
    let clock = Date.now();
    let polls = 0;
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls?head=') || url.includes('/pulls/42')) { polls++; return ok(url.includes('/pulls?') ? [mergedPr] : mergedPr); }
      if (url.includes('/check-runs')) return ok({ check_runs: [] });
      if (url.includes('/status')) return ok({ statuses: [] });
      if (url.includes('/check-suites')) return ok({ check_suites: [{ id: 2, status: 'queued', conclusion: null, latest_check_runs_count: 0, app: { slug: 'github-actions', name: 'GitHub Actions' } }] });
      throw new Error(`unrouted ${url}`);
    };
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson, { now: () => clock }));
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');

    // Inside publication window (+30m): still polled
    polls = 0;
    clock += POST_MERGE_CHECK_PUBLICATION_MS / 2;
    await w.tick();
    expect(polls).toBe(1);

    // Outside publication window (+61m and +7 days): stops polling
    polls = 0;
    clock += POST_MERGE_CHECK_PUBLICATION_MS;
    await w.tick();
    expect(polls).toBe(0);

    clock += 7 * 24 * 60 * 60_000;
    await w.tick();
    expect(polls).toBe(0);
  });

  it('5. waiting GitHub Actions suite on a merged PR with no merge commit sha (postMergeChecks on) counts as unknown and stops watching after the window', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    const mergedNoSha = ghPr({ state: 'closed', merged: true, merged_at: '2030-01-01T00:00:00Z', head: { sha: A }, merge_commit_sha: null });
    let clock = Date.now();
    let polls = 0;
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls?head=') || url.includes('/pulls/42')) { polls++; return ok(url.includes('/pulls?') ? [mergedNoSha] : mergedNoSha); }
      if (url.includes('/check-runs')) return ok({ check_runs: [] });
      if (url.includes('/status')) return ok({ statuses: [] });
      if (url.includes('/check-suites')) return ok({ check_suites: [{ id: 2, status: 'queued', conclusion: null, latest_check_runs_count: 0, app: { slug: 'github-actions', name: 'GitHub Actions' } }] });
      throw new Error(`unrouted ${url}`);
    };
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson, { now: () => clock }));
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');

    polls = 0;
    clock += POST_MERGE_CHECK_PUBLICATION_MS + 60_000;
    await w.tick();
    expect(polls).toBe(0);
  });
});

describe('cancelled workflow replaced only by a later green run of the same workflow', () => {
  const twoActionsSuites = {
    check_suites: [
      { id: 10, status: 'completed', conclusion: 'cancelled', created_at: '2030-01-01T00:00:00Z', app: { slug: 'github-actions', name: 'GitHub Actions' } },
      { id: 11, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:01:00Z', app: { slug: 'github-actions', name: 'GitHub Actions' } },
    ],
  };

  it('another workflow green -> unknown, no merge, no repair, nothing sent back', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    let merged = false;
    let wfCalls = 0;
    const fetchJson = suiteHost({
      runs: { check_runs: [ghRun('docs', 'completed', 'success')] },
      suites: twoActionsSuites,
      workflowRuns: {
        total_count: 2,
        workflow_runs: [
          { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
          { id: 2, check_suite_id: 11, workflow_id: 502, status: 'completed', conclusion: 'success' },
        ],
      },
      onMerge: () => { merged = true; },
      onWorkflowRunsCall: () => { wfCalls++; },
    });
    await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, fetchJson, { now: () => NOW })).tick();
    const task = core.getTask(key);
    expect(wfCalls).toBe(1);
    expect(merged).toBe(false);
    expect(task.status).toBe('delivering');
    expect(task.delivery!.checksState).toBe('unknown');
    expect(task.activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body))).toHaveLength(0);
    expect(core.getRetryBudget(key, 'delivery')?.attemptsUsed ?? 0).toBe(0);
  });

  it('two cancelled suites, only one replaced by the same workflow -> unknown', async () => {
    const fetchJson = suiteHost({
      runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
      suites: {
        check_suites: [
          { id: 10, status: 'completed', conclusion: 'cancelled', created_at: '2030-01-01T00:00:00Z', app: { slug: 'github-actions' } },
          { id: 11, status: 'completed', conclusion: 'cancelled', created_at: '2030-01-01T00:00:30Z', app: { slug: 'github-actions' } },
          { id: 12, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:01:00Z', app: { slug: 'github-actions' } },
        ],
      },
      workflowRuns: {
        total_count: 3,
        workflow_runs: [
          { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
          { id: 2, check_suite_id: 11, workflow_id: 502, status: 'completed', conclusion: 'cancelled' },
          { id: 3, check_suite_id: 12, workflow_id: 501, status: 'completed', conclusion: 'success' },
        ],
      },
    });
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(r.checks).toEqual({ state: 'unknown', failing: [] });
    expect(r.incomplete).toBeUndefined();
  });

  it('workflow runs must confirm state: later run in progress, failure, or null conclusion, or cancelled run running again -> unknown, no merge', async () => {
    const cases: Array<[string, Array<Record<string, unknown>>]> = [
      ['later run in progress again', [
        { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
        { id: 2, check_suite_id: 11, workflow_id: 501, status: 'in_progress', conclusion: null },
      ]],
      ['later run has failure conclusion', [
        { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
        { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'failure' },
      ]],
      ['later run has null conclusion', [
        { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
        { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: null },
      ]],
      ['cancelled suite is running again', [
        { id: 1, check_suite_id: 10, workflow_id: 501, status: 'in_progress', conclusion: null },
        { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' },
      ]],
      ['cancelled suite has a second run still running', [
        { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
        { id: 3, check_suite_id: 10, workflow_id: 501, status: 'queued', conclusion: null },
        { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' },
      ]],
      ['later suite has a second run that failed', [
        { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
        { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' },
        { id: 3, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'failure' },
      ]],
    ];

    for (const [label, workflow_runs] of cases) {
      const core = makeCore(GH_ORIGIN);
      const key = deliverApproved(core);
      let merged = false;
      const fetchJson = suiteHost({
        runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
        suites: twoActionsSuites,
        workflowRuns: { total_count: workflow_runs.length, workflow_runs },
        onMerge: () => { merged = true; },
      });
      await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, fetchJson, { now: () => NOW })).tick();
      expect(merged, label).toBe(false);
      expect(core.getTask(key).status, label).toBe('delivering');
      expect(core.getTask(key).delivery!.checksState, label).toBe('unknown');
    }
  });

  it('403, 404, 500, incomplete list, missing check_suite_id, missing suite entry, and contradicting entries -> unknown, no throw', async () => {
    const cases: Array<[string, unknown | ((url: string) => FetchResponse)]> = [
      ['403 refused', () => ({ status: 403, headers: { 'x-ratelimit-remaining': '99' }, body: { message: 'Forbidden' } })],
      ['404 not found', () => ({ status: 404, headers: {}, body: { message: 'Not Found' } })],
      ['500 server error', () => ({ status: 500, headers: {}, body: { message: 'Internal Error' } })],
      ['missing workflow_runs field', {}],
      ['short page contradicting total_count', {
        total_count: 3,
        workflow_runs: [
          { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
          { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' },
        ],
      }],
      ['10 full pages (incomplete)', (url: string) => {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        return ok({
          workflow_runs: range(100).map((i) => ({
            id: page * 1000 + i,
            check_suite_id: page === 1 && i === 1 ? 10 : page === 1 && i === 2 ? 11 : page * 1000 + i,
            workflow_id: 501,
            status: 'completed',
            conclusion: page === 1 && i === 1 ? 'cancelled' : 'success',
          })),
        });
      }],
      ['missing check_suite_id', {
        workflow_runs: [
          { id: 1, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
          { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' },
        ],
      }],
      ['extra entry missing check_suite_id', {
        workflow_runs: [
          { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
          { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' },
          { id: 3, workflow_id: 999, status: 'completed', conclusion: 'success' },
        ],
      }],
      ['suite without a run in the list', {
        workflow_runs: [{ id: 1, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' }],
      }],
      ['contradicting workflow_id for one suite', {
        workflow_runs: [
          { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
          { id: 2, check_suite_id: 10, workflow_id: 502, status: 'completed', conclusion: 'cancelled' },
          { id: 3, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' },
        ],
      }],
    ];

    for (const [label, workflowRuns] of cases) {
      const fetchJson = suiteHost({
        runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
        suites: twoActionsSuites,
        workflowRuns,
      });
      const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
      expect(r.checks, label).toEqual({ state: 'unknown', failing: [] });
      expect(r.incomplete, label).toBeUndefined();
    }
  });

  it('pages /actions/runs via getPaged and matches workflow_id on page 2', async () => {
    const wfUrls: string[] = [];
    const fetchJson = suiteHost({
      runs: { check_runs: [ghRun('ci', 'completed', 'success')] },
      suites: twoActionsSuites,
      workflowRuns: (url) => {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        if (page === 1) {
          return ok({
            total_count: 101,
            workflow_runs: range(100).map((i) => ({
              id: i,
              check_suite_id: i === 1 ? 10 : 1000 + i,
              workflow_id: 501,
              status: 'completed',
              conclusion: i === 1 ? 'cancelled' : 'success',
            })),
          });
        }
        return ok({ total_count: 101, workflow_runs: [{ id: 101, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' }] });
      },
      onWorkflowRunsCall: (u) => { wfUrls.push(u); },
    });
    const r = await ghProvider(fetchJson).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
    expect(wfUrls).toEqual([
      `${GH_REPO}/actions/runs?head_sha=${A}&per_page=100&page=1`,
      `${GH_REPO}/actions/runs?head_sha=${A}&per_page=100&page=2`,
    ]);
    expect(r.checks).toEqual({ state: 'passing', failing: [] });
  });

  it('no extra request when there is no cancelled suite, another suite already settles the verdict, or the cancelled suite is of another app', async () => {
    const countWfCalls = async (suites: unknown, runs: unknown = { check_runs: [ghRun('ci', 'completed', 'success')] }) => {
      let wfCalls = 0;
      const r = await ghProvider(suiteHost({
        runs,
        suites,
        workflowRuns: {
          workflow_runs: [
            { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
            { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' },
          ],
        },
        onWorkflowRunsCall: () => { wfCalls++; },
      })).check(ghRemote, 'feature/x', PR_URL, { postMergeChecks: false });
      return { wfCalls, state: r.checks.state };
    };

    // No cancelled suite
    expect(await countWfCalls({ check_suites: [{ id: 11, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }] }))
      .toEqual({ wfCalls: 0, state: 'passing' });
    // Cancelled suite of another app (even with a later green suite of that same other app) -> unknown, no request
    expect(await countWfCalls({
      check_suites: [
        { id: 10, status: 'completed', conclusion: 'cancelled', created_at: '2030-01-01T00:00:00Z', app: { slug: 'other-ci' } },
        { id: 11, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:01:00Z', app: { slug: 'other-ci' } },
      ],
    })).toEqual({ wfCalls: 0, state: 'unknown' });
    // Another suite already makes it failing / pending / unknown -> no request
    expect(await countWfCalls({
      check_suites: [
        ...twoActionsSuites.check_suites,
        { id: 12, status: 'completed', conclusion: 'startup_failure', app: { slug: 'github-actions' } },
      ],
    })).toEqual({ wfCalls: 0, state: 'failing' });
    expect(await countWfCalls({
      check_suites: [
        ...twoActionsSuites.check_suites,
        { id: 12, status: 'queued', conclusion: null, app: { slug: 'github-actions' } },
      ],
    })).toEqual({ wfCalls: 0, state: 'pending' });
    expect(await countWfCalls({
      check_suites: [
        ...twoActionsSuites.check_suites,
        { id: 12, status: 'completed', conclusion: 'action_required', app: { slug: 'github-actions' } },
      ],
    })).toEqual({ wfCalls: 0, state: 'unknown' });
    // Two cancelled suites where the second has no later green suite -> no request
    expect(await countWfCalls({
      check_suites: [
        { id: 10, status: 'completed', conclusion: 'cancelled', created_at: '2030-01-01T00:00:00Z', app: { slug: 'github-actions' } },
        { id: 11, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:01:00Z', app: { slug: 'github-actions' } },
        { id: 12, status: 'completed', conclusion: 'cancelled', created_at: '2030-01-01T00:02:00Z', app: { slug: 'github-actions' } },
      ],
    })).toEqual({ wfCalls: 0, state: 'unknown' });
  });

  it('ciMode required with green required names and an unreadable /actions/runs list stays passing and merges', async () => {
    const core = makeCore(GH_ORIGIN);
    core.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['build'] });
    const key = deliverApproved(core);
    let merged = false;
    const fetchJson = suiteHost({
      runs: { check_runs: [ghRun('build', 'completed', 'success')] },
      suites: twoActionsSuites,
      workflowRuns: () => ({ status: 403, headers: { 'x-ratelimit-remaining': '99' }, body: { message: 'Forbidden' } }),
      onMerge: () => { merged = true; },
    });
    await new Watcher(makeConfig({ mergePullRequests: true }), makeDeps(core, fetchJson, { now: () => NOW })).tick();
    expect(merged).toBe(true);
    expect(core.getTask(key).delivery).toMatchObject({ checksState: 'passing', ciMode: 'required', failing: [] });
  });

  it('merged PR with a cancelled suite is unknown without asking /actions/runs; its task completes and is let go after the window', async () => {
    const core = makeCore(GH_ORIGIN);
    const key = deliverApproved(core);
    const mergedPr = ghPr({ state: 'closed', merged: true, merged_at: '2030-01-01T00:00:00Z', head: { sha: A }, merge_commit_sha: M });
    let clock = Date.now();
    let polls = 0;
    let wfCalls = 0;
    const fetchJson: FetchJson = async (url) => {
      if (url.includes('/pulls?head=') || url.includes('/pulls/42')) { polls++; return ok(url.includes('/pulls?') ? [mergedPr] : mergedPr); }
      if (url.includes('/check-runs')) return ok({ check_runs: [ghRun('ci', 'completed', 'success')] });
      if (url.includes('/status')) return ok({ statuses: [] });
      if (url.includes('/check-suites')) return ok(twoActionsSuites);
      if (url.includes('/actions/runs')) {
        wfCalls++;
        return ok({
          total_count: 2,
          workflow_runs: [
            { id: 1, check_suite_id: 10, workflow_id: 501, status: 'completed', conclusion: 'cancelled' },
            { id: 2, check_suite_id: 11, workflow_id: 501, status: 'completed', conclusion: 'success' },
          ],
        });
      }
      throw new Error(`unrouted ${url}`);
    };
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson, { now: () => clock }));
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');
    expect(wfCalls).toBe(0);

    polls = 0;
    clock += POST_MERGE_CHECK_PUBLICATION_MS + 60_000;
    await w.tick();
    expect(polls).toBe(0);
    expect(wfCalls).toBe(0);
  });
});
