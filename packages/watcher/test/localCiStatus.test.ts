import { describe, it, expect } from 'vitest';
import { LOCAL_CI_STATUS_CONTEXT, expectedRevisionOf, type Core } from '@agentfactory/core';
import { Watcher } from '../src/watcher.js';
import { combineChecks, makeGitHubProvider, observedChecks } from '../src/providers/github.js';
import { combineAdoMergeCommitChecks, combineAdoStatuses, makeAzdoProvider, observedAdoStatuses } from '../src/providers/azdo.js';
import type { FetchJson, FetchResponse } from '../src/types.js';
import { ADO_ORIGIN, ghPr, makeConfig, makeCore, makeDeps } from './helpers.js';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const GH_REPO = 'https://api.github.com/repos/acme/widgets';
const ADO_BASE = 'https://dev.azure.com/acme/Widgets/_apis/git/repositories/widgets';

interface Call { method: string; url: string; body: unknown }
type Handler = (method: string, url: string, body: unknown) => Partial<FetchResponse> | undefined;

function apiFake(handler: Handler): FetchJson & { calls: Call[] } {
  const calls: Call[] = [];
  const fn = (async (url, init) => {
    const method = init.method ?? 'GET';
    const body = init.body ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, url, body });
    const res = handler(method, url, body);
    if (!res) throw new Error(`apiFake: unrouted ${method} ${url}`);
    return { status: 200, headers: {}, body: null, ...res };
  }) as FetchJson & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

/** Create → queue → claim → optionally record runner verification → submit → approve. */
function deliverVerifiedTask(
  core: Core,
  opts: {
    headSha?: string;
    runner?: 'proven' | 'dirty' | 'failed' | 'oldHead' | 'none';
    reportedVerification?: string;
    publishVerificationStatus?: boolean | null;
  } = {},
): string {
  const sha = opts.headSha ?? HEAD;
  const runner = opts.runner ?? 'proven';
  core.updateWorkspace('default', {
    verifyCommand: 'dagger --progress=plain call ci',
    publishVerificationStatus: opts.publishVerificationStatus ?? true,
  });
  const t = core.createTask({ title: 'Run Dagger CI', spec: 'spec', acceptanceCriteria: 'ac' });
  core.updateStatus(t.key, 'queued', 'human');
  const claim = core.claimNextTask({ claimedBy: 'worker-1' })!;
  if (runner !== 'none') {
    core.recordVerification(t.key, {
      executionId: claim.executionId,
      command: 'dagger --progress=plain call ci',
      status: runner === 'failed' ? 'failed' : 'passed',
      exitCode: runner === 'failed' ? 1 : 0,
      headBefore: runner === 'oldHead' ? OTHER : sha,
      headAfter: runner === 'oldHead' ? OTHER : sha,
      cleanBefore: true,
      cleanAfter: runner !== 'dirty',
      log: 'ok\n',
      truncated: false,
    });
  }
  core.submitResult(t.key, {
    summary: 'done',
    revision: { headSha: sha, source: 'origin' },
    ...(opts.reportedVerification !== undefined ? { verification: opts.reportedVerification } : {}),
  });
  const approved = core.reviewApprove(t.key, undefined, undefined, expectedRevisionOf(core.getTask(t.key)));
  expect(approved.status).toBe('delivering');
  return t.key;
}

describe('local-CI commit status provider guards', () => {
  it('GitHub combineChecks ignores agentfactory/local-ci so it cannot auto-merge before Actions runs, while observedChecks keeps it', () => {
    const statuses = [{ context: LOCAL_CI_STATUS_CONTEXT, state: 'success', target_url: null }];
    expect(combineChecks([], statuses)).toEqual({ state: 'none', failing: [] });
    expect(observedChecks([], statuses)).toEqual([{ name: LOCAL_CI_STATUS_CONTEXT, state: 'passing', url: null }]);
    // Real check-runs still fold normally alongside the attestation status.
    expect(combineChecks([{ name: 'build-and-test', status: 'in_progress', conclusion: null, html_url: null, details_url: null }], statuses)).toEqual({
      state: 'pending',
      failing: [],
    });
  });

  it('Azure DevOps combineAdoStatuses and combineAdoMergeCommitChecks ignore agentfactory/local-ci in legacy mode while observedAdoStatuses keeps it', () => {
    const statuses = [{ state: 'succeeded', context: { genre: 'agentfactory', name: 'local-ci' }, targetUrl: null }];
    expect(combineAdoStatuses(statuses)).toEqual({ state: 'none', failing: [] });
    expect(combineAdoMergeCommitChecks(statuses, [], HEAD, (id) => `https://build/${id}`)).toEqual({ state: 'none', failing: [] });
    expect(observedAdoStatuses(statuses)).toEqual([{ name: 'local-ci', state: 'passing', url: null }]);
  });

  it('GitHub publishCommitStatus posts to /statuses/{sha} and caps description at 140 chars', async () => {
    const fetchJson = apiFake((method, url) => {
      if (method === 'POST' && url === `${GH_REPO}/statuses/${HEAD}`) return { status: 201, body: {} };
      return undefined;
    });
    const provider = makeGitHubProvider({ fetchJson, token: 'tok', apiBase: 'https://api.github.com', now: () => 0 });
    await provider.publishCommitStatus!(
      { provider: 'github', owner: 'acme', repo: 'widgets' },
      HEAD,
      { context: LOCAL_CI_STATUS_CONTEXT, state: 'success', description: 'x'.repeat(200) },
    );
    expect(fetchJson.calls).toHaveLength(1);
    const body = fetchJson.calls[0]!.body as { state: string; context: string; description: string };
    expect(body.state).toBe('success');
    expect(body.context).toBe(LOCAL_CI_STATUS_CONTEXT);
    expect(body.description.length).toBe(140);
  });

  it('Azure DevOps publishCommitStatus posts to /commits/{sha}/statuses with genre + name', async () => {
    const fetchJson = apiFake((method, url) => {
      if (method === 'POST' && url === `${ADO_BASE}/commits/${HEAD}/statuses?api-version=7.1`) return { status: 200, body: {} };
      return undefined;
    });
    const provider = makeAzdoProvider({ fetchJson, pat: 'pat', apiVersion: '7.1' });
    await provider.publishCommitStatus!(
      { provider: 'azdo', organization: 'acme', project: 'Widgets', repo: 'widgets' },
      HEAD,
      { context: LOCAL_CI_STATUS_CONTEXT, state: 'success', description: 'Local CI passed' },
    );
    expect(fetchJson.calls).toHaveLength(1);
    expect(fetchJson.calls[0]!.body).toEqual({
      state: 'succeeded',
      description: 'Local CI passed',
      context: { genre: 'agentfactory', name: 'local-ci' },
    });
  });
});

describe('watcher publishes local-CI commit status attestation', () => {
  it('GitHub: publishes agentfactory/local-ci BEFORE opening the PR and only once across ticks', async () => {
    const core = makeCore();
    const key = deliverVerifiedTask(core);
    let created = false;
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url === GH_REPO) return { body: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) return { body: created ? [ghPr({ number: 43, head: { sha: HEAD } })] : [] };
      if (method === 'POST' && url === `${GH_REPO}/statuses/${HEAD}`) return { status: 201, body: {} };
      if (method === 'POST' && url === `${GH_REPO}/pulls`) { created = true; return { status: 201, body: ghPr({ number: 43, html_url: 'https://github.com/acme/widgets/pull/43', head: { sha: HEAD } }) }; }
      if (method === 'GET' && url === `${GH_REPO}/pulls/43`) return { body: ghPr({ number: 43, html_url: 'https://github.com/acme/widgets/pull/43', head: { sha: HEAD } }) };
      if (method === 'GET' && url.includes('/check-runs')) return { body: { check_runs: [] } };
      if (method === 'GET' && /\/commits\/[^/]+\/status(?:$|\?)/.test(url)) return { body: { statuses: [{ context: LOCAL_CI_STATUS_CONTEXT, state: 'success', target_url: null }] } };
      if (method === 'GET' && url.includes('/check-suites')) return { body: { check_suites: [] } };
      return undefined;
    });
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    await w.tick();

    const posts = fetchJson.calls.filter((c) => c.method === 'POST');
    expect(posts.map((p) => p.url)).toEqual([`${GH_REPO}/statuses/${HEAD}`, `${GH_REPO}/pulls`]);
    expect(posts[0]!.body).toMatchObject({
      state: 'success',
      context: LOCAL_CI_STATUS_CONTEXT,
      description: `Local Dagger CI passed (${key})`,
    });
    expect((posts[0]!.body as { description: string }).description).not.toContain('dagger --progress=plain');
    // Must not auto-merge when only our own local-ci status exists (no Actions check-run yet)
    expect(fetchJson.calls.some((c) => c.url.endsWith('/merge'))).toBe(false);
  });

  it('does NOT publish when workspace verifyCommand changed after the verification ran', async () => {
    const core = makeCore();
    deliverVerifiedTask(core);
    // Operator tightens the workspace verify command after the previous verification ran
    core.updateWorkspace('default', { verifyCommand: 'dagger --progress=plain call ci --strict' });
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url === GH_REPO) return { body: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) return { body: [] };
      if (method === 'POST' && url === `${GH_REPO}/pulls`) return { status: 201, body: ghPr({ number: 43, head: { sha: HEAD } }) };
      return undefined;
    });
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(fetchJson.calls.some((c) => c.url.includes('/statuses/'))).toBe(false);
  });

  it('discards observations from an older closed PR so a retried delivery still publishes on the new approved head', async () => {
    const core = makeCore();
    deliverVerifiedTask(core);
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url === GH_REPO) return { body: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) {
        return { body: [ghPr({ number: 12, state: 'closed', merged: false, merged_at: null, head: { sha: OTHER } })] };
      }
      if (method === 'GET' && url.includes(`/commits/${OTHER}/check-runs`)) return { body: { check_runs: [] } };
      if (method === 'GET' && url.includes(`/commits/${OTHER}/status`)) {
        return { body: { statuses: [{ context: LOCAL_CI_STATUS_CONTEXT, state: 'success', target_url: null }] } };
      }
      if (method === 'GET' && url.includes(`/commits/${OTHER}/check-suites`)) return { body: { check_suites: [] } };
      if (method === 'POST' && url === `${GH_REPO}/statuses/${HEAD}`) return { status: 201, body: {} };
      if (method === 'POST' && url === `${GH_REPO}/pulls`) return { status: 201, body: ghPr({ number: 44, head: { sha: HEAD } }) };
      return undefined;
    });
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    const posts = fetchJson.calls.filter((c) => c.method === 'POST');
    expect(posts.map((p) => p.url)).toEqual([`${GH_REPO}/statuses/${HEAD}`, `${GH_REPO}/pulls`]);
  });

  it('Azure DevOps: an unrelated PR policy named local-ci does not suppress commit-status publication', async () => {
    const core = makeCore(ADO_ORIGIN);
    deliverVerifiedTask(core);
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url.includes('/pullrequests?searchCriteria.sourceRefName=')) {
        return { body: { value: [{ pullRequestId: 7, status: 'active', lastMergeSourceCommit: { commitId: HEAD } }] } };
      }
      if (method === 'GET' && url === `${ADO_BASE}/pullrequests/7?api-version=7.1`) {
        return { body: { pullRequestId: 7, status: 'active', lastMergeSourceCommit: { commitId: HEAD }, description: '' } };
      }
      if (method === 'GET' && url.includes('/pullRequests/7/statuses')) {
        return { body: { value: [{ state: 'succeeded', context: { genre: 'other-tool', name: 'local-ci' } }] } };
      }
      if (method === 'GET' && url.includes('/_apis/projects/')) return { body: { id: 'proj-1' } };
      if (method === 'GET' && url.includes('/_apis/policy/evaluations')) return { body: { value: [] } };
      if (method === 'POST' && url === `${ADO_BASE}/commits/${HEAD}/statuses?api-version=7.1`) return { status: 200, body: {} };
      if (method === 'PATCH' && url === `${ADO_BASE}/pullrequests/7?api-version=7.1`) return { status: 200, body: {} };
      return undefined;
    });
    await new Watcher(makeConfig(), makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN })).tick();
    expect(fetchJson.calls.some((c) => c.method === 'POST' && c.url === `${ADO_BASE}/commits/${HEAD}/statuses?api-version=7.1`)).toBe(true);
  });

  it('Azure DevOps: publishes commit status BEFORE opening the PR', async () => {
    const core = makeCore(ADO_ORIGIN);
    deliverVerifiedTask(core);
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url === `${ADO_BASE}?api-version=7.1`) return { body: { defaultBranch: 'refs/heads/main' } };
      if (method === 'GET' && url.includes('/pullrequests?searchCriteria.sourceRefName=')) return { body: { value: [] } };
      if (method === 'POST' && url === `${ADO_BASE}/commits/${HEAD}/statuses?api-version=7.1`) return { status: 200, body: {} };
      if (method === 'POST' && url === `${ADO_BASE}/pullrequests?api-version=7.1`) {
        return { status: 201, body: { pullRequestId: 7, status: 'active', lastMergeSourceCommit: { commitId: HEAD } } };
      }
      return undefined;
    });
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN }));
    await w.tick();
    const posts = fetchJson.calls.filter((c) => c.method === 'POST');
    expect(posts.map((p) => p.url)).toEqual([
      `${ADO_BASE}/commits/${HEAD}/statuses?api-version=7.1`,
      `${ADO_BASE}/pullrequests?api-version=7.1`,
    ]);
  });

  it('does NOT publish when publishVerificationStatus is off/null', async () => {
    const core = makeCore();
    deliverVerifiedTask(core, { publishVerificationStatus: false });
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url === GH_REPO) return { body: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) return { body: [] };
      if (method === 'POST' && url === `${GH_REPO}/pulls`) return { status: 201, body: ghPr({ number: 43, head: { sha: HEAD } }) };
      return undefined;
    });
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(fetchJson.calls.some((c) => c.url.includes('/statuses/'))).toBe(false);
  });

  it.each([
    ['reported-only (no runner verification)', { runner: 'none' as const, reportedVerification: 'all green' }],
    ['dirty runner verification', { runner: 'dirty' as const, reportedVerification: 'all green' }],
    ['failed runner verification', { runner: 'failed' as const, reportedVerification: 'all green' }],
    ['runner verification for an older commit', { runner: 'oldHead' as const, reportedVerification: 'all green' }],
  ])('never publishes for %s', async (_label, opts) => {
    const core = makeCore();
    deliverVerifiedTask(core, opts);
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url === GH_REPO) return { body: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) return { body: [] };
      if (method === 'POST' && url === `${GH_REPO}/pulls`) return { status: 201, body: ghPr({ number: 43, head: { sha: HEAD } }) };
      return undefined;
    });
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(fetchJson.calls.some((c) => c.url.includes('/statuses/'))).toBe(false);
  });

  it('does NOT publish when an open PR has moved off approvedHeadSha', async () => {
    const core = makeCore();
    deliverVerifiedTask(core);
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) return { body: [ghPr({ number: 43, head: { sha: OTHER } })] };
      if (method === 'GET' && url.includes('/check-runs')) return { body: { check_runs: [] } };
      if (method === 'GET' && /\/commits\/[^/]+\/status(?:$|\?)/.test(url)) return { body: { statuses: [] } };
      return undefined;
    });
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(fetchJson.calls.some((c) => c.url.includes('/statuses/'))).toBe(false);
  });

  it('fails open on 403 missing scope: warns once and still opens the PR', async () => {
    const core = makeCore();
    const key = deliverVerifiedTask(core);
    const warnings: string[] = [];
    const fetchJson = apiFake((method, url) => {
      if (method === 'GET' && url === GH_REPO) return { body: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${GH_REPO}/pulls?head=`)) return { body: [] };
      if (method === 'POST' && url === `${GH_REPO}/statuses/${HEAD}`) return { status: 403, body: { message: 'Resource not accessible by personal access token' } };
      if (method === 'POST' && url === `${GH_REPO}/pulls`) return { status: 201, body: ghPr({ number: 43, html_url: 'https://github.com/acme/widgets/pull/43', head: { sha: HEAD } }) };
      return undefined;
    });
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson, {
      console: { log: () => {}, warn: (m: string) => warnings.push(m), error: () => {} },
    }));
    await w.tick();
    expect(core.getTask(key).delivery).toMatchObject({ prState: 'open', prId: '#43' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Commit statuses: write/i);
  });
});
