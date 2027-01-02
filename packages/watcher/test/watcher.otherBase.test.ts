import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { createHttpCore, openCore, type Core } from '@agentfactory/core';
import { buildApp } from '../../web/server/app.js';
import { Watcher } from '../src/watcher.js';
import type { FetchJson, FetchResponse, WatcherCore } from '../src/types.js';
import { ADO_ORIGIN, GH_ORIGIN, ghPr, makeConfig, makeCore, makeDeps } from './helpers.js';

const HEAD = '1'.repeat(40);
const HEAD_2 = '2'.repeat(40);
const MERGE = 'a'.repeat(40);

type Provider = 'github' | 'azdo';
type Backend = 'database' | 'HTTP board';
interface Pr { n: number; state: 'open' | 'merged' | 'closed'; into: string; head?: string; mergedAt?: string; red?: boolean; conflict?: boolean }

const ref = (p: Provider, n: number): string => (p === 'github' ? `#${n}` : `!${n}`);
const prUrl = (p: Provider, n: number): string => (p === 'github'
  ? `https://github.com/acme/widgets/pull/${n}` : `https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/${n}`);

/** A host whose default branch is `main`, listing `prs` newest first, every check green. */
function host(p: Provider, prs: Pr[]) {
  const state = { prs, builds: [] as unknown[], writes: [] as string[], reads: [] as string[], runs: [{ name: 'build', status: 'completed', conclusion: 'success', html_url: null, details_url: null }] as unknown[] };
  const render = (pr: Pr): unknown => (p === 'github'
    ? ghPr({ number: pr.n, html_url: prUrl(p, pr.n), state: pr.state === 'open' ? 'open' : 'closed', merged: pr.state === 'merged',
      ...(pr.conflict ? { mergeable: false } : {}),
      merged_at: pr.state === 'merged' ? (pr.mergedAt ?? new Date().toISOString()) : null, head: { sha: pr.head ?? HEAD },
      merge_commit_sha: pr.state === 'merged' ? MERGE : null, base: { ref: pr.into, repo: { default_branch: 'main' } } })
    : { pullRequestId: pr.n, status: { open: 'active', merged: 'completed', closed: 'abandoned' }[pr.state], mergeStatus: pr.conflict ? 'conflicts' : 'succeeded', targetRefName: `refs/heads/${pr.into}`,
      lastMergeSourceCommit: { commitId: pr.head ?? HEAD }, lastMergeCommit: pr.state === 'merged' ? { commitId: MERGE } : null,
      ...(pr.state === 'merged' ? { closedDate: pr.mergedAt ?? new Date().toISOString() } : {}), repository: { id: 'repo-guid', project: { id: 'proj-guid' } } });
  const fetchJson = (async (url, init): Promise<FetchResponse> => {
    const ok = (body: unknown, status = 200): FetchResponse => ({ status, headers: {}, body });
    const method = init.method ?? 'GET';
    if (method !== 'GET' && method !== 'PATCH') state.writes.push(`${method} ${url}`);
    if (method === 'GET') state.reads.push(url);
    if (method === 'PATCH') return ok({});
    if (method === 'PUT') {
      state.prs.find((pr) => url.endsWith(`/pulls/${pr.n}/merge`))!.state = 'merged';
      return ok({ merged: true, sha: MERGE });
    }
    if (method === 'POST') {
      const sent = JSON.parse(init.body!) as { base?: string; targetRefName?: string };
      const pr: Pr = { n: 90 + state.writes.length, state: 'open', into: (sent.base ?? sent.targetRefName!).replace('refs/heads/', '') };
      state.prs.push(pr);
      return ok(render(pr), 201);
    }
    const one = (p === 'github' ? /\/pulls\/(\d+)$/ : /\/pullrequests\/(\d+)\?/).exec(url);
    if (one) return ok(render(state.prs.find((pr) => pr.n === Number(one[1]))!));
    const list = [...state.prs].reverse().slice(0, 10).map(render);
    if (url.includes('/pulls?head=')) return ok(list);
    if (url.includes('/pullrequests?searchCriteria')) return ok({ value: list });
    if (url.includes('/check-runs')) return ok({ check_runs: state.prs.some((pr) => pr.red) ? [{ name: 'build', status: 'completed', conclusion: 'failure', html_url: null, details_url: null }] : state.runs });
    if (url.includes('/check-suites')) return ok({ check_suites: [] });
    if (url.includes('/statuses')) return ok({ value: [{ state: state.prs.some((pr) => pr.red) ? 'failed' : 'succeeded', context: { name: 'Build' } }] });
    if (url.includes('/status')) return ok({ statuses: [] });
    if (url.includes('/build/builds')) return ok({ value: state.builds });
    if (url.includes('/policy/evaluations')) return ok({ value: [] });
    return ok({ default_branch: 'main', defaultBranch: 'refs/heads/main' });
  }) as FetchJson;
  return { state, fetchJson };
}

const originOf = (p: Provider): string => (p === 'github' ? GH_ORIGIN : ADO_ORIGIN);

/** The core the watcher talks to: the database itself, or the board over HTTP. */
function backendFor(core: Core, backend: Backend): WatcherCore {
  if (backend === 'database') return core;
  const app = buildApp(core, { auth: { mode: 'token' } });
  const token = core.createApiToken({ label: 'watcher', isService: true, isSupervisor: true }).token;
  return createHttpCore('http://board', token, {
    fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
  }) as unknown as WatcherCore;
}

function approved(p: Provider, links?: number[], core: Core = makeCore(originOf(p))): { core: Core; key: string } {
  const { key } = core.createTask({ title: 'Ship widget', spec: 'spec', acceptanceCriteria: 'ac' });
  core.updateStatus(key, 'queued', 'human');
  approve(core, key, handIn(p, core, key, HEAD, links));
  return { core, key };
}
function handIn(p: Provider, core: Core, key: string, headSha: string, links: number[] = []): { submissionId: number; headSha: string } {
  core.claimNextTask({ claimedBy: 'worker' });
  const sub = core.submitResult(key, { summary: 'work', revision: { headSha, source: 'origin' },
    links: links.map((n) => ({ kind: 'pr' as const, label: ref(p, n), url: prUrl(p, n) })) }).submission!;
  return { submissionId: sub.id, headSha };
}
const approve = (core: Core, key: string, revision: { submissionId: number; headSha: string }): void => {
  expect(core.reviewApprove(key, null, null, revision).status).toBe('delivering');
};
const note = (p: Provider, n: number, into: string, meant = 'main'): string =>
  `PR ${ref(p, n)} goes into \`${into}\`, not \`${meant}\`, so merging it does not complete this task. Point it at \`${meant}\`, or press Re-queue and have the right pull request handed in with the task, or press Mark done if the work is already there.`;
const comments = (core: Core, key: string): string[] => core.getTask(key).activity.filter((a) => a.type === 'comment').map((a) => a.body ?? '');
/** What the board keeps of a check that found only a pull request into another branch. */
const NO_PR = { prUrl: null, prId: null, headSha: null, prState: 'not_found', checksState: 'unknown', checkedAt: expect.any(String) as string };
const statusOf = (core: Core, key: string): string => core.getTask(key).status;

const watcherFor = (p: Provider, core: WatcherCore, fetchJson: FetchJson, mergePullRequests = false, postMergeChecks = false): Watcher => new Watcher(
  makeConfig({ mergePullRequests, postMergeChecks }), { ...makeDeps(core as Core, fetchJson, { resolveOrigin: () => originOf(p) }), core });

const MATRIX = (['github', 'azdo'] as const).flatMap((p) => (['database', 'HTTP board'] as const).map((b) => [p, b] as const));

describe.each(MATRIX)('a pull request into another branch than the meant one (%s, %s)', (p, backend) => {
  /** Refused like NO_PR, but one that was stored before keeps its address, so the next check reads it again. */
  const kept = (n: number) => ({ ...NO_PR, prUrl: prUrl(p, n), prId: ref(p, n) });

  it('the own one into main is open, the same branch was merged into release: the task is not completed', async () => {
    const { core, key } = approved(p);
    const { fetchJson } = host(p, [{ n: 43, state: 'open', into: 'main' }, { n: 44, state: 'merged', into: 'release' }]);
    await watcherFor(p, backendFor(core, backend), fetchJson).tick();
    expect(core.getTask(key).status).toBe('delivering');
  });

  it.each([['found by the branch', undefined], ['linked by the worker', [44]]])('the only one was merged into release (%s): the task is not completed', async (_how, links) => {
    const { core, key } = approved(p, links);
    const { fetchJson } = host(p, [{ n: 44, state: 'merged', into: 'release' }]);
    await watcherFor(p, backendFor(core, backend), fetchJson).tick();
    expect(core.getTask(key).status).toBe('delivering');
  });

  it('the linked one into main is open, the same branch was merged into release: the task stays', async () => {
    const { core, key } = approved(p, [43]);
    const { fetchJson } = host(p, [{ n: 43, state: 'open', into: 'main' }, { n: 44, state: 'merged', into: 'release' }]);
    await watcherFor(p, backendFor(core, backend), fetchJson).tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: ref(p, 43), prState: 'open' } });
  });

  it('an open one into release is found first; the one into main, opened and merged later, completes the task', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'open', into: 'release' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: NO_PR });
    state.prs.push({ n: 43, state: 'open', into: 'main' });
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: ref(p, 43), prState: 'open', checksState: 'passing' } });
    state.prs[1]!.state = 'merged';
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 43), prState: 'merged' } });
    expect(state.writes).toEqual([]);
  });

  /** #44 into release is linked, #43 into main is not: after several checks the task waits with one note. */
  const waiting = async (state44: Pr['state']) => {
    const { core, key } = approved(p, [44]);
    const { state, fetchJson } = host(p, [{ n: 44, state: state44, into: 'release', red: true }, { n: 43, state: 'open', into: 'main' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson, true);
    await w.tick();
    state.prs[1]!.state = 'merged';
    for (let i = 0; i < 4; i++) await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: NO_PR });
    expect(comments(core, key)).toEqual([note(p, 44, 'release')]);
    expect(state.writes).toEqual([]);
    state.prs[0]!.red = false;
    return { core, key, state, w };
  };

  it.each([['as it was approved', HEAD], ['rebased to another commit', HEAD_2]])('the linked one goes into release: waits with one note, until it is moved to main and merged %s', async (_how, head) => {
    const { core, key, state, w } = await waiting('open');
    Object.assign(state.prs[0]!, { into: 'main', state: 'merged', head });
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 44), prState: 'merged' } });
  });

  it.each(['open', 'merged', 'closed'] as const)('the linked one is %s into release: waits with one note, until the right one is handed in', async (state44) => {
    const { core, key, state, w } = await waiting(state44);
    core.updateStatus(key, 'queued', 'human');
    approve(core, key, handIn(p, core, key, HEAD, [43]));
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 43), prState: 'merged' } });
    expect(state.writes).toEqual([]);
  });

  it('the linked one was moved to main and then closed: its one repair', async () => {
    const { core, key, state, w } = await waiting('open');
    Object.assign(state.prs[0]!, { into: 'main', state: 'closed' });
    await w.tick();
    expect(statusOf(core, key)).toBe('queued');
    expect(state.writes).toEqual([]);
  });

  it('one into release that was closed and is not linked: this round gets its own', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'closed', into: 'release' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: ref(p, 91), prState: 'open' } });
    state.prs[1]!.state = 'merged';
    await w.tick();
    expect(statusOf(core, key)).toBe('done');
  });

  it('a replacement hand-in that waits for its approval is not completed by the older one', async () => {
    const { core, key } = approved(p, [44]);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'merged', into: 'release' }, { n: 43, state: 'open', into: 'main' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    handIn(p, core, key, HEAD_2, [44]);
    state.prs[1]!.state = 'merged';
    await w.tick();
    expect(statusOf(core, key)).toBe('in_review');
  });

  it.each(['open', 'merged'] as const)('a single %s one gets one note, after ten ticks and a new core, and none is opened', async (prState) => {
    const dir = mkdtempSync(join(tmpdir(), 'af-base-'));
    const file = join(dir, 'board.db');
    let core = openCore(file, { resolveOrigin: () => originOf(p) });
    try {
      const { key } = approved(p, undefined, core);
      const { state, fetchJson } = host(p, [{ n: 44, state: prState, into: 'release' }]);
      for (let i = 0; i < 10; i++) await watcherFor(p, backendFor(core, backend), fetchJson).tick();
      core.close();
      core = openCore(file, { resolveOrigin: () => originOf(p) });
      await watcherFor(p, backendFor(core, backend), fetchJson).tick();
      expect(comments(core, key)).toEqual([note(p, 44, 'release')]);
      expect(core.getTask(key).delivery!.spentPrs).toBeUndefined();
      expect(state.writes).toEqual([]);
      expect(state.reads.filter((u) => /check-runs|\/statuses|\/status\?|policy/.test(u))).toEqual([]);
      state.prs[0]!.into = 'staging';
      await watcherFor(p, backendFor(core, backend), fetchJson).tick();
      expect(comments(core, key)).toEqual([note(p, 44, 'release'), note(p, 44, 'staging')]);
    } finally {
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([['red', { red: true }], ['in conflict', { conflict: true }], ['closed', { state: 'closed' as const }]])('built on another branch and %s: no repair', async (_what, change) => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'open', into: 'parent' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson, true);
    await w.tick();
    Object.assign(state.prs[0]!, change);
    await w.tick();
    expect(statusOf(core, key)).toBe('delivering');
    expect(comments(core, key)).toEqual([note(p, 44, 'parent')]);
    expect(state.writes.filter((c) => c.startsWith('PUT'))).toEqual([]);
  });

  it('built on another branch and moved to main before the merge: an ordinary delivery again', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'open', into: 'parent' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson, true);
    await w.tick();
    state.prs[0]!.into = 'main';
    await w.tick();
    expect(core.getTask(key).delivery).toMatchObject({ prId: ref(p, 44), checksState: 'passing' });
    expect(state.writes).toHaveLength(p === 'github' ? 1 : 0); // only GitHub merges by itself
    state.prs[0]!.state = 'merged';
    await w.tick();
    expect(statusOf(core, key)).toBe('done');
  });

  it('moved to main and then red: repaired as any other', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'open', into: 'parent', red: true }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    state.prs[0]!.into = 'main';
    await w.tick();
    expect(statusOf(core, key)).toBe('queued');
  });

  it('a configured base branch is the meant one, and may change while the pull request is open', async () => {
    const { core, key } = approved(p);
    core.updateWorkspace('default', { baseBranch: 'release' });
    const { state, fetchJson } = host(p, [{ n: 43, state: 'open', into: 'main' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    expect(comments(core, key)).toEqual([note(p, 43, 'main', 'release')]);
    core.updateWorkspace('default', { baseBranch: 'main' });
    state.prs[0]!.state = 'merged';
    await w.tick();
    expect(statusOf(core, key)).toBe('done');
  });

  it('a merge into the configured base branch completes the task, whatever the default branch is', async () => {
    const { core, key } = approved(p);
    core.updateWorkspace('default', { baseBranch: 'release' });
    const { fetchJson } = host(p, [{ n: 44, state: 'merged', into: 'release' }]);
    await watcherFor(p, backendFor(core, backend), fetchJson).tick();
    expect(statusOf(core, key)).toBe('done');
    expect(comments(core, key)).toEqual([]);
  });

  it('a done task keeps its pull request for the post-merge checks when the base branch changes', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 43, state: 'merged', into: 'main' }, { n: 44, state: 'merged', into: 'release' }]);
    state.runs = [{ name: 'build', status: 'in_progress', conclusion: null, html_url: null, details_url: null }];
    state.builds = [{ id: 31, status: 'inProgress', result: null, sourceVersion: MERGE, definition: { name: 'CI' } }];
    const w = watcherFor(p, backendFor(core, backend), fetchJson, false, true);
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 43), checksState: 'pending' } });
    core.updateWorkspace('default', { baseBranch: 'release' });
    state.prs[0]!.red = true;
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 43), checksState: 'failing' } });
    expect(comments(core, key).filter((c) => c.includes('goes into'))).toEqual([]);
    expect(core.listTasks().filter((t) => t.title.includes(`PR ${ref(p, 43)}`))).toHaveLength(1);
  });

  it("an earlier round's pull request into release is passed over, and this round gets its own", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2027-01-01T10:00:00Z');
      const { core, key } = approved(p);
      vi.setSystemTime('2027-01-01T11:00:00Z');
      core.updateStatus(key, 'queued', 'human');
      approve(core, key, handIn(p, core, key, HEAD_2));
      const { state, fetchJson } = host(p, [{ n: 44, state: 'merged', into: 'release', mergedAt: '2027-01-01T10:30:00Z' }]);
      const w = watcherFor(p, backendFor(core, backend), fetchJson);
      await w.tick();
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: ref(p, 91), prState: 'open', spentPrs: [ref(p, 44)] } });
      expect(state.writes).toHaveLength(1);
      expect(comments(core, key).filter((c) => c.includes('goes into'))).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('a merge that an earlier check stored is dropped, so it cannot complete the task later', async () => {
    const { core, key } = approved(p);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    // a newest link without a note holds the completion back, so the stored row stays merged
    core.claimNextTask({ claimedBy: 'worker' });
    core.submitResult(key, { summary: 'repair', revision: { headSha: HEAD_2, source: 'origin' }, links: [{ kind: 'pr', label: 'x', url: prUrl(p, 45) }] });
    core.recordDeliveryCheck(key, { prUrl: prUrl(p, 44), prId: ref(p, 44), prState: 'merged', checksState: 'passing' });
    expect(core.getTask(key)).toMatchObject({ status: 'in_review', delivery: { prState: 'merged' } });
    const { fetchJson } = host(p, [{ n: 44, state: 'merged', into: 'release' }]);
    await watcherFor(p, backendFor(core, backend), fetchJson).tick();
    expect(core.getTask(key)).toMatchObject({ status: 'in_review', delivery: kept(44) });
  });

  it('a target or default branch the host does not name counts as before', async () => {
    const { core, key } = approved(p);
    const { fetchJson } = host(p, [{ n: 44, state: 'merged', into: 'release' }]);
    const silent: FetchJson = async (url, init) => JSON.parse(JSON.stringify(await fetchJson(url, init)).replaceAll(/"(base|targetRefName)":/g, '"unnamed":')) as FetchResponse;
    await watcherFor(p, backendFor(core, backend), silent).tick();
    expect(statusOf(core, key)).toBe('done');
  });

  /** #43 at HEAD is red; the repair hands in HEAD_2 with #44 into release. */
  const repaired = async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 43, state: 'open', into: 'main', red: true }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    expect(statusOf(core, key)).toBe('queued');
    const revision = handIn(p, core, key, HEAD_2, [44]);
    state.prs[0]!.red = false;
    state.prs.push({ n: 44, state: 'open', into: 'release', head: HEAD_2 });
    return { core, key, state, w, revision };
  };
  const deliveredBy44 = async ({ core, key, state, w }: Awaited<ReturnType<typeof repaired>>) => {
    for (let i = 0; i < 3; i++) await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: NO_PR });
    expect(comments(core, key)).toContain(note(p, 44, 'release'));
    Object.assign(state.prs[1]!, { into: 'main', state: 'merged' });
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 44), prState: 'merged' } });
  };

  it('a merge of the commit before the repair does not complete the task after the repair is approved', async () => {
    const r = await repaired();
    r.state.prs[0]!.state = 'merged';
    await r.w.tick();
    expect(statusOf(r.core, r.key)).toBe('in_review');
    approve(r.core, r.key, r.revision);
    await deliveredBy44(r);
  });

  it('the same when the older one was still open at the approval and is merged later', async () => {
    const r = await repaired();
    approve(r.core, r.key, r.revision);
    await r.w.tick();
    r.state.prs[0]!.state = 'merged';
    await deliveredBy44(r);
  });

  it('the one into main was closed, the linked one was moved to main, rebased and merged: done without a repair', async () => {
    const { core, key } = approved(p, [44]);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'open', into: 'release' }, { n: 43, state: 'open', into: 'main' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    state.prs[1]!.state = 'closed';
    Object.assign(state.prs[0]!, { into: 'main', state: 'merged', head: HEAD_2 });
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 44) } });
    expect(comments(core, key)).toEqual([note(p, 44, 'release')]);
  });

  it('a stored one is followed to its merge, also with more than ten newer ones on the branch', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 45, state: 'open', into: 'main' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    for (let n = 50; n < 62; n++) state.prs.push({ n, state: 'closed', into: 'release' });
    state.prs[0]!.state = 'merged';
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 45) } });
  });

  it('a claim after a refused merge hands out the task instead of completing it', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 43, state: 'open', into: 'main', red: true }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    expect(statusOf(core, key)).toBe('queued');
    Object.assign(state.prs[0]!, { into: 'release', state: 'merged' });
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'queued', delivery: kept(43) });
    expect(core.claimNextTask({ claimedBy: 'next' })).toMatchObject({ key, status: 'in_progress' });
  });

  it.runIf(p === 'azdo').each([['into main', null], ['into integration, a base branch that is cleared meanwhile', 'integration']] as const)('the list shows it open %s, by itself it is merged into release: not done', async (_how, base) => {
    const { core, key } = approved(p);
    core.updateWorkspace('default', { baseBranch: base });
    const { fetchJson } = host(p, [{ n: 44, state: 'merged', into: 'release' }]);
    const late: FetchJson = async (url, init) => {
      const res = await fetchJson(url, init);
      if (!url.includes('searchCriteria')) return res;
      const [pr] = (res.body as { value: object[] }).value;
      return { ...res, body: { value: [{ ...pr, status: 'active', targetRefName: `refs/heads/${base ?? 'main'}` }] } };
    };
    const board = backendFor(core, backend);
    await watcherFor(p, { ...board, recordDeliveryCheck: (k, obs) => {
      core.updateWorkspace('default', { baseBranch: null });
      return board.recordDeliveryCheck(k, obs);
    } }, late).tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: NO_PR });
    expect(comments(core, key)).toEqual([note(p, 44, 'release')]);
  });

  it.each([['alone', []], ['beside one into release', [{ n: 44, state: 'open' as const, into: 'release' }]], ['beside another one into main', [{ n: 44, state: 'open' as const, into: 'main' }]]])('a linked one into main that was closed, %s, gives its one repair', async (_how, others) => {
    const { core, key } = approved(p, [43]);
    const { fetchJson } = host(p, [...others, { n: 43, state: 'closed', into: 'main' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    await w.tick();
    expect(statusOf(core, key)).toBe('queued');
    expect(comments(core, key)).toHaveLength(1);
    expect(comments(core, key)[0]).toContain('pr_closed');
  });

  it('the base branch setting is cleared before the answer is recorded: judged by the default branch', async () => {
    const { core, key } = approved(p);
    core.updateWorkspace('default', { baseBranch: 'integration' });
    const { fetchJson } = host(p, [{ n: 44, state: 'merged', into: 'release' }]);
    const board = backendFor(core, backend);
    const cleared: WatcherCore = { ...board, recordDeliveryCheck: (k, obs) => {
      core.updateWorkspace('default', { baseBranch: null });
      return board.recordDeliveryCheck(k, obs);
    } };
    await watcherFor(p, cleared, fetchJson).tick();
    expect(statusOf(core, key)).toBe('delivering');
    expect(comments(core, key)).toEqual([note(p, 44, 'release')]);
  });

  it('a stored one that was closed is not shown as open after another was merged into staging', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'open', into: 'release' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    state.prs[0]!.state = 'closed';
    state.prs.push({ n: 45, state: 'merged', into: 'staging' });
    await w.tick();
    const shown = () => { const t = core.getTask(key); return { status: t.status, updatedAt: t.updatedAt, delivery: { ...t.delivery, checkedAt: 'some time' }, activity: t.activity }; };
    const after = shown();
    expect(after).toMatchObject({ status: 'delivering', delivery: { prUrl: null, prId: null, prState: 'not_found' } });
    await w.tick();
    expect(shown()).toEqual(after);
    expect(comments(core, key)).toEqual([note(p, 44, 'release'), note(p, 45, 'staging')]);
    expect(state.writes).toEqual([]);
  });

  it('the same one first open, then merged into release: no longer shown as open', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'open', into: 'release' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    state.prs[0]!.state = 'merged';
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: NO_PR });
    expect(comments(core, key)).toEqual([note(p, 44, 'release')]);
  });

  /** The watcher found #44 into main and stored it; nobody linked it. Then it was moved to release. */
  const storedElsewhere = async (ticks: number) => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'open', into: 'main' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson);
    await w.tick();
    expect(core.getTask(key).delivery).toMatchObject({ prId: ref(p, 44), prState: 'open' });
    state.prs[0]!.into = 'release';
    for (let i = 0; i < ticks; i++) await w.tick();
    return { core, key, state, fetchJson, w };
  };

  it('a stored one that was moved away stays the one that is followed, with one note', async () => {
    const { core, key, state } = await storedElsewhere(5);
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: kept(44) });
    expect(comments(core, key)).toEqual([note(p, 44, 'release')]);
    expect(state.writes).toEqual([]);
  });

  it('a stored one that was moved away and back, rebased and merged, while another one came and was closed: done without a repair', async () => {
    const { core, key, state, w } = await storedElsewhere(1);
    state.prs.push({ n: 45, state: 'open', into: 'main' });
    await w.tick();
    state.prs[1]!.state = 'closed';
    Object.assign(state.prs[0]!, { into: 'main', state: 'merged', head: HEAD_2 });
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 44), prState: 'merged' } });
    expect(comments(core, key)).toEqual([note(p, 44, 'release')]);
  });

  it.each([['', false], [', listed as still open', true]])('a stored one that was moved away: another one merged into main at an older commit does not complete the task%s', async (_how, outdated) => {
    const { core, key, state, fetchJson } = await storedElsewhere(0);
    Object.assign(state.prs[0]!, { head: HEAD_2 });
    state.prs.push({ n: 45, state: 'merged', into: 'main', head: HEAD_2 });
    const stale: FetchJson = async (url, init) => {
      const res = await fetchJson(url, init);
      if (!outdated || !url.includes('searchCriteria')) return res;
      return { ...res, body: { value: (res.body as { value: object[] }).value.map((pr) => ({ ...pr, status: 'active' })) } };
    };
    for (let i = 0; i < 2; i++) await watcherFor(p, backendFor(core, backend), stale).tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: kept(44) });
  });

  it('a stored one that was moved away and then merged rightly, behind twelve newer closed ones: done, and none is opened', async () => {
    const { core, key, state, w } = await storedElsewhere(1);
    for (let n = 50; n < 62; n++) state.prs.push({ n, state: 'closed', into: 'main' });
    Object.assign(state.prs[0]!, { into: 'main', state: 'merged' });
    await w.tick();
    expect(state.writes).toEqual([]);
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 44), prState: 'merged' } });
  });

  it('a stored one that was moved away: a replacement hand-in that waits for approval is not completed by another merge', async () => {
    const { core, key, state, w } = await storedElsewhere(1);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    handIn(p, core, key, HEAD_2);
    state.prs.push({ n: 45, state: 'merged', into: 'main' });
    for (let i = 0; i < 2; i++) await w.tick();
    expect(statusOf(core, key)).toBe('in_review');
  });

  it('moved to release while the repair is being prepared: no repair', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 43, state: 'open', into: 'main', red: true }]);
    const board = backendFor(core, backend);
    const slow: WatcherCore = { ...board, failDelivery: async (k, input) => {
      state.prs[0]!.into = 'release';
      await watcherFor(p, board, fetchJson).tick();
      return board.failDelivery(k, input);
    } };
    await watcherFor(p, slow, fetchJson).tick();
    expect(statusOf(core, key)).toBe('delivering');
    expect(comments(core, key)).toEqual([note(p, 43, 'release')]);
  });

  it('a branch that is itself named refs/heads/main is not main', async () => {
    const { core, key } = approved(p);
    const { fetchJson } = host(p, [{ n: 44, state: 'merged', into: 'refs/heads/main' }]);
    await watcherFor(p, backendFor(core, backend), fetchJson).tick();
    expect(statusOf(core, key)).toBe('delivering');
  });

  it('a base branch stored as a full ref means that branch', async () => {
    const { core, key } = approved(p);
    core.updateWorkspace('default', { baseBranch: 'refs/heads/main' });
    const { fetchJson } = host(p, [{ n: 43, state: 'merged', into: 'main' }]);
    await watcherFor(p, backendFor(core, backend), fetchJson).tick();
    expect(statusOf(core, key)).toBe('done');
  });

  it.runIf(p === 'azdo')('the default branch is read only when it is needed, and a failure there backs off', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'merged', into: 'release' }]);
    const isRepo = (url: string): boolean => url.includes('/repositories/widgets?');
    const failing: FetchJson = async (url, init) => (isRepo(url) ? { status: 500, headers: {}, body: null } : fetchJson(url, init));
    const w = watcherFor(p, backendFor(core, backend), failing);
    await w.tick();
    const reads = state.reads.length;
    await w.tick();
    expect(state.reads).toHaveLength(reads); // backed off
    expect(statusOf(core, key)).toBe('delivering');
    expect(comments(core, key)).toEqual([]);
    core.updateWorkspace('default', { baseBranch: 'release' });
    await watcherFor(p, backendFor(core, backend), fetchJson).tick();
    expect(statusOf(core, key)).toBe('done');
    expect(state.reads.filter(isRepo)).toEqual([]);
  });

  it.runIf(p === 'github')('with automatic merging, an approved green one into release is not merged', async () => {
    const { core, key } = approved(p);
    const { state, fetchJson } = host(p, [{ n: 44, state: 'open', into: 'release' }]);
    const w = watcherFor(p, backendFor(core, backend), fetchJson, true);
    await w.tick();
    await w.tick();
    expect({ writes: state.writes, status: core.getTask(key).status }).toEqual({ writes: [], status: 'delivering' });
  });
});

it('an agent cannot write the note about another branch, a person can', () => {
  const { core, key } = approved('github');
  expect(() => core.addComment(key, { actor: 'agent', body: ` ${note('github', 43, 'release')}` })).toThrow(/only be written by the delivery check/);
  core.addComment(key, { actor: 'agent', body: 'PR #43 goes into `release`, not `main`, by mistake.' });
  core.addComment(key, { actor: 'human', body: note('github', 43, 'release') });
  expect(comments(core, key)).toHaveLength(2);
});
