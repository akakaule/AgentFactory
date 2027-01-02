import { describe, it, expect } from 'vitest';
import { buildFailureComment, isFailureMarker, openCore, parseFailureComment } from '@agentfactory/core';
import { Watcher } from '../src/watcher.js';
import type { FetchJson } from '../src/types.js';
import { ADO_ORIGIN, GH_ORIGIN, deliverTask, fakeFetch, ghPr, makeConfig, makeCore, makeDeps } from './helpers.js';

const green = { check_runs: [{ name: 'build', status: 'completed', conclusion: 'success', html_url: null, details_url: null }] };
const red = { check_runs: [{ name: 'build', status: 'completed', conclusion: 'failure', html_url: 'https://gh/run/1', details_url: null }] };
const running = { check_runs: [{ name: 'build', status: 'in_progress', conclusion: null, html_url: null, details_url: null }] };

describe('watcher tick', () => {
  it.each(['queued', 'in_progress', 'blocked', 'in_review'] as const)(
    'completes a PR merged after a CI bounce while %s without another repair',
    async (status) => {
      const core = makeCore();
      const key = deliverTask(core);
      let merged = false;
      const fetchJson = async (url: string) => {
        const body = url.includes('/pulls') ? (url.includes('/pulls?')
          ? [ghPr()] : ghPr(merged ? { merged: true, state: 'closed' } : {}))
          : url.includes('/check-runs') ? red : { statuses: [] };
        return { status: 200, headers: {}, body };
      };
      const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
      await w.tick();
      expect(core.getTask(key).status).toBe('queued');
      if (status !== 'queued') core.claimNextTask({ claimedBy: 'repair-worker' });
      if (status === 'blocked') core.updateStatus(key, 'blocked', 'agent', 'worktree setup failed');
      if (status === 'in_review') core.submitResult(key, { summary: 'repair' });
      const before = core.getTask(key);
      merged = true;
      await w.tick();
      await w.tick();
      const after = core.getTask(key);
      expect(after.delivery).toMatchObject({ prState: 'merged', checksState: 'failing' });
      expect(after.status).toBe('done');
      expect(after.claimedBy).toBe(before.claimedBy);
      expect(after.activity.slice(0, before.activity.length)).toEqual(before.activity);
      expect(after.activity.filter(a => a.toStatus === 'done')).toHaveLength(1);
      expect(core.listLiveAgents()).toEqual([]);
    },
  );

  it('completes a repair claim when the merged PR checks turn green', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    core.claimNextTask({ claimedBy: 'repair-worker' });
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ merged: true, state: 'closed' })] }],
      ['/check-runs', { body: green }],
      ['/status', { body: { statuses: [] } }],
      ['/check-suites', { body: { check_suites: [] } }],
    ]);
    await new Watcher(makeConfig(), makeDeps(core, fetchJson)).tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', claimedBy: 'repair-worker',
      delivery: { prState: 'merged', checksState: 'passing' } });
  });

  it('merged PR + green checks → done, with the why in the status trail', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })] }],
      ['/check-runs', { body: green }],
      ['/status', { body: { statuses: [] } }],
      ['/check-suites', { body: { check_suites: [] } }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    const t = core.getTask(key);
    expect(t.status).toBe('done');
    const close = t.activity.filter((a) => a.type === 'status_change').at(-1)!;
    expect(close).toMatchObject({ actor: 'agent', toStatus: 'done' });
    expect(close.body).toContain('PR #42 merged');
  });

  it('one throwing task does not stall the rest of the tick', async () => {
    const core = makeCore();
    const k1 = deliverTask(core, 'Poisoned');
    const k2 = deliverTask(core, 'Healthy');
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })] }],
      ['/check-runs', { body: green }],
      ['/status', { body: { statuses: [] } }],
      ['/check-suites', { body: { check_suites: [] } }],
    ]);
    // simulate the listTasks → checkTask race (task deleted / non-transition core error):
    // getTask on the first key throws something that is NOT an InvalidTransitionError
    const errors: unknown[][] = [];
    const deps = makeDeps(
      { ...core, getTask: (key: string) => { if (key === k1) throw new Error('boom'); return core.getTask(key); } } as typeof core,
      fetchJson,
      { console: { log: () => {}, warn: () => {}, error: (...a: unknown[]) => errors.push(a) } },
    );
    const w = new Watcher(makeConfig(), deps);
    await w.tick();
    expect(core.getTask(k2).status).toBe('done'); // the healthy task still completed
    expect(errors.length).toBeGreaterThan(0); // and the poisoned one was logged, not swallowed
  });

  it('failing checks → queued with exactly one parseable failure/v1 ci_failed comment', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr()] }],
      ['/check-runs', { body: red }],
      ['/status', { body: { statuses: [] } }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    const t = core.getTask(key);
    expect(t.status).toBe('queued');
    expect(t.claimedBy).toBeNull();
    const failures = t.activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body));
    expect(failures).toHaveLength(1);
    const parsed = parseFailureComment(failures[0]!.body)!;
    expect(parsed).toMatchObject({ reason: 'ci_failed', source: 'watcher' });
    expect(failures[0]!.body).toContain('https://gh/run/1');
    expect(t.failure).toMatchObject({ reason: 'ci_failed', skipListed: false });
    // a second tick must not double-bounce or double-comment (the task left 'delivering')
    await w.tick();
    expect(core.getTask(key).activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body))).toHaveLength(1);
  });

  it('embeds the captured build errors in the ci_failed bounce note', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const redWithOutput = {
      check_runs: [{
        name: 'CE-Adapter - Build', status: 'completed', conclusion: 'failure',
        html_url: 'https://gh/run/1', details_url: null,
        output: { title: 'Build failed', summary: "NU1903: Package 'Microsoft.OpenApi' 2.0.0 has a known high severity vulnerability" },
      }],
    };
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr()] }],
      ['/check-runs', { body: redWithOutput }],
      ['/status', { body: { statuses: [] } }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    const t = core.getTask(key);
    expect(t.status).toBe('queued');
    const failure = t.activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body)).at(-1)!;
    expect(failure.body).toContain('Build errors:');
    expect(failure.body).toContain('NU1903');
    expect(failure.body).toContain('Microsoft.OpenApi');
  });

  it('captureBuildErrors=false bounces with check names only (no error block)', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const redWithOutput = {
      check_runs: [{ name: 'build', status: 'completed', conclusion: 'failure', html_url: 'https://gh/run/1', details_url: null, output: { summary: 'NU1903 vuln' } }],
    };
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr()] }],
      ['/check-runs', { body: redWithOutput }],
      ['/status', { body: { statuses: [] } }],
    ]);
    const w = new Watcher(makeConfig({ captureBuildErrors: false }), makeDeps(core, fetchJson));
    await w.tick();
    const failure = core.getTask(key).activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body)).at(-1)!;
    expect(failure.body).not.toContain('Build errors:');
    expect(failure.body).toContain('https://gh/run/1'); // still names the failing check + its link
  });

  it('the episode\'s own PR closed without merge → queued with pr_closed', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    let closed = false;
    const fetchJson = async (url: string) => {
      const body = url.includes('/pulls?head=') ? [ghPr()]
        : url.includes('/pulls/42') ? ghPr(closed ? { state: 'closed', merged_at: null } : {})
          : url.includes('/check-runs') ? green : { statuses: [] };
      return { status: 200, headers: {}, body };
    };
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick(); // observes (and so attributes) the open PR to this delivery episode
    closed = true;
    await w.tick();
    const t = core.getTask(key);
    expect(t.status).toBe('queued');
    expect(t.failure).toMatchObject({ reason: 'pr_closed' });
  });

  it('open PR with merge conflicts → queued with merge_conflict and same-branch repair instructions', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ mergeable: false, mergeable_state: 'dirty' })] }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    const t = core.getTask(key);
    expect(t.status).toBe('queued');
    expect(t.claimedBy).toBeNull();
    const failure = t.activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body)).at(-1)!;
    expect(parseFailureComment(failure.body)).toMatchObject({ reason: 'merge_conflict', source: 'watcher' });
    expect(failure.body).toContain('merge latest base branch');
    expect(failure.body).toContain('push to the SAME branch');
    expect(t.failure).toMatchObject({ reason: 'merge_conflict', skipListed: false });
  });

  it('open PR with running checks → records state, stays delivering, version bumps only on change', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr()] }],
      ['/pulls/42', { body: ghPr() }], // the second tick reads the attributed PR directly
      ['/check-runs', { body: running }],
      ['/status', { body: { statuses: [] } }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    const t = core.getTask(key);
    expect(t.status).toBe('delivering');
    expect(t.delivery).toMatchObject({ prState: 'open', checksState: 'pending', prId: '#42' });
    expect(t.delivery!.checkedAt).not.toBeNull();
    const v1 = core.getVersion();
    await w.tick(); // same observation — checked_at moves, version must not
    expect(core.getVersion()).toBe(v1);
  });

  it('merged but checks still pending → done while preserving the observed check state', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })] }],
      ['/check-runs', { body: running }],
      ['/status', { body: { statuses: [] } }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    const t = core.getTask(key);
    expect(t.status).toBe('done');
    expect(t.delivery).toMatchObject({ prState: 'merged', checksState: 'pending' });
  });

  it('merged PR with failing checks → done and keeps the failed-check evidence visible', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })] }],
      ['/check-runs', { body: red }],
      ['/status', { body: { statuses: [] } }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    const t = core.getTask(key);
    expect(t.status).toBe('done');
    expect(t.delivery).toMatchObject({ prState: 'merged', checksState: 'failing' });
    expect(t.delivery!.failing).toEqual([{ name: 'build', url: 'https://gh/run/1' }]);
    expect(t.activity.some((a) => a.type === 'comment' && isFailureMarker(a.body))).toBe(false);
  });

  it('a queued merged delivery is reconciled before another worker can claim it', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.recordDeliveryCheck(key, { prState: 'merged', checksState: 'failing', failing: [{ name: 'build', url: null }] });
    core.failDelivery(key, { reason: 'ci_failed', detail: 'build failed' });
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })] }],
      ['/check-runs', { body: running }],
      ['/status', { body: { statuses: [] } }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(core.claimNextTask({ claimedBy: 'retry-worker' })).toBeNull();
  });

  it('an active repair can be completed from a merged delivery without reopening it', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.recordDeliveryCheck(key, { prState: 'open', checksState: 'failing', failing: [{ name: 'build', url: null }] });
    core.failDelivery(key, { reason: 'ci_failed', detail: 'build failed' });
    core.claimNextTask({ claimedBy: 'repair-worker' });
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })] }],
      ['/check-runs', { body: running }],
      ['/status', { body: { statuses: [] } }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(() => core.submitResult(key, { summary: 'late repair result' })).toThrow();
  });

  it('no PR yet with PR creation off → records not_found and waits', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const fetchJson = fakeFetch([['/pulls?head=', { body: [] }]]);
    const w = new Watcher(makeConfig({ createPullRequests: false }), makeDeps(core, fetchJson));
    await w.tick();
    const t = core.getTask(key);
    expect(t.status).toBe('delivering');
    expect(t.delivery).toMatchObject({ prState: 'not_found' });
  });

  it('provider failure → exponential backoff (no re-poll inside the window), no transition', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    let clock = 1_000_000;
    const fetchJson = fakeFetch([['/pulls?head=', { status: 500 }]]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson, { now: () => clock }));
    await w.tick();
    expect(core.getTask(key).status).toBe('delivering');
    const callsAfterFirst = fetchJson.calls.length;
    await w.tick(); // still inside the backoff window → no new provider call
    expect(fetchJson.calls.length).toBe(callsAfterFirst);
    clock += 3 * 60_000; // past the backoff (pollSeconds 60 → first backoff 120s)
    await w.tick();
    expect(fetchJson.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('a rate-limit response pauses ALL polling until the reset', async () => {
    const core = makeCore();
    deliverTask(core, 'task one');
    let clock = 1_000_000;
    const reset = Math.ceil((clock + 60_000) / 1000);
    const fetchJson = fakeFetch([
      ['/pulls?head=', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson, { now: () => clock }));
    await w.tick();
    const afterFirst = fetchJson.calls.length;
    await w.tick(); // paused — no provider traffic at all
    expect(fetchJson.calls.length).toBe(afterFirst);
    clock = reset * 1000 + 1;
    await w.tick();
    expect(fetchJson.calls.length).toBeGreaterThan(afterFirst);
  });

  it('ignores workspaces it does not serve', async () => {
    const core = makeCore();
    deliverTask(core);
    const fetchJson = fakeFetch([]);
    const w = new Watcher(makeConfig({ workspaces: ['other'] }), makeDeps(core, fetchJson));
    await w.tick();
    expect(fetchJson.calls).toHaveLength(0);
  });

  it('serves every workspace when config.workspaces is omitted (opt-out default)', async () => {
    const core = makeCore();
    const key = deliverTask(core); // lands in the seeded 'default' workspace
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })] }],
      ['/check-runs', { body: green }],
      ['/status', { body: { statuses: [] } }],
      ['/check-suites', { body: { check_suites: [] } }],
    ]);
    const w = new Watcher(makeConfig({ workspaces: undefined }), makeDeps(core, fetchJson));
    await w.tick();
    expect(core.getTask(key).status).toBe('done'); // examined + closed (contrast the pinned-['other'] skip above)
  });

  it('excludeWorkspaces skips a delivering task even in serve-all mode', async () => {
    const core = makeCore();
    deliverTask(core); // in 'default'
    const fetchJson = fakeFetch([]);
    const w = new Watcher(makeConfig({ workspaces: undefined, excludeWorkspaces: ['default'] }), makeDeps(core, fetchJson));
    await w.tick();
    expect(fetchJson.calls).toHaveLength(0);
  });

  it('self-heals a raw drag into delivering (no seeded row) via the origin resolver', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Dragged', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(t.key, { summary: 'ok' });
    // raw human move (not approve) — no delivery row seeded
    core.updateStatus(t.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(t.key).submission!.id });
    expect(core.getDelivery(t.key)).toBeNull();
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })] }],
      ['/check-runs', { body: green }],
      ['/status', { body: { statuses: [] } }],
      ['/check-suites', { body: { check_suites: [] } }],
    ]);
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    expect(core.getTask(t.key).status).toBe('done');
  });

  it('a task with no branch dragged into delivering is warned once and left for the human', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'No branch', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(t.key, { summary: 'ok' });
    core.updateStatus(t.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(t.key).submission!.id });
    const warnings: string[] = [];
    const fetchJson = fakeFetch([]);
    const deps = makeDeps(core, fetchJson, { resolveOrigin: () => null });
    deps.console = { log: () => {}, warn: (m: unknown) => warnings.push(String(m)), error: () => {} };
    const w = new Watcher(makeConfig(), deps);
    await w.tick();
    await w.tick();
    expect(core.getTask(t.key).status).toBe('delivering');
    expect(warnings.filter((m) => m.includes(t.key))).toHaveLength(1);
    expect(fetchJson.calls).toHaveLength(0);
  });

  it('repoPathOverrides: origin resolution runs against the machine-local clone (#46)', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const local = process.platform === 'win32' ? 'C:\\clones\\default' : '/clones/default';
    const originArgs: string[] = [];
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [] }], // no PR yet — the tick ends after origin resolution
    ]);
    const w = new Watcher(
      makeConfig({ repoPathOverrides: { default: local } }),
      makeDeps(core, fetchJson, {
        resolveOrigin: (repoPath: string) => {
          originArgs.push(repoPath);
          return GH_ORIGIN;
        },
      }),
    );

    await w.tick();
    expect(core.getTask(key).status).toBe('delivering'); // still watching — that's fine
    expect(originArgs.length).toBeGreaterThan(0);
    expect(new Set(originArgs)).toEqual(new Set([local])); // never the board path
  });

  it('stops tracking a delivering task a human cancelled: no poll, no PR opened, never completed', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.updateStatus(key, 'cancelled', 'human');
    const urls: string[] = [];
    const fetchJson = async (url: string, init?: { method?: string }) => {
      urls.push(`${init?.method ?? 'GET'} ${url}`);
      const body = url.includes('/pulls?') ? [ghPr({ merged: true, state: 'closed' })] : url.includes('/check-runs') ? green : { statuses: [] };
      return { status: 200, headers: {}, body };
    };
    const w = new Watcher(makeConfig(), makeDeps(core, fetchJson));
    await w.tick();
    await w.tick();
    expect(urls).toEqual([]);
    expect(core.getTask(key).status).toBe('cancelled');
  });

  describe('delivery repair budget', () => {
    const failingPr = () => fakeFetch([
      ['/pulls?head=', { body: [ghPr()] }],
      ['/pulls/42', { body: ghPr() }],
      ['/check-runs', { body: red }],
      ['/status', { body: { statuses: [] } }],
    ]);
    const failureNotes = (core: ReturnType<typeof makeCore>, key: string) =>
      core.getTask(key).activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body));

    it('N polls of the same failing delivery post one failure/v1 note and spend one attempt', async () => {
      const core = makeCore();
      const key = deliverTask(core);
      const w = new Watcher(makeConfig(), makeDeps(core, failingPr()));
      for (let i = 0; i < 4; i++) await w.tick();
      expect(failureNotes(core, key)).toHaveLength(1);
      expect(core.getRetryBudget(key, 'delivery')).toMatchObject({ attemptsUsed: 1 });
    });

    it('an exhausted budget leaves one repair_exhausted note, no status change, across polls and restarts', async () => {
      const core = makeCore();
      const key = deliverTask(core);
      core.reserveRetry(key, { operation: 'delivery', maxAttempts: 2 });
      core.reserveRetry(key, { operation: 'delivery', maxAttempts: 2 }); // 2 of 2 repairs spent
      const logs: string[] = [];
      const deps = makeDeps(core, failingPr(), { console: { log: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: () => {} } });
      const w = new Watcher(makeConfig(), deps);
      await w.tick();
      await w.tick();
      await new Watcher(makeConfig(), deps).tick(); // a watcher restart
      const t = core.getTask(key);
      expect(t.status).toBe('delivering');
      const notes = failureNotes(core, key);
      expect(notes).toHaveLength(1);
      expect(parseFailureComment(notes[0]!.body)).toMatchObject({ reason: 'repair_exhausted', source: 'watcher' });
      expect(t.failure).toMatchObject({ reason: 'repair_exhausted', skipListed: true });
      expect(logs.join('\n')).toMatch(/repair budget is exhausted/);
      expect(logs.join('\n')).not.toMatch(/raced a human move/);
    });

    it('a newer reviewer failure does not make the watcher re-report an exhausted budget', async () => {
      const core = makeCore();
      const key = deliverTask(core);
      core.reserveRetry(key, { operation: 'delivery', maxAttempts: 2 });
      core.reserveRetry(key, { operation: 'delivery', maxAttempts: 2 });
      const deps = makeDeps(core, failingPr());
      await new Watcher(makeConfig(), deps).tick();
      core.addComment(key, { actor: 'human', body: buildFailureComment({ reason: 'review_failed', source: 'reviewer', detail: 'feedback eval crashed', attempt: 1, maxAttempts: 2 }) });
      const w = new Watcher(makeConfig(), deps);
      await w.tick();
      await w.tick();
      const exhausted = failureNotes(core, key).filter((n) => parseFailureComment(n.body)?.reason === 'repair_exhausted');
      expect(exhausted).toHaveLength(1);
      expect(core.getTask(key).status).toBe('delivering');
    });

    it('Restart task restores the allowance: the next failure bounces normally', async () => {
      const core = makeCore();
      const key = deliverTask(core);
      core.reserveRetry(key, { operation: 'delivery', maxAttempts: 2 });
      core.reserveRetry(key, { operation: 'delivery', maxAttempts: 2 });
      const w = new Watcher(makeConfig(), makeDeps(core, failingPr()));
      await w.tick();
      core.restartTask(key);
      await w.tick();
      const t = core.getTask(key);
      expect(t.status).toBe('queued');
      expect(t.failure).toMatchObject({ reason: 'ci_failed', attempt: 1, maxAttempts: 2, skipListed: false });
    });
  });

  it('post-merge checks that fail after completion create exactly one linked follow-up task', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    let checks: unknown = running;
    const fetchJson = async (url: string) => {
      const mergedPr = ghPr({ merged: true, merged_at: '2026-01-01T00:00:00Z', state: 'closed' });
      const body = url.includes('/pulls?') ? [mergedPr] : url.includes('/pulls/42') ? mergedPr
        : url.includes('/check-runs') ? checks : url.includes('/check-suites') ? { check_suites: [] } : { statuses: [] };
      return { status: 200, headers: {}, body };
    };
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson));
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { checksState: 'pending' }, dependents: [] });
    checks = red;
    await w.tick();
    await w.tick();
    await new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson)).tick();
    const done = core.getTask(key);
    expect(done.delivery).toMatchObject({ checksState: 'failing' });
    expect(done.dependents).toHaveLength(1);
    expect(core.getTask(done.dependents[0]!.key)).toMatchObject({ status: 'backlog', links: [expect.objectContaining({ kind: 'url' })] });
  });

  it('post-merge checks published after the merge poll (none → pending → failing) still get a follow-up', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    let checks: unknown = { total_count: 0, check_runs: [] };
    const fetchJson = async (url: string) => {
      const mergedPr = ghPr({ merged: true, merged_at: '2026-01-01T00:00:00Z', state: 'closed' });
      const body = url.includes('/pulls?') ? [mergedPr] : url.includes('/pulls/42') ? mergedPr
        : url.includes('/check-runs') ? checks : url.includes('/check-suites') ? { check_suites: [] } : { statuses: [] };
      return { status: 200, headers: {}, body };
    };
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson));
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { checksState: 'none' }, dependents: [] });
    await w.tick(); // still nothing published
    checks = running;
    await w.tick();
    expect(core.getTask(key).delivery).toMatchObject({ checksState: 'pending' });
    checks = red;
    await w.tick();
    await w.tick();
    const done = core.getTask(key);
    expect(done.delivery).toMatchObject({ checksState: 'failing' });
    expect(done.dependents).toHaveLength(1);
  });

  it('post-merge checks published after a fast one passed (passing → pending → failing) still get one follow-up', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    let checks: unknown = green;
    const fetchJson = async (url: string) => {
      const mergedPr = ghPr({ merged: true, merged_at: '2026-01-01T00:00:00Z', state: 'closed' });
      const body = url.includes('/pulls?') ? [mergedPr] : url.includes('/pulls/42') ? mergedPr
        : url.includes('/check-runs') ? checks : url.includes('/check-suites') ? { check_suites: [] } : { statuses: [] };
      return { status: 200, headers: {}, body };
    };
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(core, fetchJson));
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { checksState: 'passing' }, dependents: [] });
    checks = { check_runs: [...green.check_runs, { ...running.check_runs[0]!, name: 'deploy' }] };
    await w.tick();
    expect(core.getTask(key).delivery).toMatchObject({ checksState: 'pending' });
    checks = { check_runs: [...green.check_runs, { ...red.check_runs[0]!, name: 'deploy' }] };
    await w.tick();
    await w.tick();
    const done = core.getTask(key);
    expect(done.delivery).toMatchObject({ checksState: 'failing' });
    expect(done.dependents).toHaveLength(1);
  });

  it.each([false, true])('a merged PR with red head checks and a green merge commit gets no follow-up (postMergeChecks %s)', async (postMergeChecks) => {
    const core = makeCore();
    const key = deliverTask(core);
    const fetchJson = async (url: string) => {
      const mergedPr = ghPr({ merged: true, merged_at: '2026-01-01T00:00:00Z', state: 'closed' });
      const body = url.includes('/pulls?') ? [mergedPr] : url.includes('/pulls/42') ? mergedPr
        : url.includes('/commits/headsha/check-runs') ? red : url.includes('/commits/mergesha/check-runs') ? green : url.includes('/check-suites') ? { check_suites: [] } : { statuses: [] };
      return { status: 200, headers: {}, body };
    };
    const w = new Watcher(makeConfig({ postMergeChecks }), makeDeps(core, fetchJson));
    await w.tick();
    await w.tick();
    const done = core.getTask(key);
    expect(done.status).toBe('done');
    expect(done.dependents).toEqual([]);
  });

  it('Azure DevOps: a merge-commit build that fails after completion creates exactly one linked follow-up', async () => {
    const core = makeCore(ADO_ORIGIN);
    const key = deliverTask(core);
    const completed = {
      pullRequestId: 7, status: 'completed', targetRefName: 'refs/heads/main', repository: { id: 'repo-guid' },
      lastMergeSourceCommit: { commitId: 'srcsha' }, lastMergeCommit: { commitId: 'mrgsha' },
    };
    let builds: unknown[] = [{ id: 31, status: 'inProgress', result: null, sourceVersion: 'mrgsha', definition: { name: 'CI' } }];
    const fetchJson = async (url: string) => {
      const body = url.includes('/pullrequests?searchCriteria') ? { value: [completed] }
        : url.includes('/pullrequests/7?') ? completed
        : url.includes('/commits/mrgsha/statuses') ? { value: [] }
        : url.includes('/_apis/build/builds?') ? { value: builds }
        : url.includes('/timeline') ? { records: [] }
        : url.includes('/pullRequests/7/statuses') ? { value: [{ state: 'succeeded', context: { name: 'PR build' } }] }
        : url.includes('/repositories/widgets?') ? { defaultBranch: 'refs/heads/main' }
        : null;
      if (body === null) throw new Error(`unrouted ${url}`);
      return { status: 200, headers: {}, body };
    };
    const deps = makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN });
    const w = new Watcher(makeConfig({ postMergeChecks: true }), deps);
    await w.tick();
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { checksState: 'pending' }, dependents: [] });
    builds = [{ id: 31, status: 'completed', result: 'failed', sourceVersion: 'mrgsha', definition: { name: 'CI' } }];
    await w.tick();
    await w.tick();
    await new Watcher(makeConfig({ postMergeChecks: true }), deps).tick(); // a watcher restart
    const done = core.getTask(key);
    expect(done.delivery).toMatchObject({ checksState: 'failing', failing: [{ name: 'CI' }] });
    expect(done.dependents).toHaveLength(1);
    const followUp = core.getTask(done.dependents[0]!.key);
    expect(followUp).toMatchObject({ status: 'backlog', workspace: done.workspace });
    expect(followUp.links).toEqual([expect.objectContaining({ kind: 'url', url: done.delivery!.prUrl })]);
  });

  it('losing a race to a human move is settled, not an error', async () => {
    const core = makeCore();
    const key = deliverTask(core);
    const fetchJson = fakeFetch([
      ['/pulls?head=', { body: [ghPr({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })] }],
      ['/check-runs', { body: green }],
      ['/status', { body: { statuses: [] } }],
      ['/check-suites', { body: { check_suites: [] } }],
    ]);
    // hijack the observation write to sneak a human force-complete in between it and completeDelivery
    const hijacked = {
      ...core,
      recordDeliveryCheck: (k: string, o: Parameters<typeof core.recordDeliveryCheck>[1]) => {
        const r = core.recordDeliveryCheck(k, o);
        core.updateStatus(k, 'done', 'human', null, undefined, undefined, { submissionId: core.getTask(k).submission!.id });
        return r;
      },
    };
    const w = new Watcher(makeConfig(), makeDeps(hijacked as typeof core, fetchJson));
    await expect(w.tick()).resolves.toBeUndefined();
    expect(core.getTask(key).status).toBe('done');
  });

  it('records a watcher heartbeat with the delivering count', async () => {
    const core = makeCore();
    deliverTask(core);
    const fetchJson = fakeFetch([['/pulls?head=', { body: [] }]]);
    const w = new Watcher(makeConfig({ name: 'watcher-test' }), makeDeps(core, fetchJson));
    await w.tick();
    const sup = core.listSupervisors().find((s) => s.name === 'watcher-test')!;
    expect(sup).toMatchObject({ kind: 'watcher', inFlight: 1, capacity: 0 });
  });

  it('reports the version of its own build with its heartbeat', async () => {
    const core = makeCore();
    const w = new Watcher(makeConfig({ name: 'watcher-build' }), { ...makeDeps(core, fakeFetch([])), version: '0.3.0-2-gabc1234' });
    await w.tick();
    expect(core.listSupervisors().find((s) => s.name === 'watcher-build')?.version).toBe('0.3.0-2-gabc1234');
  });

  it('reports the host it runs on with its heartbeat', async () => {
    const core = makeCore();
    const w = new Watcher(makeConfig({ name: 'watcher-host' }), { ...makeDeps(core, fakeFetch([])), host: 'agentvm01' });
    await w.tick();
    expect(core.listSupervisors().find((s) => s.name === 'watcher-host')?.host).toBe('agentvm01');
  });
});

// ---------------------------------------------------------------------------
// per-workspace credentials + auth-failure diagnostics
// ---------------------------------------------------------------------------
describe('per-workspace credentials', () => {
  // Records the Authorization header of every request; PR searches come back empty (one call, no PR).
  const authCapturingFetch = () => {
    const auths: (string | null)[] = [];
    const fn = async (_url: string, init: { headers: Record<string, string> }) => {
      auths.push(init.headers['Authorization'] ?? null);
      return { status: 200, headers: {}, body: { value: [] } };
    };
    return Object.assign(fn, { auths });
  };
  const basic = (pat: string): string => `Basic ${Buffer.from(`:${pat}`).toString('base64')}`;

  it('uses the per-workspace PAT (AZDO_PAT_<WORKSPACE>) over the shared AZDO_PAT', async () => {
    const core = makeCore(ADO_ORIGIN); // deliverTask lands in the seeded 'default' workspace
    deliverTask(core);
    const fetchJson = authCapturingFetch();
    const w = new Watcher(
      makeConfig(),
      makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN, env: { AZDO_PAT: 'shared', AZDO_PAT_DEFAULT: 'ws-pat' } }),
    );
    await w.tick();
    expect(fetchJson.auths[0]).toBe(basic('ws-pat'));
  });

  it('falls back to the shared AZDO_PAT when no per-workspace var is set', async () => {
    const core = makeCore(ADO_ORIGIN);
    deliverTask(core);
    const fetchJson = authCapturingFetch();
    const w = new Watcher(
      makeConfig(),
      makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN, env: { AZDO_PAT: 'shared' } }),
    );
    await w.tick();
    expect(fetchJson.auths[0]).toBe(basic('shared'));
  });

  // GitHub: a workspace token command (e.g. a GitHub App installation-token script) supplies
  // short-lived tokens the environment cannot hold.
  const ghAuthFetch = () => {
    const auths: (string | null)[] = [];
    const fn = async (_url: string, init: { headers: Record<string, string> }) => {
      auths.push(init.headers['Authorization'] ?? null);
      return { status: 200, headers: {}, body: [] };
    };
    return Object.assign(fn, { auths });
  };

  it('uses a workspace token command, caching its token until the TTL runs out', async () => {
    const core = makeCore(GH_ORIGIN);
    deliverTask(core);
    const fetchJson = ghAuthFetch();
    let clock = 1_000_000;
    let n = 0;
    const runs: string[][] = [];
    const runCommand = async (argv: string[]) => { runs.push(argv); n++; return `app-token-${n}\n`; };
    const w = new Watcher(
      makeConfig({ github: { ...makeConfig().github, tokenCommands: { default: ['/home/u/bin/github-app-token.sh'] }, tokenCommandTtlSeconds: 3000 } }),
      makeDeps(core, fetchJson, { env: { GITHUB_TOKEN: 'shared' }, now: () => clock, runCommand }),
    );
    await w.tick();
    expect(fetchJson.auths[0]).toBe('Bearer app-token-1');
    expect(runs).toEqual([['/home/u/bin/github-app-token.sh']]);

    clock += 2_999_000; // still inside the TTL: the cached token is reused, the command not re-run
    await w.tick();
    expect(fetchJson.auths.at(-1)).toBe('Bearer app-token-1');
    expect(runs).toHaveLength(1);

    clock += 120_000; // past the TTL (and past the per-delivery poll spacing): a fresh token
    await w.tick();
    expect(fetchJson.auths.at(-1)).toBe('Bearer app-token-2');
    expect(runs).toHaveLength(2);
  });

  it('falls back to the environment when the token command fails, and warns once', async () => {
    const core = makeCore(GH_ORIGIN);
    deliverTask(core);
    const fetchJson = ghAuthFetch();
    const warnings: string[] = [];
    const w = new Watcher(
      makeConfig({ github: { ...makeConfig().github, tokenCommands: { default: ['/missing'] } } }),
      makeDeps(core, fetchJson, {
        env: { GITHUB_TOKEN: 'shared' }, runCommand: async () => { throw new Error('ENOENT'); },
        console: { log: () => {}, warn: (m: string) => void warnings.push(m), error: () => {} },
      }),
    );
    await w.tick();
    await w.tick();
    expect(fetchJson.auths[0]).toBe('Bearer shared');
    expect(warnings.filter((m) => m.includes('token command'))).toHaveLength(1);
  });

  it('a PAT stored on the workspace still wins over the token command', async () => {
    const core = makeCore(GH_ORIGIN);
    deliverTask(core);
    core.updateWorkspace('default', { pat: 'board-pat' });
    const fetchJson = ghAuthFetch();
    let ran = false;
    const w = new Watcher(
      makeConfig({ github: { ...makeConfig().github, tokenCommands: { default: ['/home/u/bin/github-app-token.sh'] } } }),
      makeDeps(core, fetchJson, { runCommand: async () => { ran = true; return 'app-token'; } }),
    );
    await w.tick();
    expect(fetchJson.auths[0]).toBe('Bearer board-pat');
    expect(ran).toBe(false);
  });

  it('classifies an ADO 203 as an auth failure and names the exact env var to set', async () => {
    const core = makeCore(ADO_ORIGIN);
    const key = deliverTask(core);
    const warnings: string[] = [];
    const fetchJson = async () => ({ status: 203, headers: {}, body: '<html>sign in</html>' });
    const w = new Watcher(
      makeConfig(),
      makeDeps(core, fetchJson, {
        resolveOrigin: () => ADO_ORIGIN,
        env: {}, // no PAT at all
        console: { log: () => {}, warn: (...a: unknown[]) => void warnings.push(a.map(String).join(' ')), error: () => {} },
      }),
    );
    await w.tick();
    const msg = warnings.join('\n');
    expect(msg).toContain('auth failed (203)');
    expect(msg).toContain('AZDO_PAT_DEFAULT'); // the per-workspace var to set
    expect(core.getTask(key).status).toBe('delivering'); // a sign-in page is never treated as a merged PR
  });

  it('evicts a cached command token on 401/403 and applies a cooldown against repeated refresh loops', async () => {
    const core = makeCore(GH_ORIGIN);
    deliverTask(core, 'task one');
    let clock = 1_000_000;
    let tokenSeq = 0;
    const runs: string[][] = [];
    const auths: Array<string | undefined> = [];
    let rejectWith401 = false;
    const fetchJson = (async (url: string, init: { headers?: Record<string, string> }) => {
      auths.push(init.headers?.['Authorization']);
      if (rejectWith401) return { status: 401, headers: {}, body: { message: 'Bad credentials' } };
      if (url.includes('/pulls?head=')) return { status: 200, headers: {}, body: [ghPr()] };
      if (url.includes('/pulls/')) return { status: 200, headers: {}, body: ghPr() };
      if (url.includes('/check-runs')) return { status: 200, headers: {}, body: { check_runs: [] } };
      if (url.includes('/status')) return { status: 200, headers: {}, body: { state: 'pending', statuses: [] } };
      if (url.includes('/check-suites')) return { status: 200, headers: {}, body: { check_suites: [] } };
      throw new Error(`unexpected ${url}`);
    }) as FetchJson;

    const runCommand = async (argv: string[]) => {
      runs.push(argv);
      tokenSeq += 1;
      return `app-token-${tokenSeq}\n`;
    };
    const w = new Watcher(
      makeConfig({ pollSeconds: 5, github: { ...makeConfig().github, tokenCommands: { default: ['/bin/token.sh'] }, tokenCommandTtlSeconds: 3000 } }),
      makeDeps(core, fetchJson, { env: { GITHUB_TOKEN: 'fallback-env' }, now: () => clock, runCommand }),
    );

    // First poll caches app-token-1
    await w.tick();
    expect(runs).toHaveLength(1);
    expect(auths[0]).toBe('Bearer app-token-1');

    // Token is revoked mid-TTL: 401 evicts app-token-1; after task backoff, next poll refreshes to app-token-2
    rejectWith401 = true;
    clock += 10_000;
    await w.tick();
    expect(runs).toHaveLength(1); // still used cached app-token-1, got 401 and evicted it

    rejectWith401 = false;
    clock += 15_000; // past first backoff (10s)
    await w.tick();
    expect(runs).toHaveLength(2); // refreshed immediately even though 3000s TTL hadn't elapsed
    expect(auths.at(-1)).toBe('Bearer app-token-2');

    // Now simulate two consecutive 401s inside the 30s cooldown window:
    // First 401 evicts app-token-2; second 401 after refresh engages cooldown so a 3rd poll uses fallback instead of looping.
    rejectWith401 = true;
    clock += 1_000;
    await w.tick(); // 401 on app-token-2 -> evicts (eviction #1 at T)
    clock += 11_000; // past backoff (10s), within 30s cooldown window
    await w.tick(); // spawns app-token-3 -> 401 -> evicts + engages 30s cooldown (eviction #2)
    expect(runs).toHaveLength(3);

    // Add a second task in the same workspace to attempt a poll immediately during cooldown
    deliverTask(core, 'task two');
    await w.tick();
    // Command was NOT re-run during cooldown; fell back to GITHUB_TOKEN
    expect(runs).toHaveLength(3);
    expect(auths.at(-1)).toBe('Bearer fallback-env');
  });

  it('scopes rate-limit pauses by provider+org so unrelated providers/orgs keep polling', async () => {
    const core = openCore(':memory:', {
      resolveOrigin: (p) => p === '/repo/gh' ? GH_ORIGIN : 'https://github.com/other-org/widgets.git',
    });
    core.createWorkspace({ name: 'gh-acme', repoPath: '/repo/gh' });
    core.createWorkspace({ name: 'gh-other', repoPath: '/repo/other' });

    const seedDeliver = (ws: string, title: string) => {
      const t = core.createTask({ title, spec: 's', acceptanceCriteria: 'a', workspace: ws });
      core.updateStatus(t.key, 'queued', 'human');
      const c = core.claimNextTask({ taskKey: t.key, claimedBy: 'w' });
      core.submitResult(t.key, { summary: 'done', executionId: c!.executionId });
      const sub = core.getTask(t.key).submission!;
      core.reviewApprove(t.key, null, null, { submissionId: sub.id });
      return t.key;
    };
    const acmeKey = seedDeliver('gh-acme', 'Acme task');
    const otherKey = seedDeliver('gh-other', 'Other org task');

    let clock = 1_000_000;
    const reset = Math.ceil((clock + 60_000) / 1000);
    const seenUrls: string[] = [];
    const fetchJson = (async (url: string) => {
      seenUrls.push(url);
      if (url.includes('/repos/acme/')) {
        return { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, body: { message: 'rate limit' } };
      }
      if (url.includes('/pulls?head=')) return { status: 200, headers: {}, body: [ghPr({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })] };
      return { status: 200, headers: {}, body: {} };
    }) as FetchJson;

    const w = new Watcher(
      makeConfig({ workspaces: ['gh-acme', 'gh-other'] }),
      makeDeps(core, fetchJson, {
        now: () => clock,
        resolveOrigin: (p) => p === '/repo/gh' ? GH_ORIGIN : 'https://github.com/other-org/widgets.git',
      }),
    );

    await w.tick();
    // acme hit rate limit, while other-org was NOT blocked and completed its merged PR
    expect(core.getTask(acmeKey).status).toBe('delivering');
    expect(core.getTask(otherKey).status).toBe('done');

    const acmeCallsAfterFirst = seenUrls.filter((u) => u.includes('/repos/acme/')).length;
    await w.tick();
    // acme stays paused during its rate-limit window
    expect(seenUrls.filter((u) => u.includes('/repos/acme/')).length).toBe(acmeCallsAfterFirst);
  });
});
