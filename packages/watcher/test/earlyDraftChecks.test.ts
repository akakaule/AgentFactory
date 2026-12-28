import { describe, it, expect, beforeEach } from 'vitest';
import { openCore, type Core } from '@agentfactory/core';
import { Watcher } from '../src/watcher.js';
import type { FetchJson, WatcherDeps } from '../src/types.js';
import { GH_ORIGIN, ADO_ORIGIN, makeConfig, makeDeps } from './helpers.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const REPO = 'https://api.github.com/repos/acme/widgets';

interface Suite { status: string; conclusion: string | null; latest_check_runs_count?: number; created_at?: string; updated_at?: string; app?: { slug?: string; name?: string } }
interface Run { name: string; status: string; conclusion: string | null; html_url?: string | null; details_url?: string | null }
interface StatusItem { context: string; state: string; target_url?: string | null }
interface Pr { number: number; state: 'open' | 'closed'; draft: boolean; body: string; ref: string; headSha: string }

function fakeHost() {
  const prs: Pr[] = [];
  const calls: string[] = [];
  const writes: string[] = [];
  let suites: Suite[] = [];
  let runs: Run[] = [];
  let statuses: StatusItem[] = [];
  const host = {
    prs, calls, writes,
    setChecks(next: { suites?: Suite[]; runs?: Run[]; statuses?: StatusItem[] }) {
      if (next.suites !== undefined) suites = next.suites;
      if (next.runs !== undefined) runs = next.runs;
      if (next.statuses !== undefined) statuses = next.statuses;
    },
    fail: null as ((method: string, url: string) => { status: number; headers?: Record<string, string>; body?: unknown } | 'network' | undefined) | null,
    before: null as ((method: string, url: string) => void) | null,
    add(pr: Partial<Pr> & { ref: string }): Pr {
      const p: Pr = { number: 40 + prs.length + 1, state: 'open', draft: true, body: '', headSha: A, ...pr };
      prs.push(p);
      return p;
    },
    fetchJson: (async (url, init) => {
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(init.body) as Record<string, unknown> : {};
      calls.push(`${method} ${url.slice(REPO.length)}`);
      host.before?.(method, url);
      const outcome = host.fail?.(method, url);
      if (outcome === 'network') throw new Error('ECONNREFUSED raw-secret-host');
      if (outcome) return { status: outcome.status, headers: outcome.headers ?? {}, body: outcome.body ?? { message: 'RAW HOST DETAIL' } };
      if (method !== 'GET') writes.push(`${method} ${url.slice(REPO.length)}`);
      const view = (p: Pr) => ({ number: p.number, html_url: `https://github.com/acme/widgets/pull/${p.number}`, state: p.state, draft: p.draft, body: p.body, merged: false, merged_at: null, head: { sha: p.headSha }, merge_commit_sha: null });
      const at = /\/pulls\/(\d+)$/.exec(url);
      const pr = at ? prs.find((p) => p.number === Number(at[1])) : undefined;
      if (method === 'GET' && url === REPO) return { status: 200, headers: {}, body: { default_branch: 'main' } };
      if (method === 'GET' && url.startsWith(`${REPO}/pulls?head=`)) return { status: 200, headers: {}, body: prs.filter((p) => url.includes(encodeURIComponent(`acme:${p.ref}`))).map(view) };
      if (method === 'POST' && url === `${REPO}/pulls`) return { status: 201, headers: {}, body: view(host.add({ ref: String(body.head), draft: body.draft === true, body: String(body.body) })) };
      if (method === 'GET' && pr) return { status: 200, headers: {}, body: view(pr) };
      if (url.includes('/check-suites')) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        const perPage = Number(new URL(url).searchParams.get('per_page') ?? '100');
        return { status: 200, headers: {}, body: { check_suites: suites.slice((page - 1) * perPage, page * perPage) } };
      }
      if (url.includes('/check-runs')) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        const perPage = Number(new URL(url).searchParams.get('per_page') ?? '100');
        return { status: 200, headers: {}, body: { check_runs: runs.slice((page - 1) * perPage, page * perPage) } };
      }
      if (url.includes('/status')) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        const perPage = Number(new URL(url).searchParams.get('per_page') ?? '100');
        return { status: 200, headers: {}, body: { statuses: statuses.slice((page - 1) * perPage, page * perPage) } };
      }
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
  core.updateWorkspace('default', { draftAtReview: true, requiredChecks: ['ci'] });
  host = fakeHost();
  clock = Date.parse('2030-01-01T00:00:00.000Z');
  warnings = [];
});

const watcher = (deps: Partial<WatcherDeps> = {}) => new Watcher(makeConfig(), makeDeps(core, host.fetchJson, {
  now: () => clock,
  console: { log: () => {}, warn: (m: string) => warnings.push(m), error: (...m: unknown[]) => warnings.push(m.join(' ')) },
  ...deps,
}));

function handIn(headSha = A): string {
  const t = core.createTask({ title: 'Keep CI honest', spec: 's', acceptanceCriteria: '1. Green' });
  core.updateStatus(t.key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'w' });
  core.submitResult(t.key, { summary: 'done', revision: { headSha, baseSha: null, source: 'origin' } });
  return t.key;
}

async function openDraft(w: Watcher): Promise<string> {
  const key = handIn();
  await w.tick(); // opens the draft
  host.calls.length = 0;
  host.writes.length = 0;
  return key;
}

describe('watcher reads CI checks on its own early draft', () => {
  it('reads by submitted commit id, treats empty answer as running, then passes once suite completes', async () => {
    const w = watcher();
    const key = await openDraft(w);

    // Right after opening: empty suites -> running, never passed
    await w.tick();
    expect(host.writes).toEqual([]);
    expect(host.calls).toContain(`GET /commits/${A}/check-suites?per_page=100&page=1`);
    expect(host.calls).toContain(`GET /commits/${A}/check-runs?per_page=100&page=1`);
    expect(host.calls).toContain(`GET /commits/${A}/status?per_page=100&page=1`);
    expect(core.lookAtReview(key, null).cards.map((c) => c.kind)).toContain('ci_running');

    // Suite completed with required check success -> Tests: passed (CI)
    host.setChecks({ suites: [{ status: 'completed', conclusion: 'success' }], runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] });
    await w.tick();
    const look = core.lookAtReview(key, null);
    expect(look.lines).toContainEqual({ label: 'Tests', text: 'passed (CI): ci' });
    expect(look.cards.filter((c) => c.kind.startsWith('ci_') || c.kind === 'tests_unknown')).toEqual([]);
    expect(host.writes).toEqual([]);
  });

  it('keeps skipped and neutral distinct from success, and refuses truncated check-runs pages as complete', async () => {
    const w = watcher();
    const key = await openDraft(w);

    // Skipped required check is not passed
    host.setChecks({ suites: [{ status: 'completed', conclusion: 'skipped' }], runs: [{ name: 'ci', status: 'completed', conclusion: 'skipped' }] });
    await w.tick();
    expect(core.lookAtReview(key, null).cards.find((c) => c.kind === 'ci_unknown')!.detail).toContain('ci (skipped)');

    // Truncated check-runs (10 full pages of 100 runs) -> suitesComplete false -> stays running
    const manyRuns: Run[] = Array.from({ length: 1000 }, (_, i) => ({ name: i === 0 ? 'ci' : `job-${i}`, status: 'completed', conclusion: 'success' }));
    host.setChecks({ suites: [{ status: 'completed', conclusion: 'success' }], runs: manyRuns });
    clock += 11 * 60_000;
    // Use direct DB clock advance by ticking after 10m; simulate via a fresh task so recheck is immediate
    const key2 = await openDraft(w);
    await w.tick();
    expect(core.lookAtReview(key2, null).cards.map((c) => c.kind)).toContain('ci_running');
  });

  it('does not read checks when draft head is another commit, and reports head mismatch', async () => {
    const w = watcher();
    const key = await openDraft(w);
    host.prs[0]!.headSha = B;
    await w.tick();
    expect(host.calls.some((c) => c.includes('/check-runs') || c.includes('/check-suites'))).toBe(false);
    const card = core.lookAtReview(key, null).cards.find((c) => c.kind === 'ci_unknown')!;
    expect(card.detail).toContain(B.slice(0, 7));
    expect(card.detail).toContain(A.slice(0, 7));
  });

  it('marks draft left and stops watching if a person marked it ready, closed it, or removed the mark', async () => {
    for (const mutate of [
      (p: Pr) => { p.draft = false; },
      (p: Pr) => { p.state = 'closed'; },
      (p: Pr) => { p.body = 'rewritten'; },
    ]) {
      core = openCore(':memory:', { resolveOrigin: () => GH_ORIGIN });
      core.updateWorkspace('default', { draftAtReview: true, requiredChecks: ['ci'] });
      host = fakeHost();
      const w = watcher();
      const key = await openDraft(w);
      mutate(host.prs[0]!);
      await w.tick();
      expect(host.calls.some((c) => c.includes('/check-runs'))).toBe(false);
      expect(host.writes).toEqual([]);
      expect(core.lookAtReview(key, null).cards.map((c) => c.kind)).toContain('ci_unknown');
      host.calls.length = 0;
      await w.tick();
      expect(host.calls).toEqual([]); // stopped polling
    }
  });

  it('records plain-word unreadable card on 403/429/500 without stopping the round or leaking raw answers', async () => {
    const w = watcher();
    const key1 = await openDraft(w);
    const key2 = handIn();
    // 403 on check-suites for key1's PR must record unreadable AND still open key2's draft in the same tick!
    host.fail = (_m, u) => (u.includes('/check-suites') ? { status: 403, headers: { 'x-ratelimit-remaining': '100' }, body: { message: 'Resource not accessible by integration SECRET' } } : undefined);
    await w.tick();
    const card = core.lookAtReview(key1, null).cards.find((c) => c.kind === 'ci_unreadable')!;
    expect(card.detail).toContain('permission');
    expect(card.detail).not.toContain('SECRET');
    expect(card.detail).not.toContain('api.github.com');
    expect(host.prs).toHaveLength(2); // key2's draft was still opened in the same round!

    // 429 rate limit -> plain words
    clock += 3_600_000;
    host.fail = (_m, u) => (u.includes('/check-suites') ? { status: 429, headers: { 'retry-after': '120' }, body: { message: 'RAW LIMIT' } } : undefined);
    await w.tick();
    const limitCard = core.lookAtReview(key1, null).cards.find((c) => c.kind === 'ci_unreadable')!;
    expect(limitCard.detail).toContain('rate limit');
    expect(limitCard.detail).not.toContain('RAW LIMIT');

    // Network failure -> plain words
    clock += 3_600_000;
    host.fail = (_m, u) => (u.includes('/check-suites') ? 'network' : undefined);
    await w.tick();
    const netCard = core.lookAtReview(key1, null).cards.find((c) => c.kind === 'ci_unreadable')!;
    expect(netCard.detail).toContain('not reachable');
    expect(netCard.detail).not.toContain('raw-secret-host');
  });

  it('does not evict a working GitHub command token when check-suites returns 403', async () => {
    let tokenCalls = 0;
    const w = new Watcher(makeConfig({ github: { apiBase: 'https://api.github.com', tokenEnv: 'GITHUB_TOKEN', tokenCommands: { default: ['echo', 'tok'] }, tokenCommandTtlSeconds: 300 } }), makeDeps(core, host.fetchJson, {
      now: () => clock,
      runCommand: async () => `tok-${++tokenCalls}`,
      console: { log: () => {}, warn: (m: string) => warnings.push(m), error: (...m: unknown[]) => warnings.push(m.join(' ')) },
    }));
    await openDraft(w);
    expect(tokenCalls).toBe(1);
    host.fail = (_m, u) => (u.includes('/check-suites') ? { status: 403, headers: { 'x-ratelimit-remaining': '99' } } : undefined);
    await w.tick();
    host.fail = null;
    clock += 60_000; // still within 300s TTL
    handIn();
    await w.tick();
    expect(tokenCalls).toBe(1); // token was NOT evicted by check-suites 403
  });

  it('asks GitHub at most once per poll, and does not ask again after suites complete until 10 minutes pass', async () => {
    const w = watcher();
    const key = await openDraft(w);
    host.setChecks({ suites: [{ status: 'completed', conclusion: 'success' }], runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] });
    await w.tick();
    expect(host.calls.filter((c) => c.includes('/check-suites'))).toHaveLength(1);

    // Next tick right away: zero GitHub calls!
    host.calls.length = 0;
    await w.tick();
    expect(host.calls).toEqual([]);
    expect(core.lookAtReview(key, null).lines).toContainEqual({ label: 'Tests', text: 'passed (CI): ci' });
  });

  it('ignores ADO and ciMode none workspaces completely', async () => {
    core.updateWorkspace('default', { ciMode: 'none' });
    const w = watcher();
    const key = await openDraft(w);
    await w.tick();
    expect(host.calls).toEqual([]);
    expect(core.lookAtReview(key, null).cards.map((c) => c.kind)).toContain('ci_unknown');

    const wAdo = watcher({ resolveOrigin: () => ADO_ORIGIN });
    await wAdo.tick();
    expect(host.calls).toEqual([]);
  });

  it('an older board that emits no watch work never receives check-ticket calls', async () => {
    const w = watcher({
      core: {
        ...core,
        listEarlyPrWork: () => core.listEarlyPrWork({ includeWatch: false }),
        issueSubmissionCheckTicket: () => { throw new Error('404'); },
        recordSubmissionChecks: () => { throw new Error('404'); },
      },
    });
    await openDraft(w);
    await w.tick();
    expect(host.calls).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('reads all pages of commit statuses (sees failure on page 2, treats truncated statuses as incomplete)', async () => {
    const w = watcher();
    const key1 = await openDraft(w);
    const page1Statuses: StatusItem[] = Array.from({ length: 100 }, (_, i) => ({ context: `s-${i}`, state: 'success' }));
    host.setChecks({
      suites: [{ status: 'completed', conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions' } }],
      runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
      statuses: [...page1Statuses, { context: 'ci', state: 'failure' }],
    });
    await w.tick();
    expect(core.lookAtReview(key1, null).cards.find((c) => c.kind === 'ci_failed')!.detail).toContain('ci');

    // Truncated at 10 full pages (1000 statuses) -> not complete -> running, never passed
    const key2 = await openDraft(w);
    host.setChecks({
      suites: [{ status: 'completed', conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions' } }],
      runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
      statuses: Array.from({ length: 1000 }, (_, i) => ({ context: `s-${i}`, state: 'success' })),
    });
    await w.tick();
    expect(core.lookAtReview(key2, null).cards.map((c) => c.kind)).toContain('ci_running');
  });

  it('treats 403 with Retry-After or secondary-rate-limit text as a rate limit and pauses the whole host', async () => {
    const w = watcher();
    const key1 = await openDraft(w);
    const key2 = await openDraft(w);
    host.fail = (_m, u) => (u.includes('/check-suites')
      ? { status: 403, headers: { 'x-ratelimit-remaining': '4900', 'retry-after': '90' }, body: { message: 'You have exceeded a secondary rate limit.' } }
      : undefined);
    await w.tick();
    expect(core.lookAtReview(key1, null).cards.find((c) => c.kind === 'ci_unreadable')!.detail).toContain('rate limit');
    // Host scope was paused by key1's 403 Retry-After, so key2 was not asked at all in this tick
    expect(host.calls.filter((c) => c.includes('/pulls/'))).toHaveLength(1);

    // Also 403 with secondary limit text and NO Retry-After header
    clock += 120_000;
    host.calls.length = 0;
    host.fail = (_m, u) => (u.includes('/check-suites')
      ? { status: 403, headers: { 'x-ratelimit-remaining': '4900' }, body: { message: 'You have exceeded a secondary rate limit.' } }
      : undefined);
    await w.tick();
    expect(core.lookAtReview(key1, null).cards.find((c) => c.kind === 'ci_unreadable')!.detail).toContain('rate limit');
    expect(host.calls.filter((c) => c.includes('/pulls/'))).toHaveLength(1);
  });

  it('ignores idle third-party app check suites older than 10m with 0 runs, but always counts github-actions', async () => {
    const w = watcher();
    const key = await openDraft(w);
    const oldTs = new Date(clock - 11 * 60_000).toISOString();
    const freshTs = new Date(clock - 2 * 60_000).toISOString();

    // Young third-party suite (2m old) still counts -> running
    host.setChecks({
      suites: [
        { status: 'completed', conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions' } },
        { status: 'queued', conclusion: null, latest_check_runs_count: 0, created_at: freshTs, app: { slug: 'vercel' } },
      ],
      runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    });
    await w.tick();
    expect(core.lookAtReview(key, null).cards.map((c) => c.kind)).toContain('ci_running');

    // Old github-actions suite (11m old, 0 runs) ALWAYS counts -> still running
    host.setChecks({
      suites: [
        { status: 'completed', conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions' } },
        { status: 'queued', conclusion: null, latest_check_runs_count: 0, created_at: oldTs, app: { slug: 'github-actions' } },
      ],
      runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    });
    await w.tick();
    expect(core.lookAtReview(key, null).cards.map((c) => c.kind)).toContain('ci_running');

    // Old third-party suite (11m old, 0 runs) is ignored -> passes!
    host.setChecks({
      suites: [
        { status: 'completed', conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions' } },
        { status: 'queued', conclusion: null, latest_check_runs_count: 0, created_at: oldTs, app: { slug: 'vercel' } },
      ],
      runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    });
    await w.tick();
    expect(core.lookAtReview(key, null).lines).toContainEqual({ label: 'Tests', text: 'passed (CI): ci' });
  });

  it('a failed credential lookup skips only that task and continues other early drafts in the round', async () => {
    core.createWorkspace({ name: 'other', repoPath: '/other' });
    core.updateWorkspace('other', { draftAtReview: true, requiredChecks: ['ci'] });
    const k1 = handIn();
    const t2 = core.createTask({ title: 'Other ws', spec: 's', acceptanceCriteria: 'a', workspace: 'other' });
    core.updateStatus(t2.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w', workspace: 'other', taskKey: t2.key });
    core.submitResult(t2.key, { summary: 'done', revision: { headSha: A, baseSha: null, source: 'origin' } });

    const w = new Watcher(makeConfig({ workspaces: ['default', 'other'] }), makeDeps(core, host.fetchJson, {
      now: () => clock,
      console: { log: () => {}, warn: (m: string) => warnings.push(m), error: (...m: unknown[]) => warnings.push(m.join(' ')) },
      core: {
        ...core,
        getWorkspacePat: (ws) => { if (ws === 'default') throw new Error('pat read boom'); return core.getWorkspacePat(ws); },
      },
    }));
    await w.tick();
    expect(host.prs.map((p) => p.ref)).toEqual([core.getTask(t2.key).branch]);
    expect(core.getTask(k1).status).toBe('in_review');
  });
});
