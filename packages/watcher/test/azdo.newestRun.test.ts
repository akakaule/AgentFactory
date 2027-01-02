import { describe, it, expect } from 'vitest';
import { isFailureMarker, parseRemoteUrl } from '@agentfactory/core';
import { makeAzdoProvider, latestAdoPrStatuses, combineAdoMergeCommitChecks, observedAdoMergeCommitChecks } from '../src/providers/azdo.js';
import { Watcher } from '../src/watcher.js';
import type { FetchJson } from '../src/types.js';
import { ADO_ORIGIN, deliverTask, fakeFetch, makeConfig, makeCore, makeDeps } from './helpers.js';

const adoRemote = parseRemoteUrl(ADO_ORIGIN)!;
const PR7 = 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7';
const buildUrl = (id: number) => `https://dev.azure.com/acme/Widgets/_build/results?buildId=${id}`;
const adoPr = (over: Partial<Record<string, unknown>> = {}) => ({
  pullRequestId: 7, status: 'active', description: '',
  lastMergeSourceCommit: { commitId: 'srcsha' }, lastMergeCommit: { commitId: 'mrgsha' },
  targetRefName: 'refs/heads/main', repository: { id: 'repo-guid', project: { id: 'proj-guid' } },
  ...over,
});

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

async function checkPrStatuses(statuses: unknown[]) {
  const fetchJson = fakeFetch([
    ['/pullrequests/7?api-version', { body: adoPr() }],
    ['/pullRequests/7/statuses', { body: { value: statuses } }],
    ['/_apis/policy/evaluations?', { body: { value: [] } }],
  ]);
  const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
  return p.check(adoRemote, 'feature/x', PR7, { postMergeChecks: false });
}

async function checkMergeBuilds(builds: unknown[], statuses: unknown[] = []) {
  const fetchJson = fakeFetch([
    ['/pullrequests/7?api-version', { body: adoPr({ status: 'completed' }) }],
    ['/commits/mrgsha/statuses', { body: { value: statuses } }],
    ['/_apis/build/builds?', { body: { value: builds } }],
  ]);
  const p = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
  return p.check(adoRemote, 'feature/x', PR7, { postMergeChecks: true });
}

const build = (over: Record<string, unknown>) => ({
  id: 100, status: 'completed', result: 'succeeded', sourceVersion: 'mrgsha',
  definition: { id: 10, name: 'CI' }, ...over,
});

describe('azdo PR statuses: newest build id wins per (genre, name)', () => {
  it('run 200 red, then run 100 green late: failing', async () => {
    const r = await checkPrStatuses([
      { id: 1, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(200) },
      { id: 2, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(100) },
    ]);
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'Build', url: buildUrl(200) }] });
    expect(r.observed).toEqual([{ name: 'Build', url: buildUrl(200), state: 'failing' }]);
  });

  it('run 200 green, then run 100 red late: passing', async () => {
    const r = await checkPrStatuses([
      { id: 1, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(200) },
      { id: 2, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(100) },
    ]);
    expect(r.checks).toEqual({ state: 'passing', failing: [] });
    expect(r.observed).toEqual([{ name: 'Build', url: buildUrl(200), state: 'passing' }]);
  });

  it('same build posts pending, then green: passing', async () => {
    const r = await checkPrStatuses([
      { id: 1, iterationId: 1, state: 'pending', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(200) },
      { id: 2, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(200) },
    ]);
    expect(r.checks).toEqual({ state: 'passing', failing: [] });
    expect(r.observed).toEqual([{ name: 'Build', url: buildUrl(200), state: 'passing' }]);
  });

  it('three statuses with one without a build id between them give the same result in every order', () => {
    const s200 = { id: 1, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(200) };
    const noBuild = { id: 2, iterationId: 1, state: 'pending', context: { genre: 'ci', name: 'Build' }, targetUrl: null };
    const s100 = { id: 3, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(100) };
    for (const order of permutations([s200, noBuild, s100])) {
      expect(latestAdoPrStatuses(order)).toEqual([noBuild]);
    }
    const earlierNoBuild = { ...noBuild, id: 0 };
    for (const order of permutations([s200, earlierNoBuild, s100])) {
      expect(latestAdoPrStatuses(order)).toEqual([s200]);
    }
  });

  it('a newer iteration still wins over a higher build id on an earlier iteration', async () => {
    const r = await checkPrStatuses([
      { id: 1, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(500) },
      { id: 2, iterationId: 2, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(100) },
    ]);
    expect(r.checks).toEqual({ state: 'passing', failing: [] });
  });

  it('compares build ids numerically (100 > 99) within the same place for web and vstfs forms', async () => {
    const web = await checkPrStatuses([
      { id: 1, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: `${buildUrl(100)}&view=results` },
      { id: 2, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: `${buildUrl(99)}#step` },
    ]);
    expect(web.checks.state).toBe('failing');
    expect(web.checks.failing[0]!.url).toBe(`${buildUrl(100)}&view=results`);

    const vstfs = await checkPrStatuses([
      { id: 1, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: 'vstfs:///Build/Build/100' },
      { id: 2, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: 'vstfs:///Build/Build/99#step' },
    ]);
    expect(vstfs.checks.state).toBe('failing');
    expect(vstfs.checks.failing[0]!.url).toBe('vstfs:///Build/Build/100');
  });

  it('does not compare build ids across different hosts or Azure organisations, in both CI modes', async () => {
    const externalUrl = 'https://ci.example/_build/results?buildId=900';
    const otherOrgUrl = 'https://dev.azure.com/otherorg/Widgets/_build/results?buildId=900';

    const poll = async (statuses: unknown[], ciMode: 'legacy' | 'required') => {
      const core = makeCore(ADO_ORIGIN);
      core.updateWorkspace('default', ciMode === 'required' ? { ciMode: 'required', requiredChecks: ['Build'] } : { ciMode: 'legacy' });
      const key = deliverTask(core);
      const pr = adoPr();
      const fetch: FetchJson = async (url) => {
        const body = url.includes('/pullrequests?searchCriteria') ? { value: [pr] }
          : url.includes('/pullrequests/7?') ? pr
          : url.includes('/pullRequests/7/statuses') ? { value: statuses }
          : url.includes('/policy/evaluations') ? { value: [] }
          : url.includes('/timeline') ? { records: [] }
          : url.includes('/repositories/widgets?') ? { defaultBranch: 'refs/heads/main' }
          : null;
        if (body === null) throw new Error(`unrouted ${url}`);
        return { status: 200, headers: {}, body };
      };
      await new Watcher(makeConfig(), makeDeps(core, fetch, { resolveOrigin: () => ADO_ORIGIN })).tick();
      return core.getTask(key);
    };

    for (const otherUrl of [externalUrl, otherOrgUrl]) {
      for (const mode of ['legacy', 'required'] as const) {
        const ownRed = await poll([
          { id: 1, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: otherUrl },
          { id: 2, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(100) },
        ], mode);
        expect(ownRed.status).toBe('queued');
        expect(ownRed.delivery!.checksState).toBe('failing');
        expect(ownRed.activity.some((a) => a.type === 'comment' && isFailureMarker(a.body))).toBe(true);

        const ownGreen = await poll([
          { id: 1, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: otherUrl },
          { id: 2, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(100) },
        ], mode);
        expect(ownGreen.status).toBe('delivering');
        expect(ownGreen.delivery!.checksState).toBe('passing');
        expect(ownGreen.activity.some((a) => a.type === 'comment' && isFailureMarker(a.body))).toBe(false);
      }
    }
  });

  it('two places each with an old and a new build give the same result in every list order', () => {
    const placeA = (id: number) => `https://dev.azure.com/acme/Widgets/_build/results?buildId=${id}`;
    const placeB = (id: number) => `https://dev.azure.com/otherorg/Widgets/_build/results?buildId=${id}`;
    const bNew = { id: 1, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: placeB(600) };
    const aNew = { id: 2, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: placeA(200) };
    const bOld = { id: 3, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: placeB(500) };
    const aOld = { id: 4, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: placeA(100) };
    for (const order of permutations([aNew, bNew, bOld, aOld])) {
      expect(latestAdoPrStatuses(order)).toEqual([aNew]);
    }
  });

  it('treats the same place written with different upper and lower case as one place', async () => {
    const r = await checkPrStatuses([
      { id: 1, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: 'HTTPS://DEV.AZURE.COM/ACME/WIDGETS/_build/results?buildId=200' },
      { id: 2, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: 'https://dev.azure.com/acme/widgets/_build/results?buildId=100' },
    ]);
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'Build', url: 'HTTPS://DEV.AZURE.COM/ACME/WIDGETS/_build/results?buildId=200' }] });

    const vstfsVsWeb = await checkPrStatuses([
      { id: 1, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: 'vstfs:///Build/Build/900' },
      { id: 2, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(100) },
    ]);
    expect(vstfsVsWeb.checks).toEqual({ state: 'failing', failing: [{ name: 'Build', url: buildUrl(100) }] });
  });

  it('non-build links (?buildId=900abc, ?buildId=100def, or another site page) fall back to newest status', async () => {
    const malformed = await checkPrStatuses([
      { id: 1, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: 'https://dev.azure.com/acme/Widgets/_build/results?buildId=900abc' },
      { id: 2, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: 'https://dev.azure.com/acme/Widgets/_build/results?buildId=100def' },
    ]);
    expect(malformed.checks.state).toBe('failing');

    const otherSite = await checkPrStatuses([
      { id: 1, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: 'https://ci.example/status?buildId=900' },
      { id: 2, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: 'https://ci.example/status?buildId=100' },
    ]);
    expect(otherSite.checks.state).toBe('failing');
  });
});

describe('azdo merge commit: newest build id per definition and parameters', () => {
  it('old red + new green of one definition: passing and creates no follow-up task', async () => {
    const builds = [
      build({ id: 100, result: 'failed', reason: 'individualCI' }),
      build({ id: 200, result: 'succeeded', reason: 'manual' }),
    ];
    const r = await checkMergeBuilds(builds);
    expect(r.checks).toEqual({ state: 'passing', failing: [] });
    expect(r.observed).toEqual([{ name: 'CI', url: buildUrl(200), state: 'passing' }]);

    const core = makeCore(ADO_ORIGIN);
    const key = deliverTask(core);
    const completed = adoPr({ status: 'completed' });
    const fetch: FetchJson = async (url) => {
      const body = url.includes('/pullrequests?searchCriteria') ? { value: [completed] }
        : url.includes('/pullrequests/7?') ? completed
        : url.includes('/commits/mrgsha/statuses') ? { value: [] }
        : url.includes('/_apis/build/builds?') ? { value: builds }
        : url.includes('/repositories/widgets?') ? { defaultBranch: 'refs/heads/main' }
        : null;
      if (body === null) throw new Error(`unrouted ${url}`);
      return { status: 200, headers: {}, body };
    };
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetch, { resolveOrigin: () => ADO_ORIGIN }));
    await w.tick();
    await w.tick();
    const task = core.getTask(key);
    expect(task.status).toBe('done');
    expect(task.delivery!.checksState).toBe('passing');
    expect(task.dependents).toEqual([]);
  });

  it('old green + new red: failing', async () => {
    const r = await checkMergeBuilds([build({ id: 100, result: 'succeeded' }), build({ id: 200, result: 'failed' })]);
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'CI', url: buildUrl(200) }] });
    expect(r.observed).toEqual([{ name: 'CI', url: buildUrl(200), state: 'failing' }]);
  });

  it('old red + new one running: pending', async () => {
    const r = await checkMergeBuilds([build({ id: 100, result: 'failed' }), build({ id: 200, status: 'inProgress', result: null })]);
    expect(r.checks).toEqual({ state: 'pending', failing: [] });
    expect(r.observed).toEqual([{ name: 'CI', url: buildUrl(200), state: 'pending' }]);
  });

  it('two definitions, one red: failing', async () => {
    const r = await checkMergeBuilds([
      build({ id: 100, result: 'succeeded', definition: { id: 1, name: 'Build' } }),
      build({ id: 200, result: 'failed', definition: { id: 2, name: 'Test' } }),
    ]);
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'Test', url: buildUrl(200) }] });
  });

  it('builds without a definition id each count for themselves', async () => {
    const r = await checkMergeBuilds([
      build({ id: 100, result: 'failed', definition: { name: 'CI' } }),
      build({ id: 200, result: 'succeeded', definition: { name: 'CI' } }),
    ]);
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'CI', url: buildUrl(100) }] });
    expect(r.observed).toHaveLength(2);
  });

  it('other parameters or templateParameters do not replace an earlier run; same parameters in another key order do', async () => {
    const diffParams = await checkMergeBuilds([
      build({ id: 100, result: 'failed', parameters: '{"skipTests":"false"}' }),
      build({ id: 200, result: 'succeeded', parameters: '{"skipTests":"true"}' }),
    ]);
    expect(diffParams.checks.state).toBe('failing');
    expect(diffParams.observed).toHaveLength(2);

    const diffTemplate = await checkMergeBuilds([
      build({ id: 100, result: 'failed', templateParameters: { skipTests: false } }),
      build({ id: 200, result: 'succeeded', templateParameters: { skipTests: true } }),
    ]);
    expect(diffTemplate.checks.state).toBe('failing');
    expect(diffTemplate.observed).toHaveLength(2);

    const sameParamsDifferentOrder = await checkMergeBuilds([
      build({ id: 100, result: 'failed', parameters: '{"b":"2","a":"1"}', templateParameters: { y: 2, x: 1 } }),
      build({ id: 200, result: 'succeeded', parameters: '{"a":"1","b":"2"}', templateParameters: { x: 1, y: 2 } }),
    ]);
    expect(sameParamsDifferentOrder.checks.state).toBe('passing');
    expect(sameParamsDifferentOrder.observed).toHaveLength(1);
  });

  it('a newer build of another commit changes nothing', async () => {
    const r = await checkMergeBuilds([
      build({ id: 100, result: 'failed', sourceVersion: 'mrgsha' }),
      build({ id: 200, result: 'succeeded', sourceVersion: 'othersha' }),
    ]);
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'CI', url: buildUrl(100) }] });
  });

  it('compares build ids as numbers (99 and 100) regardless of list order', () => {
    const oldRed = build({ id: 99, result: 'failed' });
    const newGreen = build({ id: 100, result: 'succeeded' });
    expect(combineAdoMergeCommitChecks([], [oldRed, newGreen], 'mrgsha', buildUrl)).toEqual({ state: 'passing', failing: [] });
    expect(combineAdoMergeCommitChecks([], [newGreen, oldRed], 'mrgsha', buildUrl)).toEqual({ state: 'passing', failing: [] });
    expect(observedAdoMergeCommitChecks([], [newGreen, oldRed], 'mrgsha', buildUrl)).toEqual([{ name: 'CI', url: buildUrl(100), state: 'passing' }]);
  });

  it('newest build cancelled: failing', async () => {
    const r = await checkMergeBuilds([
      build({ id: 100, result: 'succeeded' }),
      build({ id: 200, result: 'canceled' }),
    ]);
    expect(r.checks).toEqual({ state: 'failing', failing: [{ name: 'CI', url: buildUrl(200) }] });
    expect(r.observed).toEqual([{ name: 'CI', url: buildUrl(200), state: 'failing' }]);
  });
});

describe('ciMode required gives the same answers', () => {
  it('pre-merge: run 200 red + late run 100 green bounces; run 200 green + late run 100 red passes', async () => {
    const runPoll = async (statuses: unknown[]) => {
      const core = makeCore(ADO_ORIGIN);
      core.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['Build'] });
      const key = deliverTask(core);
      const pr = adoPr();
      const fetch: FetchJson = async (url) => {
        const body = url.includes('/pullrequests?searchCriteria') ? { value: [pr] }
          : url.includes('/pullrequests/7?') ? pr
          : url.includes('/pullRequests/7/statuses') ? { value: statuses }
          : url.includes('/policy/evaluations') ? { value: [] }
          : url.includes('/timeline') ? { records: [] }
          : url.includes('/repositories/widgets?') ? { defaultBranch: 'refs/heads/main' }
          : null;
        if (body === null) throw new Error(`unrouted ${url}`);
        return { status: 200, headers: {}, body };
      };
      await new Watcher(makeConfig(), makeDeps(core, fetch, { resolveOrigin: () => ADO_ORIGIN })).tick();
      return core.getTask(key);
    };

    const redNew = await runPoll([
      { id: 1, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(200) },
      { id: 2, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(100) },
    ]);
    expect(redNew.status).toBe('queued');
    expect(redNew.activity.some((a) => a.type === 'comment' && isFailureMarker(a.body))).toBe(true);

    const greenNew = await runPoll([
      { id: 1, iterationId: 1, state: 'succeeded', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(200) },
      { id: 2, iterationId: 1, state: 'failed', context: { genre: 'ci', name: 'Build' }, targetUrl: buildUrl(100) },
    ]);
    expect(greenNew.status).toBe('delivering');
    expect(greenNew.delivery!.checksState).toBe('passing');
  });

  it('post-merge: old red + new green passes with no follow-up; old red + new running is pending; different params still fails', async () => {
    const runMerged = async (builds: unknown[]) => {
      const core = makeCore(ADO_ORIGIN);
      core.updateWorkspace('default', { ciMode: 'required', requiredChecks: ['CI'] });
      const key = deliverTask(core);
      const completed = adoPr({ status: 'completed' });
      const fetch: FetchJson = async (url) => {
        const body = url.includes('/pullrequests?searchCriteria') ? { value: [completed] }
          : url.includes('/pullrequests/7?') ? completed
          : url.includes('/commits/mrgsha/statuses') ? { value: [] }
          : url.includes('/_apis/build/builds?') ? { value: builds }
          : url.includes('/timeline') ? { records: [] }
          : url.includes('/repositories/widgets?') ? { defaultBranch: 'refs/heads/main' }
          : null;
        if (body === null) throw new Error(`unrouted ${url}`);
        return { status: 200, headers: {}, body };
      };
      const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetch, { resolveOrigin: () => ADO_ORIGIN }));
      await w.tick();
      await w.tick();
      return core.getTask(key);
    };

    const green = await runMerged([build({ id: 100, result: 'failed' }), build({ id: 200, result: 'succeeded' })]);
    expect(green.delivery!.checksState).toBe('passing');
    expect(green.dependents).toEqual([]);

    const pending = await runMerged([build({ id: 100, result: 'failed' }), build({ id: 200, status: 'inProgress', result: null })]);
    expect(pending.delivery!.checksState).toBe('pending');
    expect(pending.dependents).toEqual([]);

    const diffParams = await runMerged([
      build({ id: 100, result: 'failed', parameters: '{"skipTests":"false"}' }),
      build({ id: 200, result: 'succeeded', parameters: '{"skipTests":"true"}' }),
    ]);
    expect(diffParams.delivery!.checksState).toBe('failing');
    expect(diffParams.dependents).toHaveLength(1);
  });
});
