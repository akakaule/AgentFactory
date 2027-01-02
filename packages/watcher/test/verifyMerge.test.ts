import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpCore, expectedRevisionOf, openCore, type Core } from '@agentfactory/core';
import { buildApp } from '../../web/server/app.js';
import { Watcher } from '../src/watcher.js';
import type { FetchResponse, WatcherCore } from '../src/types.js';
import type { WatcherConfig } from '../src/config.js';
import { ADO_ORIGIN, GH_ORIGIN, deliverTask, ghPr, makeConfig, makeDeps } from './helpers.js';

const T0 = Date.parse('2026-03-01T12:00:00.000Z');
const MIN = 60_000, HOUR = 60 * MIN;
const MERGE = 'b'.repeat(40);
const URL42 = 'https://github.com/acme/widgets/pull/42';

const run = (name: string, conclusion: string | null, over: Record<string, unknown> = {}) =>
  ({ name, status: conclusion === null ? 'in_progress' : 'completed', conclusion, html_url: `https://ci/${name}`, details_url: null, ...over });

/** One made-up GitHub repository with one pull request; every request is kept. */
class Host {
  calls: string[] = [];
  pr: Record<string, unknown> = ghPr({ state: 'closed', merged: true, merged_at: new Date(T0).toISOString(), merge_commit_sha: MERGE, head: { sha: 'a'.repeat(40) } });
  headRuns: unknown[] = [run('gate', 'success')];
  runs: unknown[] = [];
  statuses: unknown[] = [];
  /** What the check-runs list claims to hold; more than it does = an incomplete answer. */
  total: number | undefined;
  /** HTTP status of every checks request; 200 = answer. */
  checksStatus = 200;
  prStatus = 200;
  /** Runs while a checks request is under way. */
  during: (() => void | Promise<void>) | null = null;
  fetch = async (url: string): Promise<FetchResponse> => {
    this.calls.push(url);
    const ok = (body: unknown, status = 200): FetchResponse => ({ status, headers: {}, body });
    if (url.includes('/pulls')) return this.prStatus !== 200 ? ok({ message: 'no' }, this.prStatus) : ok(url.includes('/pulls?') ? [this.pr] : this.pr);
    const onMerge = url.includes(`/commits/${MERGE}/`);
    if (onMerge && url.includes('/check-runs')) { const d = this.during; this.during = null; await d?.(); }
    if (onMerge && this.checksStatus !== 200) return ok({ message: 'refused' }, this.checksStatus);
    if (url.includes('/check-runs')) { const r = onMerge ? this.runs : this.headRuns; return ok({ check_runs: r, ...(onMerge && this.total !== undefined ? { total_count: this.total } : {}) }); }
    if (url.includes('/check-suites')) return ok({ check_suites: [] });
    if (url.includes('/status')) return ok({ statuses: onMerge ? this.statuses : [] });
    throw new Error(`unrouted ${url}`);
  };
  checksCalls = () => this.calls.filter((u) => u.includes('/commits/'));
}

const at = (ms: number) => vi.setSystemTime(T0 + ms);
const post = (core: Core, key: string) => core.getTask(key).delivery!.postMerge!;
const followUps = (core: Core) => core.listTasks({}).filter((t) => t.title.startsWith('Fix post-merge checks'));

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); at(0); });
afterEach(() => { vi.useRealTimers(); });

describe.each(['database', 'http'] as const)('named checks on the merge commit, %s backend', (backend) => {
  let core: Core, host: Host, key: string;
  const via = (c: Core): WatcherCore => {
    if (backend === 'database') return c;
    const app = buildApp(c, { auth: { mode: 'token' } });
    const token = c.createApiToken({ label: 'w', isService: true, isSupervisor: true }).token;
    return createHttpCore('http://board', token, { fetchImpl: ((u: string, i?: RequestInit) => app.request(u, i)) as typeof fetch });
  };
  const watcher = (config: Partial<WatcherConfig> = {}, c: Core = core, h: Host = host) =>
    new Watcher(makeConfig(config), makeDeps(via(c) as Core, h.fetch));

  beforeEach(() => {
    core = openCore(':memory:', { resolveOrigin: () => GH_ORIGIN });
    host = new Host();
    core.updateWorkspace('default', { requiredChecks: ['gate'], verifyMerge: true });
    key = deliverTask(core);
  });

  it('case one: a red named check makes exactly one follow-up, also after ten more reads and a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-merge-'));
    try {
      const file = join(dir, 'board.db');
      let c = openCore(file, { resolveOrigin: () => GH_ORIGIN });
      c.updateWorkspace('default', { requiredChecks: ['gate'], verifyMerge: true });
      const k = deliverTask(c);
      host.runs = [run('gate', 'failure')];
      const w = watcher({}, c);
      await w.tick();
      expect(c.getTask(k).status).toBe('done');
      expect(post(c, k)).toMatchObject({ state: 'red', sha: MERGE, checks: [{ name: 'gate', outcome: 'red', url: 'https://ci/gate' }], settledAt: expect.any(String) });
      expect(followUps(c)).toHaveLength(1);
      expect(post(c, k).followUp).toBe(followUps(c)[0]!.key);
      const asked = host.calls.length;
      for (let i = 1; i <= 10; i++) { at(i * 5 * MIN); await w.tick(); }
      c.close();
      c = openCore(file, { resolveOrigin: () => GH_ORIGIN });
      await watcher({ postMergeChecks: true }, c).tick();
      expect(followUps(c)).toHaveLength(1);
      expect(host.calls).toHaveLength(asked);
      c.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('case two: a named check that never ran is not verified at the first read after an hour, and never green', async () => {
    host.runs = [run('lint', 'success')];
    const w = watcher();
    for (const m of [0, 1, 30, 59]) {
      at(m * MIN); await w.tick();
      expect(post(core, key)).toMatchObject({ state: 'watching', settledAt: null });
      expect(core.getTask(key).delivery!.checksState).not.toBe('passing');
    }
    at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'not_verified', reason: 'check_missing', checks: [{ name: 'gate', outcome: 'missing' }] });
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');
    expect(followUps(core)).toHaveLength(0);
    const asked = host.calls.length;
    at(2 * HOUR); await w.tick();
    expect(host.calls).toHaveLength(asked);
  });

  it('case three: only an unrelated red check makes no follow-up, also when an older watcher reports it', async () => {
    host.runs = [run('gate', 'success'), run('deploy', 'failure')];
    await watcher({ postMergeChecks: true }).tick();
    const d = core.getTask(key).delivery!;
    const old = { prUrl: URL42, prId: '#42', prState: 'merged' as const, checksState: 'failing' as const, checksTarget: 'merge_commit' as const, failing: [{ name: 'deploy', url: null }] };
    expect(core.recordDeliveryCheck(key, { ...old, expected: { status: 'done', branch: d.branch, prUrl: d.prUrl, stateChangedAt: d.stateChangedAt } }).accepted).toBe(false);
    const second = deliverTask(core, 'Merged while an older watcher ran');
    core.recordDeliveryCheck(second, { ...old, prUrl: URL42.replace('42', '43'), prId: '#43' });
    expect(post(core, second)).toMatchObject({ state: 'watching' });
    expect(core.getTask(second).delivery!.failing).toEqual([]);
    expect(followUps(core)).toHaveLength(0);
  });

  it('case four: a check pending for ever is unknown, not finished, at six hours, and nothing is asked afterwards', async () => {
    host.runs = [run('gate', null)];
    const w = watcher();
    for (const h of [0, 1, 3, 5.9]) { at(h * HOUR); await w.tick(); }
    expect(post(core, key)).toMatchObject({ state: 'watching', checks: [{ outcome: 'pending' }] });
    const asked = host.calls.length;
    at(6 * HOUR);
    // the page is right even before a watcher looks
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'not_finished', settledAt: null });
    await w.tick(); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'not_finished', settledAt: expect.any(String) });
    expect(host.calls).toHaveLength(asked);
  });

  it('case five: a merge found too late is unknown, not read in time, without a checks request', async () => {
    host.runs = [run('gate', 'failure')];
    at(7 * HOUR);
    await watcher().tick();
    expect(core.getTask(key).status).toBe('done');
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'not_read_in_time', mergedAt: new Date(T0).toISOString(), lastReadAt: null, settledAt: expect.any(String) });
    expect(host.checksCalls()).toEqual([]);
    expect(followUps(core)).toHaveLength(0);
  });

  it('case five, second form: the watcher was down after it found the merge', async () => {
    await watcher().tick();
    const asked = host.calls.length;
    at(8 * HOUR);
    await watcher().tick();
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'not_read_in_time', settledAt: expect.any(String) });
    expect(host.calls).toHaveLength(asked);
  });

  it('case six: an early green followed by red within the hour makes one follow-up', async () => {
    host.runs = [run('gate', 'success')];
    const w = watcher();
    await w.tick();
    expect(post(core, key).state).toBe('watching'); // the read that finds the merge may only settle red
    at(5 * MIN); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'green', settledAt: null });
    expect(core.getTask(key).delivery!.checksState).toBe('pending');
    host.runs = [run('gate', 'success'), run('gate', 'timed_out')];
    at(20 * MIN); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'red' });
    expect(core.getTask(key).delivery).toMatchObject({ checksState: 'failing', failing: [{ name: 'gate' }] });
    expect(followUps(core)).toHaveLength(1);
  });

  it('green is final from a complete read at exactly one hour', async () => {
    host.runs = [run('gate', 'success')];
    const w = watcher();
    await w.tick();
    at(HOUR - 1); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'green', settledAt: null });
    at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'green', reason: null, lastReadAt: new Date(T0 + HOUR).toISOString(), settledAt: new Date(T0 + HOUR).toISOString() });
    expect(core.getTask(key).delivery).toMatchObject({ checksState: 'passing', checksTarget: 'merge_commit', mergeCommitSha: MERGE });
  });

  it.each(['skipped', 'neutral', 'cancelled', 'action_required', 'stale', 'startup_failure', 'brand_new_word'])('a named check that ended %s is no verdict, never green or red', async (word) => {
    host.runs = [run('gate', word)];
    const w = watcher();
    await w.tick();
    at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'not_verified', reason: 'no_verdict', checks: [{ outcome: 'no_verdict' }] });
    expect(core.getTask(key).evidence.filter((e) => e.source === 'provider')).toMatchObject([{ label: 'gate', state: 'unverified' }]);
    expect(followUps(core)).toHaveLength(0);
  });

  it('a commit status named in the setting counts, and error is red', async () => {
    host.statuses = [{ context: 'gate', state: 'error', target_url: null }];
    await watcher().tick();
    expect(post(core, key).state).toBe('red');
  });

  it('a green gate counts although the parts it judges were skipped', async () => {
    host.runs = [run('gate', 'success'), run('part-1', 'skipped')];
    const w = watcher();
    await w.tick(); at(HOUR); await w.tick();
    expect(post(core, key).state).toBe('green');
  });

  it.each([[['success', null], 'pending'], [['success', 'skipped'], 'no_verdict'], [[null, 'skipped'], 'pending']] as const)('the same name twice counts by its worst report: %j', async (words, outcome) => {
    host.runs = words.map((x) => run('gate', x));
    await watcher().tick();
    expect(post(core, key).checks).toMatchObject([{ outcome }]);
  });

  it('a missing merge commit with a green head is a failed attempt and never green', async () => {
    host.pr = { ...host.pr, merge_commit_sha: null };
    const w = watcher();
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(post(core, key)).toMatchObject({ state: 'watching', sha: null, lastError: expect.stringContaining('merge commit') });
    at(HOUR); await w.tick();
    at(6 * HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'read_error' });
  });

  it('an incomplete answer with one success is a failed attempt, but red in it counts', async () => {
    host.runs = [run('gate', 'success')]; host.total = 5;
    const w = watcher();
    await w.tick(); at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', lastReadAt: null, lastError: expect.any(String) });
    host.runs = [run('gate', 'failure')];
    at(2 * HOUR); await w.tick();
    expect(post(core, key).state).toBe('red');
  });

  it('a named check seen pending in an incomplete answer removes green so far', async () => {
    host.runs = [run('gate', 'success')];
    const w = watcher();
    await w.tick(); at(5 * MIN); await w.tick();
    host.runs = [run('gate', null)]; host.total = 5;
    at(10 * MIN); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', lastReadAt: new Date(T0 + 5 * MIN).toISOString() });
  });

  it('a refused checks request after the merge still completes the task and fixes the commit', async () => {
    host.checksStatus = 403;
    await watcher().tick();
    expect(core.getTask(key).status).toBe('done');
    expect(post(core, key)).toMatchObject({ state: 'watching', sha: MERGE, lastError: expect.stringContaining('403') });
    host.checksStatus = 200; host.runs = [run('gate', 'success')];
    host.pr = { ...host.pr, merge_commit_sha: 'c'.repeat(40) };
    at(HOUR); await watcher().tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', sha: MERGE, lastError: expect.any(String) });
  });

  it('an early green followed only by errors ends unknown', async () => {
    host.runs = [run('gate', 'success')];
    await watcher().tick();
    at(30 * MIN); await watcher().tick();
    expect(post(core, key).state).toBe('green');
    host.prStatus = 500;
    at(HOUR); await watcher().tick();
    expect(post(core, key)).toMatchObject({ state: 'green', settledAt: null, lastError: expect.stringContaining('500'), lastReadAt: new Date(T0 + 30 * MIN).toISOString() });
    at(6 * HOUR); await watcher().tick();
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'read_error', lastReadAt: new Date(T0 + 30 * MIN).toISOString() });
  });

  it('a pull request of another repository with the same number gives no evidence', async () => {
    host.pr = { ...host.pr, html_url: 'https://github.com/other/widgets/pull/42' };
    host.runs = [run('gate', 'failure')];
    await watcher({ postMergeChecks: true }).tick();
    expect(core.getTask(key).status).toBe('done');
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'read_error', lastError: expect.stringContaining('other'), settledAt: expect.any(String) });
    expect(followUps(core)).toHaveLength(0);
  });

  it('the owner and repository compare without case', async () => {
    host.pr = { ...host.pr, html_url: 'https://github.com/ACME/Widgets/pull/42' };
    host.runs = [run('gate', 'failure')];
    await watcher().tick();
    expect(post(core, key).state).toBe('red');
  });

  it('a read begun before six hours and answered after them is dropped, also a red one', async () => {
    const w = watcher();
    await w.tick();
    host.runs = [run('gate', 'failure')];
    host.during = () => { at(6 * HOUR); };
    at(6 * HOUR - MIN); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'not_read_in_time', settledAt: expect.any(String) });
    expect(followUps(core)).toHaveLength(0);
  });

  it('two reads at once: the one that started last wins, though the earlier one answers first', async () => {
    await watcher().tick();
    at(HOUR);
    const slow = new Host(), fast = new Host();
    slow.runs = [run('gate', 'failure')]; fast.runs = [run('gate', 'success')];
    let release!: () => void, started!: () => void;
    const begun = new Promise<void>((r) => { started = r; });
    fast.during = async () => { // the earlier read waits until the later one has begun
      const later = watcher({}, core, slow).tick();
      await begun;
      void later; pending = later;
    };
    let pending: Promise<void> = Promise.resolve();
    slow.during = () => { started(); return new Promise<void>((r) => { release = r; }); };
    await watcher({}, core, fast).tick();
    expect(post(core, key)).toMatchObject({ state: 'watching' });
    release(); await pending;
    expect(post(core, key).state).toBe('red');
    expect(followUps(core)).toHaveLength(1);
  });

  it('switched off and on again leaves the old record settled', async () => {
    const w = watcher();
    await w.tick();
    core.updateWorkspace('default', { verifyMerge: false });
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'switched_off', settledAt: expect.any(String) });
    core.updateWorkspace('default', { verifyMerge: true });
    const asked = host.calls.length;
    at(HOUR); await w.tick();
    expect(post(core, key).reason).toBe('switched_off');
    expect(host.calls).toHaveLength(asked);
  });

  it('switched off after six hours: the six hours go first', async () => {
    await watcher().tick();
    at(6 * HOUR);
    core.updateWorkspace('default', { verifyMerge: null });
    expect(post(core, key).reason).toBe('not_read_in_time');
  });

  it('switched off while a read is under way: the answer is dropped', async () => {
    const w = watcher();
    await w.tick();
    host.runs = [run('gate', 'failure')];
    host.during = () => { core.updateWorkspace('default', { verifyMerge: false }); };
    at(5 * MIN); await w.tick();
    expect(post(core, key).reason).toBe('switched_off');
    expect(followUps(core)).toHaveLength(0);
  });

  it.each([[false, 'unknown', 0], [true, 'failing', 1]] as const)('switched off during the read that finds the merge, global switch %s', async (postMergeChecks, checksState, made) => {
    host.runs = [run('gate', 'failure')];
    host.during = () => { core.updateWorkspace('default', { verifyMerge: false }); };
    await watcher({ postMergeChecks }).tick();
    const t = core.getTask(key);
    expect(t.status).toBe('done');
    expect(t.delivery).not.toHaveProperty('postMerge');
    expect(t.delivery!.checksState).toBe(checksState);
    expect(followUps(core)).toHaveLength(made);
  });

  it('a late answer after a reopen does not touch the new row', async () => {
    const w = watcher();
    await w.tick();
    host.runs = [run('gate', 'failure')];
    host.during = () => { core.updateStatus(key, 'queued', 'human'); };
    at(5 * MIN); await w.tick();
    expect(core.getTask(key).delivery).toBeNull();
    expect(followUps(core)).toHaveLength(0);
  });

  it('a failed read from before a reopen does not count for the next record, though the numbers are the same', async () => {
    await watcher().tick();
    const old = core.getTask(key).delivery!;
    const expected = { status: 'done' as const, branch: old.branch, prUrl: old.prUrl, stateChangedAt: old.stateChangedAt };
    expect(core.beginPostMergeRead(key).attempt).toBe(1);
    at(MIN);
    core.updateStatus(key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w2' });
    core.submitResult(key, { summary: 'again' });
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    host.pr = { ...host.pr, number: 43, html_url: URL42.replace('42', '43') };
    await watcher().tick();
    expect(core.beginPostMergeRead(key).attempt).toBe(1);
    expect((await via(core).recordDeliveryCheckFailure(key, { error: 'late', expected, postMergeAttempt: 1 })).recorded).toBe(false);
    expect(post(core, key).lastError).toBeNull();
  });

  it('a very long error from the host does not lose the merge', async () => {
    const fetchJson = host.fetch;
    host.fetch = async (url) => { if (url.includes('/commits/')) throw new Error('x'.repeat(5000)); return fetchJson(url); };
    await watcher().tick();
    expect(core.getTask(key).status).toBe('done');
    expect(post(core, key).lastError!.length).toBeLessThanOrEqual(500);
  });

  it('a watcher whose clock is far ahead costs one tick, not the outcome', async () => {
    host.runs = [run('gate', 'success')];
    const w = new Watcher(makeConfig(), makeDeps(via(core) as Core, host.fetch, { now: () => Date.now() + 10 * HOUR }));
    await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', lastError: null, lastReadAt: null });
    at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'green', settledAt: expect.any(String) });
  });

  it('a person who marks the task done gets no record', () => {
    core.updateStatus(key, 'done', 'human');
    expect(core.getTask(key).delivery).not.toHaveProperty('postMerge');
  });

  it('a merge time later than the board clock, or none, reads as the board clock', async () => {
    host.pr = { ...host.pr, merged_at: new Date(T0 + 3 * HOUR).toISOString() };
    await watcher().tick();
    expect(post(core, key).mergedAt).toBe(new Date(T0).toISOString());
  });

  it('an archived task takes no late answer', async () => {
    const w = watcher();
    await w.tick();
    host.runs = [run('gate', 'failure')];
    host.during = () => { core.archiveTask(key); };
    at(5 * MIN); await w.tick();
    expect(post(core, key).state).toBe('watching');
    expect(followUps(core)).toHaveLength(0);
  });

  it('a task that was already done before the setting came on gets no record', async () => {
    core.updateWorkspace('default', { verifyMerge: false });
    await watcher().tick();
    core.updateWorkspace('default', { verifyMerge: true });
    const asked = host.calls.length;
    await watcher().tick();
    expect(core.getTask(key).delivery).not.toHaveProperty('postMerge');
    expect(host.calls).toHaveLength(asked);
  });

  it('case eight: the record has commit, check name, reason and times', async () => {
    const w = watcher();
    await w.tick(); at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({
      required: ['gate'], prUrl: URL42, mergedAt: new Date(T0).toISOString(), sha: MERGE, state: 'not_verified', reason: 'check_missing',
      checks: [{ name: 'gate', outcome: 'missing', url: null }], lastReadAt: new Date(T0 + HOUR).toISOString(), settledAt: new Date(T0 + HOUR).toISOString(),
    });
  });
});

describe('with the setting off or not configured', () => {
  const cases = [false, true].flatMap((postMergeChecks) => (['legacy', 'required', 'none'] as const).flatMap((ciMode) =>
    (['off', 'no names'] as const).map((how) => ({ postMergeChecks, ciMode, how }))));

  it.each(cases)('case seven: the same requests and rows, %j', async ({ postMergeChecks, ciMode, how }) => {
    const observe = async (touch: boolean) => {
      at(0);
      const core = openCore(':memory:', { resolveOrigin: () => GH_ORIGIN });
      const host = new Host();
      host.runs = [run('gate', 'failure')];
      core.updateWorkspace('default', { ciMode, requiredChecks: how === 'off' ? ['gate'] : null, ...(touch ? { verifyMerge: how === 'no names' } : {}) });
      const key = deliverTask(core);
      const w = new Watcher(makeConfig({ postMergeChecks }), makeDeps(core, host.fetch));
      for (const m of [0, 10, 90]) { at(m * MIN); await w.tick(); }
      const t = core.getTask(key);
      return { calls: host.calls, delivery: t.delivery, activity: t.activity.map((a) => a.body), follow: followUps(core).length };
    };
    const plain = await observe(false);
    expect(plain).toMatchSnapshot(); // recorded before the setting existed
    expect(await observe(true)).toEqual(plain);
    expect(plain.delivery).not.toHaveProperty('postMerge');
    // what the watcher asks and concludes today
    const sha = postMergeChecks ? MERGE : 'a'.repeat(40);
    expect(plain.calls.slice(1, 3).every((u) => u.includes(`/commits/${sha}/`))).toBe(true);
    expect(plain.follow).toBe(postMergeChecks && ciMode !== 'none' && !(ciMode === 'required' && how === 'no names') ? 1 : 0);
  });

  it('case seven, Azure DevOps: the setting changes nothing', async () => {
    const observe = async (verifyMerge: boolean) => {
      at(0);
      const core = openCore(':memory:', { resolveOrigin: () => ADO_ORIGIN });
      core.updateWorkspace('default', { requiredChecks: ['gate'], ...(verifyMerge ? { verifyMerge } : {}) });
      const key = deliverTask(core);
      const calls: string[] = [];
      const fetchJson = async (url: string) => {
        calls.push(url);
        return { status: 200, headers: {}, body: url.includes('/pullrequests') || url.includes('/pullRequests')
          ? { value: [{ pullRequestId: 7, status: 'completed', lastMergeSourceCommit: { commitId: 'a'.repeat(40) }, lastMergeCommit: { commitId: MERGE }, repository: { webUrl: 'https://dev.azure.com/acme/Widgets/_git/widgets' } }] } : { value: [] } };
      };
      await new Watcher(makeConfig(), makeDeps(core, fetchJson, { resolveOrigin: () => ADO_ORIGIN })).tick();
      return { calls, delivery: core.getTask(key).delivery };
    };
    const off = await observe(false);
    expect(off).toMatchSnapshot();
    expect(off.calls.length).toBeGreaterThan(0);
    expect(await observe(true)).toEqual(off);
    expect(off.delivery).not.toHaveProperty('postMerge');
  });
});
