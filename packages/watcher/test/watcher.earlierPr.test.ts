import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { openCore, type Core } from '@agentfactory/core';
import { Watcher } from '../src/watcher.js';
import type { FetchJson, FetchResponse } from '../src/types.js';
import { ADO_ORIGIN, GH_ORIGIN, ghPr, makeConfig, makeCore, makeDeps } from './helpers.js';

const HEAD_1 = '1'.repeat(40);
const HEAD_2 = '2'.repeat(40);
const HEAD_3 = '3'.repeat(40);
const T0 = Date.parse('2027-01-01T10:00:00.000Z');
const at = (minutes: number, ms = 0): string => new Date(T0 + minutes * 60_000 + ms).toISOString();
const clock = (minutes: number): void => { vi.setSystemTime(T0 + minutes * 60_000); };

type Provider = 'github' | 'azdo';
interface Pr { n: number; state: 'open' | 'merged'; head: string; mergedAt?: string | undefined }

const ref = (p: Provider, n: number): string => (p === 'github' ? `#${n}` : `!${n}`);
const prUrl = (p: Provider, n: number): string => (p === 'github'
  ? `https://github.com/acme/widgets/pull/${n}` : `https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/${n}`);

/** A host that lists `prs` newest first and opens the next one (from `next`) at the branch's head. */
function host(p: Provider, prs: Pr[], next = 43) {
  const state = { prs, head: HEAD_2, opened: 0 };
  const render = (pr: Pr): unknown => (p === 'github'
    ? ghPr({ number: pr.n, html_url: prUrl(p, pr.n), state: pr.state === 'open' ? 'open' : 'closed', merged: pr.state === 'merged',
      merged_at: pr.state === 'merged' ? (pr.mergedAt ?? 'not a date') : null, head: { sha: pr.head }, merge_commit_sha: null })
    : { pullRequestId: pr.n, status: pr.state === 'open' ? 'active' : 'completed', mergeStatus: 'succeeded', lastMergeSourceCommit: { commitId: pr.head },
      lastMergeCommit: null, ...(pr.mergedAt ? { closedDate: pr.mergedAt } : {}), repository: { id: 'repo-guid', project: { id: 'proj-guid' } } });
  const fetchJson = (async (url, init): Promise<FetchResponse> => {
    const ok = (body: unknown, status = 200): FetchResponse => ({ status, headers: {}, body });
    const method = init.method ?? 'GET';
    if (method === 'PATCH') return ok({});
    if (method === 'POST') {
      const pr: Pr = { n: next + state.opened++, state: 'open', head: state.head };
      state.prs.push(pr);
      return ok(render(pr), 201);
    }
    const one = (p === 'github' ? /\/pulls\/(\d+)$/ : /\/pullrequests\/(\d+)\?/).exec(url);
    if (one) return ok(render(state.prs.find((pr) => pr.n === Number(one[1]))!));
    const list = [...state.prs].reverse().map(render);
    if (url.includes('/pulls?head=')) return ok(list);
    if (url.includes('/pullrequests?searchCriteria')) return ok({ value: list });
    if (url.includes('/check-runs')) return ok({ check_runs: [{ name: 'build', status: 'completed', conclusion: 'success', html_url: null, details_url: null }] });
    if (url.includes('/check-suites')) return ok({ check_suites: [] });
    if (url.includes('/statuses')) return ok({ value: [{ state: 'succeeded', context: { name: 'Build' } }] });
    if (url.includes('/status')) return ok({ statuses: [] });
    if (url.includes('/policy/evaluations')) return ok({ value: [] });
    return ok({ default_branch: 'main', defaultBranch: 'refs/heads/main' });
  }) as FetchJson;
  return { state, fetchJson };
}

const watcherFor = (p: Provider, core: Core, fetchJson: FetchJson): Watcher => new Watcher(
  makeConfig({ mergePullRequests: false }), makeDeps(core, fetchJson, { resolveOrigin: () => (p === 'github' ? GH_ORIGIN : ADO_ORIGIN) }));

function newTask(p: Provider): { core: Core; key: string } {
  const core = makeCore(p === 'github' ? GH_ORIGIN : ADO_ORIGIN);
  const { key } = core.createTask({ title: 'Ship widget', spec: 'spec', acceptanceCriteria: 'ac' });
  core.updateStatus(key, 'queued', 'human');
  return { core, key };
}

function handIn(core: Core, key: string, headSha: string, links?: Array<{ kind: 'pr'; label: string; url: string }>): { submissionId: number; headSha: string } {
  core.claimNextTask({ claimedBy: 'worker' });
  const sub = core.submitResult(key, { summary: 'work', revision: { headSha, source: 'origin' }, ...(links ? { links } : {}) }).submission!;
  return { submissionId: sub.id, headSha };
}
const approve = (core: Core, key: string, headSha: string, links?: Array<{ kind: 'pr'; label: string; url: string }>): void => {
  expect(core.reviewApprove(key, null, null, handIn(core, key, headSha, links)).status).toBe('delivering');
};

/** The ways a person completes a task by themselves after its pull request was merged. */
const COMPLETIONS = {
  'Mark done with the address of the pull request': (p: Provider, core: Core, key: string): void => {
    core.reviewMarkDone(key, { reason: 'merged by hand', prUrl: prUrl(p, 42), expected: handIn(core, key, HEAD_1) });
  },
  'Mark done without any link': (_p: Provider, core: Core, key: string): void => {
    core.reviewMarkDone(key, { reason: 'merged by hand', expected: handIn(core, key, HEAD_1) });
  },
  'Force complete on a delivering task': (_p: Provider, core: Core, key: string): void => {
    approve(core, key, HEAD_1);
    core.updateStatus(key, 'done', 'human');
  },
} as const;
const PROVIDERS: Provider[] = ['github', 'azdo'];

describe('a pull request of an earlier round of the task', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); clock(0); });
  afterEach(() => { vi.useRealTimers(); });

  describe.each(PROVIDERS)('%s', (p) => {
    it.each(Object.keys(COMPLETIONS) as Array<keyof typeof COMPLETIONS>)('%s: the new round is completed by its own pull request', async (how) => {
      const { core, key } = newTask(p);
      COMPLETIONS[how](p, core, key); // merged at minute 1, completed by the person, reopened at minute 10
      clock(10);
      core.updateStatus(key, 'queued', 'human');
      approve(core, key, HEAD_2);
      const { state, fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_1, mergedAt: at(1) }]);
      const w = watcherFor(p, core, fetchJson);

      clock(20);
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prUrl: null, prId: null, spentPrs: [ref(p, 42)] } });
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: ref(p, 43), prState: 'open' } });

      Object.assign(state.prs[1]!, { state: 'merged', mergedAt: at(25) });
      clock(30);
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 43), prState: 'merged' } });
    });

    /** Completed by the person, reopened at minute 10, a new round approved at HEAD_2. */
    const reopened = (approvedHead = HEAD_2, move: 'done' | 'delivering' | 'cancelled' = 'done') => {
      const { core, key } = newTask(p);
      if (move === 'done') COMPLETIONS['Mark done without any link'](p, core, key);
      else approve(core, key, HEAD_1);
      if (move === 'cancelled') core.updateStatus(key, 'cancelled', 'human');
      clock(10);
      core.updateStatus(key, 'queued', 'human');
      approve(core, key, approvedHead);
      clock(20);
      return { core, key };
    };
    const notes = (core: Core, key: string): string[] => core.getTask(key).activity.map((a) => a.body ?? '').filter((b) => b.includes('belongs to an earlier round'));

    it.each(['done', 'delivering', 'cancelled'] as const)('counts a person moving the task from %s to queued as a reopening', async (move) => {
      const { core, key } = reopened(HEAD_2, move);
      const { fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_1, mergedAt: at(1) }]);
      await watcherFor(p, core, fetchJson).tick();
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prUrl: null, prState: 'unknown', spentPrs: [ref(p, 42)] } });
    });

    it.each([
      ['just before', at(10, -1), 'delivering'], ['exactly at', at(10), 'delivering'], ['just after', at(10, 1), 'done'],
      ['at an unknown time (none reported)', undefined, 'done'],
    ] as const)('merged %s the reopening', async (_when, mergedAt, status) => {
      const { core, key } = reopened();
      const { fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_3, mergedAt }]); // a head nobody handed in: the time decides
      await watcherFor(p, core, fetchJson).tick();
      expect(core.getTask(key).status).toBe(status);
      expect(notes(core, key)).toHaveLength(status === 'done' ? 0 : 1);
    });

    it.each([['with its merge time', true], ['without it (an older watcher)', false]])('passes over one that was open at the reopening and merged later at the old commit, reported %s', async (_how, timed) => {
      const { core, key } = reopened();
      const { state, fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_1, mergedAt: at(15) }]);
      const sent = timed ? core : { ...core, recordDeliveryCheck: (k: string, o: Parameters<Core['recordDeliveryCheck']>[1]) => core.recordDeliveryCheck(k, { ...o, mergedAt: undefined }) };
      const w = watcherFor(p, sent, fetchJson);
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prUrl: null, spentPrs: [ref(p, 42)] } });
      await w.tick();
      Object.assign(state.prs[1]!, { state: 'merged', mergedAt: at(25) });
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 43) } });
    });

    it('prefers the open pull request at the approved commit over the old one merged after the reopening', async () => {
      const { core, key } = reopened();
      const { state, fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_1, mergedAt: at(15) }, { n: 43, state: 'open', head: HEAD_2 }], 44);
      const w = watcherFor(p, core, fetchJson);
      await w.tick();
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: ref(p, 43), prState: 'open' } });
      Object.assign(state.prs[1]!, { state: 'merged', mergedAt: at(25) });
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 43) } });
      expect(state.opened).toBe(0);
    });

    it.each([
      ['at the commit handed in before', HEAD_1, false], ['at a commit nobody handed in', HEAD_3, false], ["at a commit nobody handed in, with this round's own open", HEAD_3, true],
    ] as const)('passes over one merged after the reopening and before the new commit was handed in, %s', async (_which, head, ownOpen) => {
      const { core, key } = newTask(p);
      COMPLETIONS['Mark done without any link'](p, core, key);
      clock(10);
      core.updateStatus(key, 'queued', 'human');
      clock(15); // merged at minute 12
      approve(core, key, HEAD_2);
      const { state, fetchJson } = host(p, [{ n: 42, state: 'merged', head, mergedAt: at(12) }, ...(ownOpen ? [{ n: 43, state: 'open' as const, head: HEAD_2 }] : [])]);
      const w = watcherFor(p, core, fetchJson);
      clock(20);
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prUrl: null, spentPrs: [ref(p, 42)] } });
      await w.tick();
      Object.assign(state.prs[1]!, { state: 'merged', mergedAt: at(25) });
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 43) } });
      expect(state.opened).toBe(ownOpen ? 0 : 1);
    });

    it('completes by one updated and merged during the review when the same commit is handed in again', async () => {
      const { core, key } = newTask(p);
      COMPLETIONS['Mark done without any link'](p, core, key);
      clock(10);
      core.updateStatus(key, 'queued', 'human');
      clock(11);
      handIn(core, key, HEAD_2);
      clock(15); // merged at minute 13, holding HEAD_2
      core.reviewRequestChanges(key, { feedback: 'describe it better' });
      approve(core, key, HEAD_2);
      const { fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_3, mergedAt: at(13) }]);
      await watcherFor(p, core, fetchJson).tick();
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 42) } });
    });

    it('passes over the old one when the new round is approved by dragging the card', async () => {
      const { core, key } = newTask(p);
      COMPLETIONS['Mark done with the address of the pull request'](p, core, key);
      clock(10);
      core.updateStatus(key, 'queued', 'human');
      core.updateStatus(key, 'delivering', 'human', null, undefined, undefined, handIn(core, key, HEAD_2));
      expect(core.getTask(key).delivery).toBeNull();
      const { fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_1, mergedAt: at(1) }]);
      const w = watcherFor(p, core, fetchJson);
      clock(20);
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prUrl: null, approvedHeadSha: HEAD_2, spentPrs: [ref(p, 42)] } });
      await w.tick();
      expect(core.getTask(key).delivery).toMatchObject({ prId: ref(p, 43), prState: 'open' });
    });

    it('completes by an earlier merge whose head is exactly the approved commit', async () => {
      const { core, key } = reopened(HEAD_1);
      const { fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_1, mergedAt: at(1) }]);
      await watcherFor(p, core, fetchJson).tick();
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 42) } });
    });

    it('completes by a pull request that was open at the reopening and merged later', async () => {
      const { core, key } = reopened();
      const { state, fetchJson } = host(p, [{ n: 42, state: 'open', head: HEAD_2 }]);
      const w = watcherFor(p, core, fetchJson);
      await w.tick();
      // pushed to after the approval ("Update branch"), then merged
      Object.assign(state.prs[0]!, { state: 'merged', head: HEAD_3, mergedAt: at(25) });
      clock(30);
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 42) } });
      expect(state.opened).toBe(0);
    });

    it('changes nothing for a task that was never reopened', async () => {
      const { core, key } = newTask(p);
      clock(5);
      approve(core, key, HEAD_2);
      const { fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_1, mergedAt: at(1) }]);
      await watcherFor(p, core, fetchJson).tick();
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 42) } });
    });

    it('changes nothing for a repair round the watcher started after a red check', async () => {
      const { core, key } = newTask(p);
      approve(core, key, HEAD_1);
      clock(10);
      core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
      approve(core, key, HEAD_2);
      const { fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_1, mergedAt: at(1) }]);
      await watcherFor(p, core, fetchJson).tick();
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 42) } });
    });

    it('passes over two earlier pull requests, one per check, and completes by the new one', async () => {
      const { core, key } = newTask(p);
      const links = [41, 42].map((n) => ({ kind: 'pr' as const, label: ref(p, n), url: prUrl(p, n) }));
      core.reviewMarkDone(key, { reason: 'merged by hand', expected: handIn(core, key, HEAD_1, links) });
      clock(10);
      core.updateStatus(key, 'queued', 'human');
      approve(core, key, HEAD_2);
      const { state, fetchJson } = host(p, [
        { n: 41, state: 'merged', head: HEAD_3, mergedAt: at(1) }, { n: 42, state: 'merged', head: HEAD_1, mergedAt: at(2) }]);
      const w = watcherFor(p, core, fetchJson);
      clock(20);
      await w.tick();
      expect(core.getTask(key).delivery).toMatchObject({ prUrl: null, spentPrs: [ref(p, 42)] });
      await w.tick();
      expect(core.getTask(key).delivery).toMatchObject({ prUrl: null, spentPrs: [ref(p, 42), ref(p, 41)] });
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: ref(p, 43), prState: 'open' } });
      Object.assign(state.prs[2]!, { state: 'merged', mergedAt: at(25) });
      await w.tick();
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: ref(p, 43) } });
      expect(state.opened).toBe(1);
    });

    it('writes one note in ten checks, also when the board is started again in between', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'af-earlier-pr-'));
      const open = (): Core => openCore(join(dir, 'board.db'), { resolveOrigin: () => (p === 'github' ? GH_ORIGIN : ADO_ORIGIN) });
      let core = open();
      try {
        const { key } = core.createTask({ title: 'Ship widget', spec: 'spec', acceptanceCriteria: 'ac' });
        core.updateStatus(key, 'queued', 'human');
        COMPLETIONS['Mark done with the address of the pull request'](p, core, key);
        clock(10);
        core.updateStatus(key, 'queued', 'human');
        approve(core, key, HEAD_2);
        const { fetchJson } = host(p, [{ n: 42, state: 'merged', head: HEAD_1, mergedAt: at(1) }]);
        for (let i = 0; i < 10; i++) {
          clock(20 + i);
          if (i === 5) { core.close(); core = open(); }
          await watcherFor(p, core, fetchJson).tick();
        }
        expect(notes(core, key)).toEqual([`PR ${ref(p, 42)} belongs to an earlier round of this task, so it does not complete this one.`]);
        expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: ref(p, 43) } });
      } finally {
        core.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
