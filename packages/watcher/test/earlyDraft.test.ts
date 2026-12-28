import { describe, it, expect, beforeEach } from 'vitest';
import { openCore, type Core } from '@agentfactory/core';
import { Watcher } from '../src/watcher.js';
import type { FetchJson, WatcherDeps } from '../src/types.js';
import { GH_ORIGIN, ADO_ORIGIN, makeConfig, makeDeps } from './helpers.js';

const A = 'a'.repeat(40);
const REPO = 'https://api.github.com/repos/acme/widgets';

interface Pr { number: number; state: 'open' | 'closed'; draft: boolean; body: string; title: string; ref: string; merged_at: string | null }

/** A GitHub that keeps its pull requests, so a later tick sees what an earlier one did. */
function fakeHost() {
  const prs: Pr[] = [];
  const writes: string[] = [];
  const host = {
    prs, writes,
    fail: null as ((method: string, url: string) => number | 'lost answer' | undefined) | null,
    before: null as ((method: string, url: string) => void) | null,
    add(pr: Partial<Pr> & { ref: string }): Pr {
      const p: Pr = { number: 40 + prs.length + 1, state: 'open', draft: false, body: '', title: 't', merged_at: null, ...pr };
      prs.push(p);
      return p;
    },
    fetchJson: (async (url, init) => {
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(init.body) as Record<string, unknown> : {};
      host.before?.(method, url);
      const outcome = host.fail?.(method, url);
      if (typeof outcome === 'number') return { status: outcome, headers: {}, body: { message: 'no' } };
      if (method !== 'GET') writes.push(`${method} ${url.slice(REPO.length)}`);
      const answer = (status: number, b: unknown) => {
        if (outcome === 'lost answer') throw new Error('request timed out');
        return { status, headers: {}, body: b };
      };
      const view = (p: Pr) => ({ number: p.number, html_url: `https://github.com/acme/widgets/pull/${p.number}`, state: p.state, draft: p.draft, body: p.body, merged: p.merged_at !== null, merged_at: p.merged_at, head: { sha: A }, merge_commit_sha: null });
      const at = /\/pulls\/(\d+)$/.exec(url);
      const pr = at ? prs.find((p) => p.number === Number(at[1])) : undefined;
      if (method === 'GET' && url === REPO) return answer(200, { default_branch: 'main' });
      if (method === 'GET' && url.startsWith(`${REPO}/pulls?head=`)) return answer(200, prs.filter((p) => url.includes(encodeURIComponent(`acme:${p.ref}`))).map(view));
      if (method === 'POST' && url === `${REPO}/pulls`) {
        if (prs.some((p) => p.ref === body.head && p.state === 'open')) return answer(422, { errors: [{ message: 'A pull request already exists for acme:x.' }] });
        return answer(201, view(host.add({ ref: String(body.head), draft: body.draft === true, body: String(body.body), title: String(body.title) })));
      }
      if (method === 'PATCH' && pr) { Object.assign(pr, body); return answer(200, view(pr)); }
      if (method === 'GET' && pr) return answer(200, view(pr));
      if (url.includes('/check-suites')) return answer(200, { check_suites: [] });
      if (url.includes('/check-runs')) return answer(200, { check_runs: [] });
      if (url.includes('/status')) return answer(200, { statuses: [] });
      throw new Error(`unrouted ${method} ${url}`);
    }) as FetchJson,
  };
  return host;
}

let core: Core;
let host: ReturnType<typeof fakeHost>;
let clock: number;
let warnings: string[];

beforeEach(() => {
  core = openCore(':memory:', { resolveOrigin: () => GH_ORIGIN });
  core.updateWorkspace('default', { draftAtReview: true });
  host = fakeHost();
  clock = Date.now();
  warnings = [];
});

const watcher = (deps: Partial<WatcherDeps> = {}, config = makeConfig()) => new Watcher(config, makeDeps(core, host.fetchJson, {
  now: () => clock, console: { log: () => {}, warn: (m: string) => warnings.push(m), error: (...m: unknown[]) => warnings.push(m.join(' ')) }, ...deps,
}));

function handIn(summary = 'The list keeps its order.'): string {
  const t = core.createTask({ title: 'Keep the order', spec: 's', acceptanceCriteria: 'a' });
  core.updateStatus(t.key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'w' });
  core.submitResult(t.key, { summary, revision: { headSha: A, baseSha: null, source: 'origin' } });
  return t.key;
}
const approve = (key: string) => { const s = core.getTask(key).submission!; return core.reviewApprove(key, null, null, { submissionId: s.id, headSha: s.headSha }); };
const cancel = (key: string) => core.updateStatus(key, 'cancelled', 'human', undefined, 'secret customer reason');
/** The task without its running clock (minutes in review). */
const still = (key: string) => { const { metrics: _, ...rest } = core.getTask(key); return rest; };
const branchOf = (key: string) => core.getTask(key).branch!;

describe('the draft pull request opens when a task goes to review', () => {
  it('opens one draft and leaves the task as it is', async () => {
    const key = handIn();
    const before = still(key);
    const w = watcher();
    await w.tick();
    await w.tick();
    expect(host.prs).toEqual([expect.objectContaining({ ref: branchOf(key), draft: true, state: 'open', title: `${key}: Keep the order` })]);
    expect(still(key)).toEqual(before);
    expect(warnings).toEqual([]);
  });

  it('says nothing about an approval, and nothing of the review', async () => {
    const key = handIn();
    core.addComment(key, { actor: 'agent', body: 'ai-review/v1 - findings (codex)\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","title":"SECRET FINDING","detail":"d"}]}\n```' });
    await watcher().tick();
    const { body } = host.prs[0]!;
    expect(body.split('The list keeps its order.')).toHaveLength(2); // once, in the section that later hand-ins refresh
    expect(body).toContain(`when ${key} was handed in for review`);
    expect(body).not.toMatch(/approved/i);
    expect(body).not.toContain('SECRET FINDING');
  });

  it('does nothing when the setting is off, or the watcher opens no pull requests', async () => {
    handIn();
    await watcher({}, makeConfig({ createPullRequests: false })).tick();
    core.updateWorkspace('default', { draftAtReview: null });
    await watcher().tick();
    expect(host.prs).toEqual([]);
  });

  it('does nothing when this machine\'s clone is on Azure DevOps', async () => {
    handIn();
    await watcher({ resolveOrigin: () => ADO_ORIGIN }).tick();
    expect(host.writes).toEqual([]);
  });

  it('an older board without the setting is never asked', async () => {
    handIn();
    const old = { ...core, listWorkspaces: () => core.listWorkspaces().map(({ draftAtReview: _, ...w }) => w as never), listEarlyPrWork: () => { throw new Error('404'); } };
    await watcher({ core: old as never }).tick();
    expect(warnings).toEqual([]);
  });

  it('finds its own draft after an answer that got lost, and opens no second one', async () => {
    const key = handIn();
    host.fail = (m, u) => (m === 'POST' && u.endsWith('/pulls') ? 'lost answer' : undefined);
    const w = watcher();
    await w.tick();
    host.fail = null;
    clock += 3_600_000;
    await w.tick();
    expect(host.prs).toHaveLength(1);
    cancel(key);
    await w.tick();
    expect(host.prs[0]!.state).toBe('closed'); // it was recognised as our own
  });

  it('leaves a person\'s pull request on the branch alone, also after a cancel', async () => {
    const key = handIn();
    host.add({ ref: branchOf(key), draft: true, body: 'mine' });
    const w = watcher();
    await w.tick();
    cancel(key);
    await w.tick();
    expect(host.writes).toEqual([]);
  });

  it('does not open another one after a person closed it, over a new hand-in', async () => {
    const key = handIn();
    const w = watcher();
    await w.tick();
    host.prs[0]!.state = 'closed';
    core.reviewRequestChanges(key, { feedback: 'again' });
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(key, { summary: 'again', revision: { headSha: 'b'.repeat(40), baseSha: null, source: 'origin' } });
    await w.tick();
    await w.tick();
    expect(host.prs).toHaveLength(1);
  });

  it('retries a failed opening with a back-off, without touching the review', async () => {
    const key = handIn();
    host.fail = (m) => (m === 'POST' ? 500 : undefined);
    const w = watcher();
    await w.tick();
    expect(warnings.join('\n')).toMatch(new RegExp(`early:${key}.*backing off`));
    expect(core.getTask(key).status).toBe('in_review');
    host.fail = null;
    await w.tick();
    expect(host.prs).toHaveLength(0); // still inside the back-off
    clock += 3_600_000;
    await w.tick();
    expect(host.prs).toHaveLength(1);
  });

  it('a failed opening does not hold up the delivery after the approval', async () => {
    const key = handIn();
    host.fail = (m) => (m === 'POST' ? 500 : undefined);
    const w = watcher();
    await w.tick();
    host.fail = null;
    approve(key);
    await w.tick();
    expect(core.getTask(key).delivery).toMatchObject({ prState: 'open' });
    expect(host.prs[0]!.body).toContain('after its implementation review was approved');
  });
});

describe('after the approval', () => {
  it('the delivery follows the same pull request and never merges the draft', async () => {
    const key = handIn();
    const w = watcher();
    await w.tick();
    approve(key);
    await w.tick();
    await w.tick();
    expect(host.prs).toHaveLength(1);
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: '#41', prState: 'open' } });
    expect(host.writes.filter((x) => x.startsWith('PUT'))).toEqual([]);
    expect(host.prs[0]!.draft).toBe(true);
  });

  it('also when the approval lands while the draft is being opened', async () => {
    const key = handIn();
    host.before = (m, u) => { if (m === 'POST' && u.endsWith('/pulls')) { host.before = null; approve(key); } };
    const w = watcher();
    await w.tick();
    await w.tick();
    expect(host.prs).toHaveLength(1);
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: '#41' } });
  });

  it('an approval before the next poll opens a draft too: ready stays a person\'s decision', async () => {
    const key = handIn();
    approve(key);
    await watcher().tick();
    expect(host.prs).toEqual([expect.objectContaining({ draft: true })]);
  });

  it('a draft that a person closed before the approval does not send the task back', async () => {
    const key = handIn();
    const w = watcher();
    await w.tick();
    host.prs[0]!.state = 'closed';
    approve(key);
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', failure: null, delivery: { prId: '#42', prState: 'open' } });
  });
});

describe('a cancelled task', () => {
  async function opened() { const key = handIn(); const w = watcher(); await w.tick(); return { key, w, pr: host.prs[0]! }; }

  it('closes its draft once, with one line that does not publish the reason', async () => {
    const { key, w, pr } = await opened();
    cancel(key);
    await w.tick();
    await w.tick();
    expect(pr.state).toBe('closed');
    expect(pr.body.split(`Closed by AgentFactory: task ${key} was cancelled. The branch is kept.`)).toHaveLength(2);
    expect(pr.body).not.toContain('secret customer reason');
    expect(host.writes.filter((x) => x.startsWith('PATCH'))).toHaveLength(1);
    expect(host.writes.some((x) => x.startsWith('DELETE'))).toBe(false);
  });

  it('closes it when the cancel lands while the draft is being opened', async () => {
    const key = handIn();
    host.before = (m, u) => { if (m === 'POST' && u.endsWith('/pulls')) { host.before = null; cancel(key); } };
    const w = watcher();
    await w.tick();
    await w.tick();
    expect(host.prs[0]!.state).toBe('closed');
  });

  const others: Array<[string, (pr: Pr) => void]> = [
    ['was marked ready', (pr) => { pr.draft = false; }],
    ['lost its mark', (pr) => { pr.body = 'rewritten by a person'; }],
  ];
  it.each(others)('leaves a pull request that %s', async (_what, change) => {
    const { key, w, pr } = await opened();
    change(pr);
    cancel(key);
    await w.tick();
    await w.tick();
    expect(pr.state).toBe('open');
    expect(host.writes.filter((x) => x.startsWith('PATCH'))).toEqual([]);
  });

  it('adds no line to a draft that a person had closed already', async () => {
    const { key, w, pr } = await opened();
    pr.state = 'closed';
    cancel(key);
    await w.tick();
    expect(pr.body).not.toContain('Closed by AgentFactory');
  });

  it('tries a failed close again', async () => {
    const { key, w, pr } = await opened();
    cancel(key);
    host.fail = (m) => (m === 'PATCH' ? 502 : undefined);
    await w.tick();
    expect(pr.state).toBe('open');
    host.fail = null;
    clock += 3_600_000;
    await w.tick();
    expect(pr.state).toBe('closed');
  });

  it('leaves a draft that a person marks ready while its checks are being read', async () => {
    const { key, w, pr } = await opened();
    cancel(key);
    host.before = (_m, u) => { if (u.includes('/check-runs')) pr.draft = false; };
    await w.tick();
    expect(pr.state).toBe('open');
  });

  it('a close whose answer got lost is recognised, and not repeated', async () => {
    const { key, w, pr } = await opened();
    cancel(key);
    host.fail = (m) => (m === 'PATCH' ? 'lost answer' : undefined);
    await w.tick();
    host.fail = null;
    clock += 3_600_000;
    await w.tick();
    expect(pr.state).toBe('closed');
    expect(host.writes.filter((x) => x.startsWith('PATCH'))).toHaveLength(1);
    expect(core.listEarlyPrWork().filter((x) => x.action !== 'watch')).toEqual([]);
  });

  it('does not close when the task was reopened after the list was read', async () => {
    const { key, pr } = await opened();
    cancel(key);
    host.before = () => { host.before = null; core.updateStatus(key, 'queued', 'human'); };
    await watcher().tick();
    expect(pr.state).toBe('open');
  });

  it('a close that failed before the task was reopened leads to no second draft and no endless tries', async () => {
    const { key, w, pr } = await opened();
    cancel(key);
    host.fail = (m) => (m === 'PATCH' ? 502 : undefined);
    await w.tick();
    host.fail = null;
    core.updateStatus(key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(key, { summary: 'again', revision: { headSha: 'b'.repeat(40), baseSha: null, source: 'origin' } });
    clock += 3_600_000;
    const writes = host.writes.length;
    await w.tick();
    expect(host.prs).toHaveLength(1);
    expect(pr.state).toBe('open');
    expect(host.writes).toHaveLength(writes);
    expect(core.listEarlyPrWork().filter((x) => x.action !== 'watch')).toEqual([]);
  });

  const again = (key: string, sha: string) => {
    core.updateStatus(key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(key, { summary: 'again', revision: { headSha: sha.repeat(40), baseSha: null, source: 'origin' } });
  };

  it('a reopened task gets one new draft with its next hand-in, every time', async () => {
    const { key, w } = await opened();
    for (const sha of ['b', 'c']) {
      cancel(key);
      await w.tick();
      again(key, sha);
      await w.tick();
      await w.tick();
    }
    expect(host.prs.map((p) => p.state)).toEqual(['closed', 'closed', 'open']);
  });

  it('leaves a closed draft that a person opened again, and does not keep trying', async () => {
    const { key, w, pr } = await opened();
    cancel(key);
    await w.tick();
    pr.state = 'open';
    again(key, 'b');
    const writes = host.writes.length;
    await w.tick();
    await w.tick();
    expect(host.prs).toHaveLength(1);
    expect(host.writes).toHaveLength(writes);
    expect(core.listEarlyPrWork().filter((x) => x.action !== 'watch')).toEqual([]);
  });
});
