import { describe, it, expect } from 'vitest';
import type { Core } from '@agentfactory/core';
import { Watcher } from '../src/watcher.js';
import type { FetchJson, FetchResponse } from '../src/types.js';
import { ADO_ORIGIN, ghPr, makeConfig, makeCore, makeDeps } from './helpers.js';

const HEAD_1 = '1'.repeat(40);
const HEAD_2 = '2'.repeat(40);
const REBASED = '3'.repeat(40);
const MERGED_MAIN = '4'.repeat(40);
const MERGE_1 = 'a'.repeat(40);
const MERGE_2 = 'b'.repeat(40);
const SQUASH_SHA = 'c'.repeat(40);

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

function submitAndApprove(core: Core, key: string, headSha: string, summary = 'done'): void {
  const sub = core.submitResult(key, { summary, revision: { headSha, source: 'origin' } }).submission!;
  expect(core.reviewApprove(key, null, null, { submissionId: sub.id, headSha }).status).toBe('delivering');
}

function deliverAt(core: Core, headSha: string): string {
  const t = core.createTask({ title: 'Ship widget', spec: 'spec', acceptanceCriteria: 'ac' });
  core.updateStatus(t.key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'worker-1' });
  submitAndApprove(core, t.key, headSha);
  return t.key;
}

const adoPr = (id: number, status: string, headSha: string, mergeCommitSha: string | null = null, closedDate: string | null = null) => ({
  pullRequestId: id,
  status,
  mergeStatus: 'succeeded',
  lastMergeSourceCommit: { commitId: headSha },
  lastMergeCommit: mergeCommitSha ? { commitId: mergeCommitSha } : null,
  closedDate,
  repository: { id: 'repo-guid', project: { id: 'proj-guid' } },
});

const greenRuns = { check_runs: [{ name: 'build', status: 'completed', conclusion: 'success', html_url: null, details_url: null }] };
const greenAdoStatuses = { value: [{ state: 'succeeded', context: { name: 'Build' } }] };

describe('reopened task must not complete from its old merged PR', () => {
  it('GitHub: merge PR #10, reopen, push new head, re-approve → opens PR #11, and merging #11 completes the task', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Ship widget', spec: 'spec', acceptanceCriteria: 'ac' });
    core.updateStatus(t.key, 'queued', 'human');
    const firstClaim = core.claimNextTask({ claimedBy: 'worker-1' })!;
    submitAndApprove(core, t.key, HEAD_1, 'first implementation');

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
        const pr = ghPr({ number: num, html_url: `https://github.com/acme/widgets/pull/${num}`, head: { sha: currentHead }, merge_commit_sha: null });
        prs.push(pr);
        return { status: 201, body: pr };
      }
      if (method === 'GET' && url.startsWith(`${GH_REPO}/compare/${HEAD_2}...${HEAD_1}`)) {
        return { body: { status: 'behind', ahead_by: 0, behind_by: 1, merge_base_commit: { sha: HEAD_1 } } };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.endsWith('/status')) return { body: { statuses: [] } };
      if (method === 'PATCH' && /\/pulls\/\d+$/.test(url)) return { body: {} };
      return undefined;
    });
    const w = new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(core, fetchJson));

    // Round 1: open PR #10, merge it on GitHub, complete the task.
    await w.tick();
    expect(core.getTask(t.key).delivery).toMatchObject({ prId: '#10', prState: 'open' });
    prs[0] = ghPr({ number: 10, html_url: 'https://github.com/acme/widgets/pull/10', state: 'closed', merged: true, merged_at: '2026-10-28T00:00:00Z', head: { sha: HEAD_1 }, merge_commit_sha: MERGE_1 });
    await w.tick();
    expect(core.getTask(t.key).status).toBe('done');

    // Reopen, push new commits to the same branch, and approve again.
    core.updateStatus(t.key, 'queued', 'human');
    const secondClaim = core.claimNextTask({ claimedBy: 'worker-2' })!;
    expect(secondClaim.branch).toBe(firstClaim.branch);
    currentHead = HEAD_2;
    submitAndApprove(core, t.key, HEAD_2, 'follow-up commits after reopen');

    // Round 2: GitHub still lists old merged PR #10; watcher opens PR #11 instead of completing.
    await w.tick();
    expect(core.getTask(t.key)).toMatchObject({
      status: 'delivering',
      delivery: { prId: '#11', prUrl: 'https://github.com/acme/widgets/pull/11', prState: 'open', approvedHeadSha: HEAD_2 },
    });
    expect(fetchJson.calls.filter((c) => c.method === 'POST' && c.url === `${GH_REPO}/pulls`)).toHaveLength(2);

    // Merging the new PR #11 completes the reopened task.
    prs[1] = ghPr({ number: 11, html_url: 'https://github.com/acme/widgets/pull/11', state: 'closed', merged: true, merged_at: '2026-12-27T00:00:00Z', head: { sha: HEAD_2 }, merge_commit_sha: MERGE_2 });
    await w.tick();
    expect(core.getTask(t.key)).toMatchObject({
      status: 'done',
      delivery: { prId: '#11', prUrl: 'https://github.com/acme/widgets/pull/11', prState: 'merged' },
    });
  });

  it('Azure DevOps: complete PR !10, reopen, push new head, re-approve → opens PR !11, and completing !11 finishes the task', async () => {
    const core = makeCore(ADO_ORIGIN);
    const t = core.createTask({ title: 'Ship widget', spec: 'spec', acceptanceCriteria: 'ac' });
    core.updateStatus(t.key, 'queued', 'human');
    const firstClaim = core.claimNextTask({ claimedBy: 'worker-1' })!;
    submitAndApprove(core, t.key, HEAD_1, 'first implementation');

    const prs: Array<Record<string, unknown>> = [];
    let nextId = 10;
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
      if (method === 'GET' && url.includes('/diffs/commits?')) {
        return { body: { commonCommit: HEAD_1, aheadCount: 0, behindCount: 1 } };
      }
      if (method === 'GET' && url.includes('/statuses')) return { body: greenAdoStatuses };
      if (method === 'GET' && url.includes('/_apis/policy/evaluations?')) return { body: { value: [] } };
      if (method === 'PATCH' && /\/pullrequests\/\d+\?/.test(url)) return { body: {} };
      return undefined;
    });
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN }));

    // Round 1: open PR !10, complete it on Azure DevOps, finish the task.
    await w.tick();
    expect(core.getTask(t.key).delivery).toMatchObject({ prId: '!10', prState: 'open' });
    prs[0] = adoPr(10, 'completed', HEAD_1, MERGE_1, '2026-10-28T00:00:00Z');
    await w.tick();
    expect(core.getTask(t.key).status).toBe('done');

    // Reopen, push new commits to the same branch, and approve again.
    core.updateStatus(t.key, 'queued', 'human');
    const secondClaim = core.claimNextTask({ claimedBy: 'worker-2' })!;
    expect(secondClaim.branch).toBe(firstClaim.branch);
    currentHead = HEAD_2;
    submitAndApprove(core, t.key, HEAD_2, 'follow-up commits after reopen');

    // Round 2: Azure DevOps still lists old completed PR !10; watcher opens PR !11.
    await w.tick();
    expect(core.getTask(t.key)).toMatchObject({
      status: 'delivering',
      delivery: { prId: '!11', prUrl: 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/11', prState: 'open', approvedHeadSha: HEAD_2 },
    });
    expect(fetchJson.calls.filter((c) => c.method === 'POST' && c.url.startsWith(`${ADO_BASE}/pullrequests?`))).toHaveLength(2);

    // Completing PR !11 finishes the reopened task.
    prs[1] = adoPr(11, 'completed', HEAD_2, MERGE_2, '2026-12-27T00:00:00Z');
    await w.tick();
    expect(core.getTask(t.key)).toMatchObject({
      status: 'done',
      delivery: { prId: '!11', prUrl: 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/11', prState: 'merged' },
    });
  });

  it('GitHub: when an open PR #11 exists alongside old merged PR #10, watcher follows #11 without opening a third PR', async () => {
    const core = makeCore();
    const key = deliverAt(core, HEAD_2);
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return {
          body: [
            ghPr({ number: 10, html_url: 'https://github.com/acme/widgets/pull/10', state: 'closed', merged: true, merged_at: '2026-10-28T00:00:00Z', head: { sha: HEAD_1 } }),
            ghPr({ number: 11, html_url: 'https://github.com/acme/widgets/pull/11', state: 'open', head: { sha: HEAD_2 } }),
          ],
        };
      }
      if (method === 'GET' && url.startsWith(`${GH_REPO}/compare/${HEAD_2}...${HEAD_1}`)) return { body: { status: 'behind' } };
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.endsWith('/status')) return { body: { statuses: [] } };
      return undefined;
    });
    await new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(core, fetchJson)).tick();
    expect(fetchJson.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prId: '#11', prState: 'open' } });
  });
});

describe('merged PR acceptance cases (GitHub & Azure DevOps)', () => {
  it('hand merge with known head equal (including squash/rebase merge commit SHA) completes with 0 containment calls', async () => {
    const ghCore = makeCore();
    const ghKey = deliverAt(ghCore, HEAD_1);
    const ghFetch = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return { body: [ghPr({ number: 10, state: 'closed', merged: true, merged_at: '2026-10-28T00:00:00Z', head: { sha: HEAD_1 }, merge_commit_sha: SQUASH_SHA })] };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.endsWith('/status')) return { body: { statuses: [] } };
      return undefined;
    });
    await new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(ghCore, ghFetch)).tick();
    expect(ghCore.getTask(ghKey).status).toBe('done');
    expect(ghFetch.calls.some((c) => c.url.includes('/compare/'))).toBe(false);

    const adoCore = makeCore(ADO_ORIGIN);
    const adoKey = deliverAt(adoCore, HEAD_1);
    const adoFetch = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${ADO_BASE}/pullrequests?searchCriteria`)) {
        return { body: { value: [adoPr(10, 'completed', HEAD_1, SQUASH_SHA, '2026-10-28T00:00:00Z')] } };
      }
      if (method === 'GET' && url.includes('/statuses')) return { body: greenAdoStatuses };
      if (method === 'GET' && url.includes('/_apis/policy/evaluations?')) return { body: { value: [] } };
      return undefined;
    });
    await new Watcher(makeConfig(), makeDeps(adoCore, adoFetch, { resolveOrigin: () => ADO_ORIGIN })).tick();
    expect(adoCore.getTask(adoKey).status).toBe('done');
    expect(adoFetch.calls.some((c) => c.url.includes('/diffs/commits'))).toBe(false);
  });

  it('rebase on the host after approval (different head, merged after approvedAt) counts with 0 containment calls', async () => {
    const afterApproval = new Date(Date.now() + 60_000).toISOString();

    const ghCore = makeCore();
    const ghKey = deliverAt(ghCore, HEAD_1);
    const ghFetch = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return { body: [ghPr({ number: 12, html_url: 'https://github.com/acme/widgets/pull/12', state: 'closed', merged: true, merged_at: afterApproval, head: { sha: REBASED }, merge_commit_sha: MERGE_2 })] };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.endsWith('/status')) return { body: { statuses: [] } };
      return undefined;
    });
    await new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(ghCore, ghFetch)).tick();
    expect(ghCore.getTask(ghKey).status).toBe('done');
    expect(ghFetch.calls.some((c) => c.url.includes('/compare/'))).toBe(false);
    expect(ghFetch.calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    const adoCore = makeCore(ADO_ORIGIN);
    const adoKey = deliverAt(adoCore, HEAD_1);
    const adoFetch = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${ADO_BASE}/pullrequests?searchCriteria`)) {
        return { body: { value: [adoPr(12, 'completed', REBASED, MERGE_2, afterApproval)] } };
      }
      if (method === 'GET' && url.includes('/statuses')) return { body: greenAdoStatuses };
      if (method === 'GET' && url.includes('/_apis/policy/evaluations?')) return { body: { value: [] } };
      return undefined;
    });
    await new Watcher(makeConfig(), makeDeps(adoCore, adoFetch, { resolveOrigin: () => ADO_ORIGIN })).tick();
    expect(adoCore.getTask(adoKey).status).toBe('done');
    expect(adoFetch.calls.some((c) => c.url.includes('/diffs/commits'))).toBe(false);
    expect(adoFetch.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('merged first, approved later with an update by main counts when the host confirms containment', async () => {
    const beforeApproval = '2026-10-28T00:00:00Z';

    const ghCore = makeCore();
    const ghKey = deliverAt(ghCore, HEAD_1);
    const ghFetch = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return { body: [ghPr({ number: 15, html_url: 'https://github.com/acme/widgets/pull/15', state: 'closed', merged: true, merged_at: beforeApproval, head: { sha: MERGED_MAIN }, merge_commit_sha: MERGE_1 })] };
      }
      if (method === 'GET' && url.startsWith(`${GH_REPO}/compare/${HEAD_1}...${MERGED_MAIN}`)) {
        return { body: { status: 'ahead', ahead_by: 1, behind_by: 0, merge_base_commit: { sha: HEAD_1 } } };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.endsWith('/status')) return { body: { statuses: [] } };
      return undefined;
    });
    await new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(ghCore, ghFetch)).tick();
    expect(ghCore.getTask(ghKey).status).toBe('done');
    expect(ghFetch.calls.some((c) => c.url.includes(`/compare/${HEAD_1}...${MERGED_MAIN}`))).toBe(true);

    const adoCore = makeCore(ADO_ORIGIN);
    const adoKey = deliverAt(adoCore, HEAD_1);
    const adoFetch = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${ADO_BASE}/pullrequests?searchCriteria`)) {
        return { body: { value: [adoPr(15, 'completed', MERGED_MAIN, MERGE_1, beforeApproval)] } };
      }
      if (method === 'GET' && url.includes('/diffs/commits?')) {
        return { body: { commonCommit: HEAD_1, aheadCount: 1, behindCount: 0 } };
      }
      if (method === 'GET' && url.includes('/statuses')) return { body: greenAdoStatuses };
      if (method === 'GET' && url.includes('/_apis/policy/evaluations?')) return { body: { value: [] } };
      return undefined;
    });
    await new Watcher(makeConfig(), makeDeps(adoCore, adoFetch, { resolveOrigin: () => ADO_ORIGIN })).tick();
    expect(adoCore.getTask(adoKey).status).toBe('done');
    expect(adoFetch.calls.some((c) => c.url.includes('/diffs/commits?'))).toBe(true);
  });

  it('host error (503) on the containment question is treated as unknown — no duplicate PR, retried on next poll', async () => {
    const beforeApproval = '2026-10-28T00:00:00Z';

    // GitHub
    const ghCore = makeCore();
    const ghKey = deliverAt(ghCore, HEAD_1);
    let ghFail = true;
    let ghClock = 1_000_000;
    const ghFetch = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return { body: [ghPr({ number: 20, html_url: 'https://github.com/acme/widgets/pull/20', state: 'closed', merged: true, merged_at: beforeApproval, head: { sha: MERGED_MAIN } })] };
      }
      if (method === 'GET' && url.startsWith(`${GH_REPO}/compare/${HEAD_1}...${MERGED_MAIN}`)) {
        return ghFail ? { status: 503, body: { message: 'service unavailable' } } : { body: { status: 'ahead' } };
      }
      if (method === 'GET' && url.includes('/check-runs')) return { body: greenRuns };
      if (method === 'GET' && url.endsWith('/status')) return { body: { statuses: [] } };
      return undefined;
    });
    const ghW = new Watcher(makeConfig({ mergePullRequests: false }), makeDeps(ghCore, ghFetch, { now: () => ghClock }));
    await ghW.tick();
    expect(ghCore.getTask(ghKey).status).toBe('delivering');
    expect(ghFetch.calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    ghFail = false;
    ghClock += 3_600_000;
    await ghW.tick();
    expect(ghCore.getTask(ghKey).status).toBe('done');

    // Azure DevOps
    const adoCore = makeCore(ADO_ORIGIN);
    const adoKey = deliverAt(adoCore, HEAD_1);
    let adoFail = true;
    let adoClock = 1_000_000;
    const adoFetch = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${ADO_BASE}/pullrequests?searchCriteria`)) {
        return { body: { value: [adoPr(20, 'completed', MERGED_MAIN, MERGE_1, beforeApproval)] } };
      }
      if (method === 'GET' && url.includes('/diffs/commits?')) {
        return adoFail ? { status: 503, body: { message: 'unavailable' } } : { body: { commonCommit: HEAD_1, aheadCount: 1, behindCount: 0 } };
      }
      if (method === 'GET' && url.includes('/statuses')) return { body: greenAdoStatuses };
      if (method === 'GET' && url.includes('/_apis/policy/evaluations?')) return { body: { value: [] } };
      return undefined;
    });
    const adoW = new Watcher(makeConfig(), makeDeps(adoCore, adoFetch, { resolveOrigin: () => ADO_ORIGIN, now: () => adoClock }));
    await adoW.tick();
    expect(adoCore.getTask(adoKey).status).toBe('delivering');
    expect(adoFetch.calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    adoFail = false;
    adoClock += 3_600_000;
    await adoW.tick();
    expect(adoCore.getTask(adoKey).status).toBe('done');
  });
});
