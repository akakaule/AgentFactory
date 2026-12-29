import { describe, it, expect, beforeEach } from 'vitest';
import { openCore, type Core } from '@agentfactory/core';
import { Watcher } from '../src/watcher.js';
import type { FetchJson, WatcherDeps } from '../src/types.js';
import { GH_ORIGIN, ADO_ORIGIN, makeConfig, makeDeps } from './helpers.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const REPO = 'https://api.github.com/repos/acme/widgets';

interface Pr { number: number; state: 'open' | 'closed'; draft: boolean; body: string; title: string; ref: string; headSha: string; merged_at: string | null }

/** A GitHub that keeps its pull requests, so a later tick sees what an earlier one did. */
function fakeHost() {
  const prs: Pr[] = [];
  const writes: string[] = [];
  const graphqlCalls: Array<{ url: string; query: string; variables: Record<string, unknown> }> = [];
  const host = {
    prs, writes, graphqlCalls,
    runs: [] as Array<{ name: string; status: string; conclusion: string | null; html_url?: string | null; details_url?: string | null }>,
    gqlOverride: null as ((vars: Record<string, unknown>) => { status: number; headers?: Record<string, string>; body: unknown } | undefined) | null,
    fail: null as ((method: string, url: string) => number | 'lost answer' | undefined) | null,
    before: null as ((method: string, url: string) => void) | null,
    add(pr: Partial<Pr> & { ref: string }): Pr {
      const p: Pr = { number: 40 + prs.length + 1, state: 'open', draft: false, body: '', title: 't', headSha: A, merged_at: null, ...pr };
      prs.push(p);
      return p;
    },
    fetchJson: (async (url, init) => {
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(init.body) as Record<string, unknown> : {};
      host.before?.(method, url);
      const outcome = host.fail?.(method, url);
      if (typeof outcome === 'number') return { status: outcome, headers: {}, body: { message: 'no' } };
      if (method !== 'GET') writes.push(`${method} ${url.startsWith(REPO) ? url.slice(REPO.length) : url}`);
      const answer = (status: number, b: unknown, headers: Record<string, string> = {}) => {
        if (outcome === 'lost answer') throw new Error('request timed out');
        return { status, headers, body: b };
      };
      const view = (p: Pr) => ({ number: p.number, node_id: `PR_${p.number}`, html_url: `https://github.com/acme/widgets/pull/${p.number}`, state: p.state, draft: p.draft, body: p.body, merged: p.merged_at !== null, merged_at: p.merged_at, head: { sha: p.headSha }, merge_commit_sha: null });
      const at = /\/pulls\/(\d+)$/.exec(url);
      const pr = at ? prs.find((p) => p.number === Number(at[1])) : undefined;
      if (method === 'POST' && url.endsWith('/graphql')) {
        const vars = (body.variables ?? {}) as Record<string, unknown>;
        graphqlCalls.push({ url, query: String(body.query ?? ''), variables: vars });
        const custom = host.gqlOverride?.(vars);
        if (custom) return answer(custom.status, custom.body, custom.headers);
        const match = /^PR_(\d+)$/.exec(String(vars.id ?? ''));
        const target = match ? prs.find((p) => p.number === Number(match[1])) : undefined;
        if (!target) return answer(200, { errors: [{ type: 'NOT_FOUND', message: 'not found' }] });
        target.draft = false;
        return answer(200, { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
      }
      if (method === 'PUT' && /\/pulls\/(\d+)\/merge$/.test(url)) {
        const num = Number(/\/pulls\/(\d+)\/merge$/.exec(url)![1]);
        const target = prs.find((p) => p.number === num)!;
        target.merged_at = '2030-01-01T00:00:00Z';
        target.state = 'closed';
        return answer(200, { merged: true });
      }
      if (method === 'GET' && url === REPO) return answer(200, { default_branch: 'main' });
      if (method === 'GET' && url.startsWith(`${REPO}/pulls?head=`)) return answer(200, prs.filter((p) => url.includes(encodeURIComponent(`acme:${p.ref}`))).map(view));
      if (method === 'POST' && url === `${REPO}/pulls`) {
        if (prs.some((p) => p.ref === body.head && p.state === 'open')) return answer(422, { errors: [{ message: 'A pull request already exists for acme:x.' }] });
        return answer(201, view(host.add({ ref: String(body.head), draft: body.draft === true, body: String(body.body), title: String(body.title) })));
      }
      if (method === 'PATCH' && pr) { Object.assign(pr, body); return answer(200, view(pr)); }
      if (method === 'GET' && pr) return answer(200, view(pr));
      if (url.includes('/check-suites')) return answer(200, { check_suites: [] });
      if (url.includes('/check-runs')) return answer(200, { check_runs: host.runs });
      if (url.includes('/status')) return answer(200, { statuses: [] });
      throw new Error(`unrouted ${method} ${url}`);
    }) as FetchJson,
  };
  return host;
}

let core: Core;
let host: ReturnType<typeof fakeHost>;
let clock: number;
let logs: string[];
let warnings: string[];

beforeEach(() => {
  core = openCore(':memory:', { resolveOrigin: () => GH_ORIGIN });
  core.updateWorkspace('default', { draftAtReview: true });
  host = fakeHost();
  clock = Date.now();
  logs = [];
  warnings = [];
});

const watcher = (deps: Partial<WatcherDeps> = {}, config = makeConfig()) => new Watcher(config, makeDeps(core, host.fetchJson, {
  now: () => clock, console: { log: (m: string) => logs.push(m), warn: (m: string) => warnings.push(m), error: (...m: unknown[]) => warnings.push(m.join(' ')) }, ...deps,
}));

function handIn(summary = 'The list keeps its order.'): string {
  const t = core.createTask({ title: 'Keep the order', spec: 's', acceptanceCriteria: 'a' });
  core.updateStatus(t.key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'w', taskKey: t.key });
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
    core.claimNextTask({ claimedBy: 'w', taskKey: key });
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
  it('sets its own early draft ready once via GraphQL without changing the PR text, waits for checks, and leaves merging to mergePullRequests', async () => {
    const key = handIn();
    host.runs = [{ name: 'ci', status: 'in_progress', conclusion: null }];
    const w = watcher({}, makeConfig({ mergePullRequests: true }));
    await w.tick();
    const bodyBefore = host.prs[0]!.body;
    approve(key);
    await w.tick();
    await w.tick();
    expect(host.prs).toHaveLength(1);
    expect(host.prs[0]!.draft).toBe(false);
    expect(host.prs[0]!.body).toBe(bodyBefore);
    expect(host.graphqlCalls).toEqual([expect.objectContaining({ url: 'https://api.github.com/graphql', variables: { id: 'PR_41' } })]);
    // Ready PR still waits for checks to pass before merging.
    expect(host.writes.filter((x) => x.startsWith('PUT'))).toEqual([]);
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: '#41', prState: 'open', checksState: 'pending' } });
    // Once checks pass, mergePullRequests: true merges on the next delivery poll.
    host.runs = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
    await w.tick();
    expect(host.writes.filter((x) => x.startsWith('PUT'))).toHaveLength(1);
  });

  it('also sets ready when the approval lands while the draft is being opened', async () => {
    const key = handIn();
    host.before = (m, u) => { if (m === 'POST' && u.endsWith('/pulls')) { host.before = null; approve(key); } };
    const w = watcher();
    await w.tick();
    await w.tick();
    expect(host.prs).toHaveLength(1);
    expect(host.prs[0]!.draft).toBe(false);
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: '#41' } });
  });

  it('an approval before the next poll opens a ready PR when draftPullRequests is off, and a draft when it is on', async () => {
    const k1 = handIn();
    approve(k1);
    await watcher().tick();
    expect(host.prs[0]!.draft).toBe(false);

    const k2 = handIn();
    approve(k2);
    await watcher({}, makeConfig({ draftPullRequests: true })).tick();
    expect(host.prs[1]!.draft).toBe(true);
    // Even if draftPullRequests is later turned off, a PR opened by draftPullRequests stays a draft.
    await watcher({}, makeConfig({ draftPullRequests: false })).tick();
    expect(host.prs[1]!.draft).toBe(true);
    expect(host.graphqlCalls).toEqual([]);
  });

  it('with draftPullRequests on, sets the early draft ready after approval while a PR opened after approval stays a draft, and never merges when mergePullRequests is off', async () => {
    host.runs = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
    const w = watcher({}, makeConfig({ draftPullRequests: true, mergePullRequests: false }));
    // Early draft opened at review -> set ready after approval, never merged with mergePullRequests off.
    const kEarly = handIn();
    await w.tick();
    expect(host.prs[0]!.draft).toBe(true);
    approve(kEarly);
    await w.tick();
    await w.tick();
    expect(host.prs[0]!.draft).toBe(false);
    expect(host.graphqlCalls).toEqual([expect.objectContaining({ variables: { id: 'PR_41' } })]);
    expect(host.writes.filter((x) => x.startsWith('PUT'))).toEqual([]);

    // PR opened AFTER approval under draftPullRequests -> stays a draft, never marked ready or merged.
    const kLate = handIn();
    approve(kLate);
    await w.tick();
    await w.tick();
    expect(host.prs[1]!.draft).toBe(true);
    expect(host.graphqlCalls).toHaveLength(1);
    expect(host.writes.filter((x) => x.startsWith('PUT'))).toEqual([]);
  });

  it('two watchers racing on the same approval claim once and send GraphQL exactly once', async () => {
    const key = handIn();
    const w1 = watcher();
    const w2 = watcher();
    await w1.tick();
    approve(key);
    let release!: () => void;
    const barrier = new Promise<void>((r) => { release = r; });
    let hits = 0;
    const syncedFetch: FetchJson = async (url, init) => {
      const res = await host.fetchJson(url, init);
      if ((init.method ?? 'GET') === 'GET' && url.endsWith('/pulls/41')) {
        if (++hits === 2) release();
        await barrier;
      }
      return res;
    };
    const r1 = watcher({ fetchJson: syncedFetch });
    const r2 = watcher({ fetchJson: syncedFetch });
    await Promise.all([r1.tick(), r2.tick()]);
    expect(host.prs[0]!.draft).toBe(false);
    expect(host.graphqlCalls).toHaveLength(1);
    expect(logs.some((l) => l.includes('no longer applies'))).toBe(true);
    // Person restores draft afterwards -> neither watcher sets it ready again.
    host.prs[0]!.draft = true;
    await r1.tick();
    await watcher().tick();
    expect(host.prs[0]!.draft).toBe(true);
    expect(host.graphqlCalls).toHaveLength(1);
  });

  it('a claim error aborts before GraphQL, and a GraphQL failure after claiming never retries', async () => {
    const key = handIn();
    let failClaim = false;
    const w = watcher({
      core: {
        ...core,
        recordEarlyPr: (k, input) => {
          if (failClaim && input.readyHead) { failClaim = false; throw new Error('transient board write error'); }
          return core.recordEarlyPr(k, input);
        },
      },
    });
    await w.tick();
    approve(key);
    failClaim = true;
    await w.tick();
    // Claim failed before GraphQL -> nothing sent yet, draft stays open for retry.
    expect(host.graphqlCalls).toEqual([]);
    expect(host.prs[0]!.draft).toBe(true);
    // Retry succeeds: claims once, sends GraphQL once.
    clock += 3_600_000;
    await w.tick();
    expect(host.graphqlCalls).toHaveLength(1);
    expect(host.prs[0]!.draft).toBe(false);
    expect(core.getTask(key).activity.filter((a) => a.type === 'comment' && a.body.includes('not confirmed'))).toEqual([]);
  });

  it('a slow second watcher recording open cannot overwrite left and trigger a second GraphQL call', async () => {
    const key = handIn();
    const s = core.getTask(key).submission!;
    const { mark } = core.reserveEarlyPr(key, s.id);
    const w1 = watcher();
    await w1.tick();
    approve(key);
    await w1.tick();
    expect(host.prs[0]!.draft).toBe(false);
    expect(host.graphqlCalls).toHaveLength(1);
    // Slow second watcher tries to record open with the shared mark after W1 already claimed left.
    expect(() => core.recordEarlyPr(key, { mark, state: 'open', prId: '#41', prUrl: 'https://github.com/acme/widgets/pull/41' })).toThrow();
    host.prs[0]!.draft = true;
    await watcher().tick();
    expect(host.prs[0]!.draft).toBe(true);
    expect(host.graphqlCalls).toHaveLength(1);
  });

  it('treats a 200 GraphQL success with x-ratelimit-remaining: 0 as ready with no failure note', async () => {
    const key = handIn();
    const w = watcher();
    await w.tick();
    approve(key);
    host.gqlOverride = () => {
      host.prs[0]!.draft = false;
      return { status: 200, headers: { 'x-ratelimit-remaining': '0' }, body: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } } };
    };
    await w.tick();
    expect(host.prs[0]!.draft).toBe(false);
    expect(core.getTask(key).activity.filter((a) => a.type === 'comment' && a.body.includes('not confirmed'))).toEqual([]);
  });

  it('never sets early draft #41 ready when a resubmission links #42 at the same head', async () => {
    const key = handIn();
    const w = watcher();
    await w.tick();
    host.add({ ref: branchOf(key), draft: true, body: 'replacement PR', headSha: A }); // #42
    core.reviewRequestChanges(key, { feedback: 're-link' });
    core.claimNextTask({ claimedBy: 'w', taskKey: key });
    core.submitResult(key, {
      summary: 'linked #42',
      links: [{ kind: 'pr', label: 'PR #42', url: 'https://github.com/acme/widgets/pull/42' }],
      revision: { headSha: A, baseSha: null, source: 'origin' },
    });
    approve(key);
    await w.tick();
    expect(host.prs[0]!.draft).toBe(true);
    expect(host.prs[1]!.draft).toBe(true);
    expect(host.graphqlCalls).toEqual([]);
  });

  it('cancelling or pulling back during the GitHub GET refuses the claim before GraphQL', async () => {
    const kPull = handIn();
    const w = watcher();
    await w.tick();
    approve(kPull);
    host.before = (m, u) => { if (m === 'GET' && u.endsWith('/pulls/41')) { host.before = null; core.updateStatus(kPull, 'queued', 'human'); } };
    await w.tick();
    expect(host.prs[0]!.draft).toBe(true);
    expect(host.graphqlCalls).toEqual([]);

    const kCancel = handIn();
    await w.tick();
    approve(kCancel);
    host.before = (m, u) => { if (m === 'GET' && u.endsWith('/pulls/42')) { host.before = null; cancel(kCancel); } };
    await w.tick();
    expect(host.prs[1]!.draft).toBe(true);
    expect(host.graphqlCalls).toEqual([]);
    // Draft stayed ours so the next tick closes it for the cancel.
    await w.tick();
    expect(host.prs[1]!.state).toBe('closed');
  });

  it('an expired token (401 on GET) leaves no note and retries after token renewal', async () => {
    const key = handIn();
    const w = watcher();
    await w.tick();
    approve(key);
    host.fail = (m, u) => (m === 'GET' && u.endsWith('/pulls/41') ? 401 : undefined);
    await w.tick();
    expect(host.prs[0]!.draft).toBe(true);
    expect(host.graphqlCalls).toEqual([]);
    expect(core.getTask(key).activity.filter((a) => a.type === 'comment' && a.body.includes('could not be set ready'))).toEqual([]);
    // Token renewed -> next poll after backoff sets the draft ready.
    host.fail = null;
    clock += 3_600_000;
    await w.tick();
    expect(host.prs[0]!.draft).toBe(false);
    expect(host.graphqlCalls).toHaveLength(1);
  });

  it('a head mismatch keeps the draft ours (logs once per approval, still closes on cancel and watches CI after resubmission)', async () => {
    // Case 1: head mismatch -> one log line across rounds, cancel still closes it.
    const k1 = handIn();
    const w = watcher();
    await w.tick();
    host.prs[0]!.headSha = B;
    logs.length = 0;
    approve(k1);
    await w.tick();
    await w.tick();
    expect(host.graphqlCalls).toEqual([]);
    expect(logs.filter((l) => l.includes(`${k1}: left early draft PR #41`))).toHaveLength(1);
    cancel(k1);
    await w.tick();
    expect(host.prs[0]!.state).toBe('closed');

    // Case 2: head mismatch -> pull back and resubmit B -> CI watch resumes and approving B sets it ready.
    const k2 = handIn();
    await w.tick();
    host.prs[1]!.headSha = B;
    approve(k2);
    await w.tick();
    expect(host.graphqlCalls).toEqual([]);
    core.updateStatus(k2, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w', taskKey: k2 });
    core.submitResult(k2, { summary: 'pushed B', revision: { headSha: B, baseSha: null, source: 'origin' } });
    expect(core.listEarlyPrWork()).toContainEqual(expect.objectContaining({ action: 'watch', key: k2, headSha: B }));
    approve(k2);
    await w.tick();
    expect(host.prs[1]!.draft).toBe(false);
    expect(host.graphqlCalls).toHaveLength(1);
  });

  it('leaves a person\'s draft PR on the branch alone after approval, and leaves our ready PR open if the task is later cancelled', async () => {
    const kPerson = handIn();
    host.add({ ref: branchOf(kPerson), draft: true, body: 'opened by human' });
    const w = watcher({}, makeConfig({ mergePullRequests: false }));
    await w.tick();
    approve(kPerson);
    await w.tick();
    expect(host.prs[0]!.draft).toBe(true);
    expect(host.graphqlCalls).toEqual([]);

    const kCancel = handIn();
    await w.tick();
    approve(kCancel);
    await w.tick();
    expect(host.prs[1]!.draft).toBe(false);
    cancel(kCancel);
    await w.tick();
    expect(host.prs[1]!.state).toBe('open');
  });

  it('stays a draft if a person converts it back to draft afterwards, also after a watcher restart', async () => {
    const key = handIn();
    const w = watcher();
    await w.tick();
    approve(key);
    await w.tick();
    expect(host.prs[0]!.draft).toBe(false);
    expect(host.graphqlCalls).toHaveLength(1);
    host.prs[0]!.draft = true;
    await w.tick();
    await watcher().tick();
    expect(host.prs[0]!.draft).toBe(true);
    expect(host.graphqlCalls).toHaveLength(1);
  });

  it('never sets ready when the task was pulled back or sent back by CI', async () => {
    const k1 = handIn();
    const w = watcher();
    await w.tick();
    approve(k1);
    core.updateStatus(k1, 'queued', 'human');
    await w.tick();
    expect(host.prs[0]!.draft).toBe(true);

    const k2 = handIn();
    await w.tick();
    host.runs = [{ name: 'ci', status: 'completed', conclusion: 'failure' }];
    approve(k2);
    await w.tick();
    expect(core.getTask(k2).status).toBe('queued');
    expect(host.prs[1]!.draft).toBe(true);
    expect(host.graphqlCalls).toEqual([]);
  });

  it('never sets ready if pulled back between listing work and mutating', async () => {
    const key = handIn();
    const w = watcher({
      core: {
        ...core,
        listEarlyPrWork: (opts) => {
          const items = core.listEarlyPrWork(opts);
          if (items.some((i) => i.action === 'ready')) core.updateStatus(key, 'queued', 'human');
          return items;
        },
      },
    });
    await w.tick();
    approve(key);
    await w.tick();
    expect(host.prs[0]!.draft).toBe(true);
    expect(host.graphqlCalls).toEqual([]);
  });

  const leftCases: Array<[string, (pr: Pr) => void, Partial<Parameters<typeof makeConfig>[0]>?]> = [
    ['our mark was removed', (pr) => { pr.body = 'rewritten by a person'; }],
    ['it was already marked ready', (pr) => { pr.draft = false; }],
    ['it was closed', (pr) => { pr.state = 'closed'; }, { createPullRequests: false }],
  ];
  it.each(leftCases)('leaves the PR alone with one log line when %s', async (_what, mutate, cfg) => {
    const key = handIn();
    await watcher().tick();
    mutate(host.prs[0]!);
    logs.length = 0;
    approve(key);
    const w = watcher({}, makeConfig(cfg));
    await w.tick();
    await w.tick();
    expect(host.graphqlCalls).toEqual([]);
    const leftLogs = logs.filter((l) => l.includes(`${key}: left early draft PR #41`));
    expect(leftLogs).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it.each([
    ['HTTP 401', () => ({ status: 401, body: { message: 'Bad credentials' } }), '(HTTP 401)'],
    ['HTTP 403', () => ({ status: 403, body: { message: 'Resource not accessible by integration' } }), '(HTTP 403)'],
    ['GraphQL FORBIDDEN', () => ({ status: 200, body: { errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] } }), '(HTTP 200)'],
    ['GraphQL RATE_LIMITED', () => ({ status: 200, body: { errors: [{ type: 'RATE_LIMITED', message: 'slow down' }] } }), '(HTTP 200)'],
    ['network error', () => 'network' as const, '(no answer)'],
  ])('an unconfirmed GraphQL outcome after claiming (%s) posts one honest note and never retries', async (_kind, reply, expectedSuffix) => {
    const key = handIn();
    const w = watcher();
    await w.tick();
    approve(key);
    const out = reply();
    if (out === 'network') host.gqlOverride = () => { throw new Error('ECONNREFUSED'); };
    else host.gqlOverride = () => out;
    await w.tick();
    await w.tick();
    clock += 3_600_000;
    await watcher().tick();
    expect(host.prs[0]!.draft).toBe(true);
    expect(host.graphqlCalls).toHaveLength(1);
    expect(warnings).toEqual([]);
    const task = core.getTask(key);
    expect(task.failure).toBeNull();
    const expected = `It is not confirmed that early draft PR #41 was set ready: check it on GitHub and mark it ready there if needed ${expectedSuffix}.`;
    const notes = task.activity.filter((a) => a.type === 'comment' && a.body === expected);
    expect(notes).toHaveLength(1);
  });

  it('posts GraphQL to /api/graphql on GitHub Enterprise (/api/v3)', async () => {
    const key = handIn();
    const ghe = makeConfig({ github: { apiBase: 'https://ghe.example.com/api/v3', tokenEnv: 'GITHUB_TOKEN', tokenCommands: {}, tokenCommandTtlSeconds: 3000 } });
    const gheFetch: FetchJson = (url, init) => host.fetchJson(url.replace('https://ghe.example.com/api/v3', 'https://api.github.com'), init);
    const w = watcher({ fetchJson: gheFetch }, ghe);
    await w.tick();
    approve(key);
    await w.tick();
    expect(host.prs[0]!.draft).toBe(false);
    expect(host.graphqlCalls).toEqual([expect.objectContaining({ url: 'https://ghe.example.com/api/graphql' })]);
  });

  it('a draft that a person closed before the approval does not send the task back', async () => {
    const key = handIn();
    const w = watcher();
    await w.tick();
    host.prs[0]!.state = 'closed';
    approve(key);
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', failure: null, delivery: { prId: '#42', prState: 'open' } });
    expect(host.graphqlCalls).toEqual([]);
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
    core.claimNextTask({ claimedBy: 'w', taskKey: key });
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
    core.claimNextTask({ claimedBy: 'w', taskKey: key });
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
