import { describe, it, expect } from 'vitest';
import { parseRemoteUrl, type Core } from '@agentfactory/core';
import { Watcher } from '../src/watcher.js';
import { makeGitHubProvider } from '../src/providers/github.js';
import { makeAzdoProvider } from '../src/providers/azdo.js';
import type { FetchJson, FetchResponse } from '../src/types.js';
import { ADO_ORIGIN, GH_ORIGIN, ghPr, makeConfig, makeCore, makeDeps } from './helpers.js';

const HEAD_1 = '1'.repeat(40);
const HEAD_2 = '2'.repeat(40);
const HEAD_3 = '3'.repeat(40);
const REBASED = '4'.repeat(40);
const MERGE_1 = 'a'.repeat(40);
const MERGE_2 = 'b'.repeat(40);
const MERGE_3 = 'c'.repeat(40);

const GH_REPO = 'https://api.github.com/repos/acme/widgets';
const ADO_BASE = 'https://dev.azure.com/acme/Widgets/_apis/git/repositories/widgets';

interface Call { method: string; url: string; body: unknown }

function apiFake(handler: (method: string, url: string, body: unknown) => Partial<FetchResponse> | undefined): FetchJson & { calls: Call[] } {
  const calls: Call[] = [];
  const fn = (async (url, init) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) as unknown : undefined;
    calls.push({ method, url, body });
    const res = handler(method, url, body);
    if (!res) throw new Error(`apiFake: unrouted ${method} ${url}`);
    return { status: 200, headers: {}, body: null, ...res };
  }) as FetchJson & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

function submitAndApprove(
  core: Core, key: string, headSha: string, summary = 'done',
  links?: Array<{ kind: 'pr'; label: string; url: string }>,
): void {
  const sub = core.submitResult(key, { summary, revision: { headSha, source: 'origin' }, ...(links ? { links } : {}) }).submission!;
  expect(core.reviewApprove(key, null, null, { submissionId: sub.id, headSha }).status).toBe('delivering');
}

const adoPr = (id: number, status: string, headSha: string, mergeCommitSha: string | null = null) => ({
  pullRequestId: id,
  status,
  mergeStatus: 'succeeded',
  lastMergeSourceCommit: { commitId: headSha },
  lastMergeCommit: mergeCommitSha ? { commitId: mergeCommitSha } : null,
  repository: { id: 'repo-guid', project: { id: 'proj-guid' } },
});

const greenRuns = { check_runs: [{ name: 'build', status: 'completed', conclusion: 'success', html_url: null, details_url: null }] };
const greenAdoStatuses = { value: [{ state: 'succeeded', context: { name: 'Build' } }] };

describe('reopened task must not complete from a spent pull request', () => {
  it('GitHub: merge PR #10 (with historical pr link kept), reopen, push new head, re-approve → opens #11 and #11 completes the task', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Ship widget', spec: 'spec', acceptanceCriteria: 'ac' });
    core.updateStatus(t.key, 'queued', 'human');
    const firstClaim = core.claimNextTask({ claimedBy: 'worker-1' })!;
    const pr10Url = 'https://github.com/acme/widgets/pull/10';
    // Legacy/submitted PR link for #10 stays on the task across reopens.
    submitAndApprove(core, t.key, HEAD_1, 'first implementation', [{ kind: 'pr', label: '#10', url: pr10Url }]);

    const prs: Array<Record<string, unknown>> = [
      ghPr({ number: 10, html_url: pr10Url, state: 'closed', merged: true, merged_at: '2026-10-28T00:00:00Z', head: { sha: HEAD_1 }, merge_commit_sha: MERGE_1 }),
    ];
    let nextNumber = 11;
    let currentHead = HEAD_1;
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url === GH_REPO) return { body: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) return { body: [...prs].reverse() };
      const single = method === 'GET' ? /\/pulls\/(\d+)$/.exec(url) : null;
      if (single) return { body: prs.find((p) => p.number === Number(single[1])) };
      if (method === 'POST' && url === `${GH_REPO}/pulls`) {
        const num = nextNumber++;
        const pr = ghPr({ number: num, html_url: `https://github.com/acme/widgets/pull/${num}`, head: { sha: currentHead }, merge_commit_sha: null });
        prs.push(pr);
        return { status: 201, body: pr };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.includes('/status')) return { body: { statuses: [] } };
      if (method === 'GET' && url.includes('/check-suites')) return { body: { check_suites: [] } };
      if (method === 'PATCH' && /\/pulls\/\d+$/.test(url)) return { body: {} };
      return undefined;
    });
    const w = new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(core, fetchJson));

    // Round 1: PR #10 completes the task.
    await w.tick();
    expect(core.getTask(t.key).status).toBe('done');

    // Reopen, push new commits to the same branch (no new pr link — #10 link still present), approve again.
    core.updateStatus(t.key, 'queued', 'human');
    const secondClaim = core.claimNextTask({ claimedBy: 'worker-2' })!;
    expect(secondClaim.branch).toBe(firstClaim.branch);
    currentHead = HEAD_2;
    submitAndApprove(core, t.key, HEAD_2, 'follow-up commits after reopen');
    expect(core.getTask(t.key).links.some((l) => l.kind === 'pr' && l.url === pr10Url)).toBe(true);
    expect(core.getTask(t.key).delivery).toMatchObject({ prUrl: null, spentPrs: ['#10'] });

    // Round 2: GitHub still lists merged PR #10; watcher skips it (no compare calls) and opens PR #11.
    await w.tick();
    expect(core.getTask(t.key)).toMatchObject({
      status: 'delivering',
      delivery: { prId: '#11', prUrl: 'https://github.com/acme/widgets/pull/11', prState: 'open', spentPrs: ['#10'] },
    });
    expect(fetchJson.calls.some((c) => c.url.includes('/compare/'))).toBe(false);
    expect(fetchJson.calls.filter((c) => c.method === 'POST' && c.url === `${GH_REPO}/pulls`)).toHaveLength(1);

    // Merging PR #11 completes the task even while the historical #10 pr link is still on the task.
    prs[1] = ghPr({ number: 11, html_url: 'https://github.com/acme/widgets/pull/11', state: 'closed', merged: true, merged_at: '2026-10-29T00:00:00Z', head: { sha: HEAD_2 }, merge_commit_sha: MERGE_2 });
    await w.tick();
    expect(core.getTask(t.key)).toMatchObject({
      status: 'done',
      delivery: { prId: '#11', prUrl: 'https://github.com/acme/widgets/pull/11', prState: 'merged' },
    });
  });

  it('Azure DevOps: complete PR !10 (with historical pr link kept), reopen, push new head, re-approve → opens !11 and !11 finishes the task', async () => {
    const core = makeCore(ADO_ORIGIN);
    const t = core.createTask({ title: 'Ship widget', spec: 'spec', acceptanceCriteria: 'ac' });
    core.updateStatus(t.key, 'queued', 'human');
    const firstClaim = core.claimNextTask({ claimedBy: 'worker-1' })!;
    const pr10Url = 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/10';
    submitAndApprove(core, t.key, HEAD_1, 'first implementation', [{ kind: 'pr', label: '!10', url: pr10Url }]);

    const prs: Array<Record<string, unknown>> = [adoPr(10, 'completed', HEAD_1, MERGE_1)];
    let nextId = 11;
    let currentHead = HEAD_1;
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${ADO_BASE}?`)) return { body: { defaultBranch: 'refs/heads/main' } };
      if (method === 'GET' && url.startsWith(`${ADO_BASE}/pullrequests?searchCriteria`)) return { body: { value: [...prs].reverse() } };
      const single = method === 'GET' ? /\/pullrequests\/(\d+)\?/.exec(url) : null;
      if (single) return { body: prs.find((p) => p.pullRequestId === Number(single[1])) };
      if (method === 'POST' && url.startsWith(`${ADO_BASE}/pullrequests?`)) {
        const pr = adoPr(nextId++, 'active', currentHead);
        prs.push(pr);
        return { status: 201, body: pr };
      }
      if (method === 'GET' && url.includes('/statuses')) return { body: greenAdoStatuses };
      if (method === 'GET' && url.includes('/_apis/policy/evaluations?')) return { body: { value: [] } };
      if (method === 'PATCH' && /\/pullrequests\/\d+\?/.test(url)) return { body: {} };
      return undefined;
    });
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN }));

    // Round 1: PR !10 completes the task.
    await w.tick();
    expect(core.getTask(t.key).status).toBe('done');

    // Reopen, push new commits (old !10 link still on task), approve again.
    core.updateStatus(t.key, 'queued', 'human');
    const secondClaim = core.claimNextTask({ claimedBy: 'worker-2' })!;
    expect(secondClaim.branch).toBe(firstClaim.branch);
    currentHead = HEAD_2;
    submitAndApprove(core, t.key, HEAD_2, 'follow-up commits after reopen');
    expect(core.getTask(t.key).links.some((l) => l.kind === 'pr' && l.url === pr10Url)).toBe(true);
    expect(core.getTask(t.key).delivery).toMatchObject({ prUrl: null, spentPrs: ['!10'] });

    // Round 2: Azure DevOps still lists completed PR !10; watcher skips it and opens PR !11.
    await w.tick();
    expect(core.getTask(t.key)).toMatchObject({
      status: 'delivering',
      delivery: { prId: '!11', prUrl: 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/11', prState: 'open', spentPrs: ['!10'] },
    });
    expect(fetchJson.calls.some((c) => c.url.includes('/diffs/commits'))).toBe(false);
    expect(fetchJson.calls.filter((c) => c.method === 'POST' && c.url.startsWith(`${ADO_BASE}/pullrequests?`))).toHaveLength(1);

    // Completing PR !11 finishes the reopened task even while the historical !10 pr link remains.
    prs[1] = adoPr(11, 'completed', HEAD_2, MERGE_2);
    await w.tick();
    expect(core.getTask(t.key)).toMatchObject({
      status: 'done',
      delivery: { prId: '!11', prUrl: 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/11', prState: 'merged' },
    });
  });

  it('reopened twice: both #10 and #11 are spent, so watcher opens #12 and #12 completes the task', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Ship thrice', spec: 'spec', acceptanceCriteria: 'ac' });
    const prs: Array<Record<string, unknown>> = [];
    let nextNumber = 10;
    let currentHead = HEAD_1;
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url === GH_REPO) return { body: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) return { body: [...prs].reverse() };
      const single = method === 'GET' ? /\/pulls\/(\d+)$/.exec(url) : null;
      if (single) return { body: prs.find((p) => p.number === Number(single[1])) };
      if (method === 'POST' && url === `${GH_REPO}/pulls`) {
        const num = nextNumber++;
        const pr = ghPr({ number: num, html_url: `https://github.com/acme/widgets/pull/${num}`, head: { sha: currentHead } });
        prs.push(pr);
        return { status: 201, body: pr };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.includes('/status')) return { body: { statuses: [] } };
      if (method === 'GET' && url.includes('/check-suites')) return { body: { check_suites: [] } };
      if (method === 'PATCH' && /\/pulls\/\d+$/.test(url)) return { body: {} };
      return undefined;
    });
    const w = new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(core, fetchJson));

    for (const [idx, [head, mergeSha]] of ([[HEAD_1, MERGE_1], [HEAD_2, MERGE_2], [HEAD_3, MERGE_3]] as const).entries()) {
      core.updateStatus(t.key, 'queued', 'human');
      core.claimNextTask({ claimedBy: `worker-${idx + 1}` });
      currentHead = head;
      submitAndApprove(core, t.key, head, `round ${idx + 1}`);
      await w.tick();
      const num = 10 + idx;
      expect(core.getTask(t.key)).toMatchObject({ status: 'delivering', delivery: { prId: `#${num}`, prState: 'open' } });
      prs[idx] = ghPr({ number: num, html_url: `https://github.com/acme/widgets/pull/${num}`, state: 'closed', merged: true, merged_at: '2026-10-28T00:00:00Z', head: { sha: head }, merge_commit_sha: mergeSha });
      await w.tick();
      expect(core.getTask(t.key)).toMatchObject({ status: 'done', delivery: { prId: `#${num}`, prState: 'merged' } });
    }
    expect(fetchJson.calls.filter((c) => c.method === 'POST' && c.url === `${GH_REPO}/pulls`)).toHaveLength(3);
  });

  it('a rebase merge after approval counts without extra host requests', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Rebased', spec: 'spec', acceptanceCriteria: 'ac' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'worker-1' });
    submitAndApprove(core, t.key, HEAD_1);

    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return { body: [ghPr({ number: 12, html_url: 'https://github.com/acme/widgets/pull/12', state: 'closed', merged: true, merged_at: '2026-10-28T00:00:00Z', head: { sha: REBASED }, merge_commit_sha: MERGE_2 })] };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.includes('/status')) return { body: { statuses: [] } };
      if (method === 'GET' && url.includes('/check-suites')) return { body: { check_suites: [] } };
      return undefined;
    });
    await new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(core, fetchJson)).tick();
    expect(core.getTask(t.key)).toMatchObject({ status: 'done', delivery: { prId: '#12', prState: 'merged' } });
    expect(fetchJson.calls.some((c) => c.url.includes('/compare/'))).toBe(false);
  });

  it('an old watcher against the new board stays delivering and never marks the reopened task done', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Old watcher', spec: 'spec', acceptanceCriteria: 'ac' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'worker-1' });
    submitAndApprove(core, t.key, HEAD_1);
    core.recordDeliveryCheck(t.key, { prUrl: 'https://github.com/acme/widgets/pull/10', prId: '#10', prState: 'merged', checksState: 'passing', headSha: HEAD_1 });
    expect(core.getTask(t.key).status).toBe('done');

    // Reopen and re-approve.
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'worker-2' });
    submitAndApprove(core, t.key, HEAD_2, 'reopened work');

    // Simulate an older watcher that ignores delivery.spentPrs and polls the old merged PR #10.
    const oldWatcherCore = {
      ...core,
      getTask: (key: string) => {
        const d = core.getTask(key);
        if (!d.delivery) return d;
        const { spentPrs: _ignored, ...rest } = d.delivery;
        return { ...d, delivery: rest };
      },
    } as Core;
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return { body: [ghPr({ number: 10, html_url: 'https://github.com/acme/widgets/pull/10', state: 'closed', merged: true, merged_at: '2026-10-28T00:00:00Z', head: { sha: HEAD_1 } })] };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.includes('/status')) return { body: { statuses: [] } };
      if (method === 'GET' && url.includes('/check-suites')) return { body: { check_suites: [] } };
      return undefined;
    });
    const w = new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(oldWatcherCore, fetchJson));
    await w.tick();
    await w.tick();

    expect(core.getTask(t.key)).toMatchObject({ status: 'delivering', delivery: { prUrl: null, prState: 'unknown', spentPrs: ['#10'] } });
  });

  it('a new watcher against an old board (no spentPrs on delivery) behaves as today', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Old board', spec: 'spec', acceptanceCriteria: 'ac' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'worker-1' });
    submitAndApprove(core, t.key, HEAD_1);

    const oldBoardCore = {
      ...core,
      getTask: (key: string) => {
        const d = core.getTask(key);
        if (!d.delivery) return d;
        const { spentPrs: _omitted, ...rest } = d.delivery;
        return { ...d, delivery: rest };
      },
    } as Core;
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return { body: [ghPr({ number: 42, html_url: 'https://github.com/acme/widgets/pull/42', state: 'closed', merged: true, merged_at: '2026-10-28T00:00:00Z', head: { sha: HEAD_1 } })] };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.includes('/status')) return { body: { statuses: [] } };
      if (method === 'GET' && url.includes('/check-suites')) return { body: { check_suites: [] } };
      return undefined;
    });
    await new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(oldBoardCore, fetchJson)).tick();
    expect(core.getTask(t.key)).toMatchObject({ status: 'done', delivery: { prId: '#42', prState: 'merged' } });
  });

  it('providers fall back from a spent linked prUrl to the branch search on both GitHub and Azure DevOps', async () => {
    const ghFetch = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return { body: [ghPr({ number: 10, state: 'closed', merged: true, merged_at: '2026-10-28T00:00:00Z' }), ghPr({ number: 11, html_url: 'https://github.com/acme/widgets/pull/11', state: 'open' })] };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.includes('/status')) return { body: { statuses: [] } };
      if (method === 'GET' && url.includes('/check-suites')) return { body: { check_suites: [] } };
      return undefined;
    });
    const gh = makeGitHubProvider({ fetchJson: ghFetch, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    const ghRes = await gh.check(parseRemoteUrl(GH_ORIGIN)!, 'feature/x', 'https://github.com/acme/widgets/pull/10', { postMergeChecks: false, spentPrs: ['#10'] });
    expect(ghRes.pr).toMatchObject({ id: '#11', state: 'open' });
    expect(ghFetch.calls.some((c) => c.url.endsWith('/pulls/10'))).toBe(false);

    const adoFetch = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${ADO_BASE}/pullrequests?searchCriteria`)) {
        return { body: { value: [adoPr(10, 'completed', HEAD_1, MERGE_1), adoPr(11, 'active', HEAD_2)] } };
      }
      if (method === 'GET' && url.startsWith(`${ADO_BASE}/pullrequests/11?`)) return { body: adoPr(11, 'active', HEAD_2) };
      if (method === 'GET' && url.includes('/statuses')) return { body: greenAdoStatuses };
      if (method === 'GET' && url.includes('/_apis/policy/evaluations?')) return { body: { value: [] } };
      return undefined;
    });
    const ado = makeAzdoProvider({ fetchJson: adoFetch, pat: 'pat', apiVersion: '7.1' });
    const adoRes = await ado.check(parseRemoteUrl(ADO_ORIGIN)!, 'feature/x', 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/10', { postMergeChecks: false, spentPrs: ['!10'] });
    expect(adoRes.pr).toMatchObject({ id: '!11', state: 'open' });
    expect(adoFetch.calls.some((c) => c.url.includes('/pullrequests/10?'))).toBe(false);
  });

  it('Azure DevOps branch search excludes foreign forkSource PRs before ranking', async () => {
    const core = makeCore(ADO_ORIGIN);
    const t = core.createTask({ title: 'Fork safe', spec: 'spec', acceptanceCriteria: 'ac' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'worker-1' });
    submitAndApprove(core, t.key, HEAD_1);
    core.recordDeliveryCheck(t.key, { prUrl: 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/10', prId: '!10', prState: 'merged', checksState: 'passing' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'worker-2' });
    submitAndApprove(core, t.key, HEAD_2, 'reopened');

    const foreignCompleted = { ...adoPr(55, 'completed', HEAD_1, MERGE_1), forkSource: { repository: { id: 'fork-repo-guid' } } };
    const foreignActive = { ...adoPr(56, 'active', HEAD_2), forkSource: { repository: { id: 'fork-repo-guid' } } };
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${ADO_BASE}?`)) return { body: { defaultBranch: 'refs/heads/main' } };
      if (method === 'GET' && url.startsWith(`${ADO_BASE}/pullrequests?searchCriteria`)) {
        return { body: { value: [adoPr(10, 'completed', HEAD_1, MERGE_1), foreignCompleted, foreignActive] } };
      }
      if (method === 'POST' && url.startsWith(`${ADO_BASE}/pullrequests?`)) {
        return { status: 201, body: adoPr(11, 'active', HEAD_2) };
      }
      if (method === 'GET' && url.includes('/statuses')) return { body: greenAdoStatuses };
      if (method === 'GET' && url.includes('/_apis/policy/evaluations?')) return { body: { value: [] } };
      return undefined;
    });
    await new Watcher(makeConfig(), makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN })).tick();
    expect(core.getTask(t.key)).toMatchObject({ status: 'delivering', delivery: { prId: '!11', prState: 'open' } });
    expect(fetchJson.calls.some((c) => c.method === 'PATCH' && c.url.includes('/pullrequests/56'))).toBe(false);
  });

  it('watcher does not resurrect an older closed PR link (#9) when the newest PR link (#10) is spent', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'No resurrection', spec: 'spec', acceptanceCriteria: 'ac' });
    const pr9 = 'https://github.com/acme/widgets/pull/9';
    const pr10 = 'https://github.com/acme/widgets/pull/10';
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w1' });
    submitAndApprove(core, t.key, HEAD_1, 'try 1', [{ kind: 'pr', label: '#9', url: pr9 }]);
    core.failDelivery(t.key, { reason: 'pr_closed', detail: 'PR #9 closed' });
    core.claimNextTask({ claimedBy: 'w2' });
    submitAndApprove(core, t.key, HEAD_1, 'try 2', [{ kind: 'pr', label: '#10', url: pr10 }]);
    core.recordDeliveryCheck(t.key, { prUrl: pr10, prId: '#10', prState: 'merged', checksState: 'passing' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w3' });
    submitAndApprove(core, t.key, HEAD_2, 'reopened');

    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url === GH_REPO) return { body: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return {
          body: [
            ghPr({ number: 10, html_url: pr10, state: 'closed', merged: true, merged_at: '2026-10-28T00:00:00Z' }),
            ghPr({ number: 9, html_url: pr9, state: 'closed', merged: false, merged_at: null }),
          ],
        };
      }
      if (method === 'POST' && url === `${GH_REPO}/pulls`) {
        return { status: 201, body: ghPr({ number: 11, html_url: 'https://github.com/acme/widgets/pull/11', head: { sha: HEAD_2 } }) };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.includes('/status')) return { body: { statuses: [] } };
      if (method === 'GET' && url.includes('/check-suites')) return { body: { check_suites: [] } };
      return undefined;
    });
    await new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(core, fetchJson)).tick();
    expect(fetchJson.calls.some((c) => c.url.endsWith('/pulls/9'))).toBe(false);
    expect(core.getTask(t.key)).toMatchObject({ status: 'delivering', delivery: { prId: '#11', prState: 'open' } });
  });
});
