import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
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
/** The commit every delivery here is approved at, and the head of the made-up pull request. */
const HEAD = 'a'.repeat(40);
const URL42 = 'https://github.com/acme/widgets/pull/42';

const run = (name: string, conclusion: string | null, over: Record<string, unknown> = {}) =>
  ({ name, status: conclusion === null ? 'in_progress' : 'completed', conclusion, html_url: `https://ci/${name}`, details_url: null, ...over });

/** One made-up GitHub repository with one pull request; every request is kept. */
class Host {
  calls: string[] = [];
  pr: Record<string, unknown> = ghPr({ state: 'closed', merged: true, merged_at: new Date(T0).toISOString(), merge_commit_sha: MERGE, head: { sha: 'a'.repeat(40) } });
  /** An older pull request on the same branch, with the runs on its merge commit. */
  older: { pr: Record<string, unknown>; runs: unknown[] } | null = null;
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
  /** Runs while a pull request call is under way. */
  duringPr: (() => void | Promise<void>) | null = null;
  /** The HTTP status of one request; undefined = the usual answer. */
  refuse: (url: string) => number | undefined = () => undefined;
  fetch = async (url: string): Promise<FetchResponse> => {
    this.calls.push(url);
    const ok = (body: unknown, status = 200): FetchResponse => ({ status, headers: {}, body });
    const refused = this.refuse(url);
    if (refused) return ok({ message: 'refused' }, refused);
    if (url.includes('/pulls')) { const d = this.duringPr; this.duringPr = null; await d?.(); }
    if (url.includes('/pulls')) return this.prStatus !== 200 ? ok({ message: 'no' }, this.prStatus) : ok(url.includes('/pulls?') ? [this.pr, ...(this.older ? [this.older.pr] : [])] : this.older && url.endsWith(`/${String(this.older.pr.number)}`) ? this.older.pr : this.pr);
    if (this.older && url.includes(`/commits/${String(this.older.pr.merge_commit_sha)}/check-runs`)) return ok({ check_runs: this.older.runs });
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

/** Like deliverTask, with the approved commit known. */
const deliverAt = (core: Core, title = 'Ship the widget', headSha: string | null = HEAD): string => {
  const { key } = core.createTask({ title, spec: 'spec', acceptanceCriteria: 'ac' });
  core.updateStatus(key, 'queued', 'human');
  approveAt(core, key, headSha);
  return key;
};
const approveAt = (core: Core, key: string, headSha: string | null): void => {
  core.claimNextTask({ claimedBy: 'worker' });
  core.submitResult(key, { summary: 'done', ...(headSha ? { revision: { headSha, source: 'origin' as const } } : {}) });
  expect(core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key))).status).toBe('delivering');
};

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
    key = deliverAt(core);
  });

  it('case one: a red named check makes exactly one follow-up, also after ten more reads and a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-merge-'));
    try {
      const file = join(dir, 'board.db');
      let c = openCore(file, { resolveOrigin: () => GH_ORIGIN });
      c.updateWorkspace('default', { requiredChecks: ['gate'], verifyMerge: true });
      const k = deliverAt(c);
      host.runs = [run('gate', 'failure')];
      const w = watcher({}, c);
      await w.tick();
      expect(c.getTask(k).status).toBe('done');
      await w.tick();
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
    const w = watcher({ postMergeChecks: true });
    await w.tick(); await w.tick();
    const d = core.getTask(key).delivery!;
    const old = { prUrl: URL42, prId: '#42', prState: 'merged' as const, checksState: 'failing' as const, checksTarget: 'merge_commit' as const, failing: [{ name: 'deploy', url: null }] };
    expect(core.recordDeliveryCheck(key, { ...old, expected: { status: 'done', branch: d.branch, prUrl: d.prUrl, stateChangedAt: d.stateChangedAt } }).accepted).toBe(false);
    const second = deliverAt(core, 'Merged while an older watcher ran');
    core.recordDeliveryCheck(second, { ...old, prUrl: URL42.replace('42', '43'), prId: '#43' });
    expect(post(core, second)).toMatchObject({ state: 'unknown', reason: 'other_commit', settledAt: expect.any(String) });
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
    expect(post(core, key).state).toBe('watching'); // the read that finds the merge proves nothing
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
    const w = watcher();
    await w.tick(); await w.tick();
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
    const w = watcher();
    await w.tick(); await w.tick();
    expect(post(core, key).checks).toMatchObject([{ outcome }]);
  });

  it('a missing merge commit with a green head is a failed attempt and never green', async () => {
    host.pr = { ...host.pr, merge_commit_sha: null };
    const w = watcher();
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(post(core, key)).toMatchObject({ state: 'watching', sha: null, lastError: null });
    at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', sha: null, lastError: expect.stringContaining('merge commit') });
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
    const w = watcher();
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    await w.tick();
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

  it.each([[false, 'unknown', 0], [true, 'failing', 1]] as const)('switched off during the read that finds the merge, global switch %s: the older path goes on by itself', async (postMergeChecks, checksState, made) => {
    host.runs = [run('gate', 'failure')];
    host.duringPr = () => { core.updateWorkspace('default', { verifyMerge: false }); };
    const w = watcher({ postMergeChecks });
    await w.tick();
    expect(core.getTask(key).delivery!.checksState).toBe('unknown');
    expect(followUps(core)).toHaveLength(0);
    await w.tick();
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
    approveAt(core, key, 'd'.repeat(40));
    at(2 * MIN);
    host.pr = { ...host.pr, number: 43, html_url: URL42.replace('42', '43'), merged_at: new Date(T0 + 2 * MIN).toISOString(), head: { sha: 'd'.repeat(40) } };
    await watcher().tick();
    expect(core.beginPostMergeRead(key).attempt).toBe(1);
    expect((await via(core).recordDeliveryCheckFailure(key, { error: 'late', expected, postMergeAttempt: 1 })).recorded).toBe(false);
    expect(post(core, key).lastError).toBeNull();
  });

  it('a very long error from the host does not lose the merge', async () => {
    const fetchJson = host.fetch;
    host.fetch = async (url) => { if (url.includes('/commits/')) throw new Error('x'.repeat(5000)); return fetchJson(url); };
    const w = watcher();
    await w.tick(); await w.tick();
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

  it.each([[5 * MIN, 'watching', null], [5 * MIN + 1, 'unknown', 'read_error']] as const)('a merge time %s ms ahead of the board: %s', async (ahead, state, reason) => {
    host.pr = { ...host.pr, merged_at: new Date(T0 + ahead).toISOString() };
    await watcher().tick();
    expect(post(core, key)).toMatchObject({ state, reason, mergedAt: reason ? null : new Date(T0).toISOString() });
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

  it.each([false, true])('the read that finds the merge asks for the pull request only and proves nothing, global switch %s', async (postMergeChecks) => {
    host.runs = [run('gate', 'failure')];
    const w = watcher({ postMergeChecks });
    await w.tick();
    expect(host.checksCalls()).toEqual([]);
    expect(core.getTask(key).status).toBe('done');
    expect(post(core, key)).toMatchObject({ state: 'watching', sha: MERGE, mergedAt: new Date(T0).toISOString(), lastReadAt: null, attempt: 0 });
    expect(followUps(core)).toHaveLength(0);
    await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'red', attempt: 1 });
    expect(host.calls.some((u) => u.includes('/check-suites'))).toBe(false); // no named check is reported there
    expect(followUps(core)).toHaveLength(1);
  });

  it.each([['success', 'green'], ['skipped', 'watching']] as const)('a read begun just before one hour and answered after it is not final: %s', async (word, state) => {
    host.runs = [run('gate', word)];
    const w = watcher();
    await w.tick();
    host.during = () => { at(HOUR + 1000); };
    at(HOUR - 1000); await w.tick();
    expect(post(core, key)).toMatchObject({ state, settledAt: null });
    await w.tick();
    expect(post(core, key).settledAt).toBe(new Date(T0 + HOUR + 1000).toISOString());
  });

  /** A watcher that waits in `wait` for its credential, which comes after the listing and before the host request. */
  const waiting = (h: Host, wait: () => Promise<void> | void): Watcher => {
    const c = via(core);
    return new Watcher(makeConfig(), makeDeps({ ...c, getWorkspacePat: async (ws: string) => { await wait(); return c.getWorkspacePat(ws); } } as Core, h.fetch));
  };

  it('two watchers: the one that asks the host last wins, whichever ticked first', async () => {
    await watcher().tick();
    at(HOUR);
    const first = new Host(), second = new Host();
    first.runs = [run('gate', 'failure')]; second.runs = [run('gate', 'success')];
    let release!: () => void, pending: Promise<void> = Promise.resolve();
    const a = waiting(first, () => new Promise<void>((go) => { // B begins its read while A still waits
      second.during = () => { go(); return new Promise<void>((r) => { release = r; }); };
      pending = watcher({}, core, second).tick();
    }));
    await a.tick();
    expect(post(core, key).state).toBe('red');
    release(); await pending;
    expect(post(core, key).state).toBe('red');
    expect(followUps(core)).toHaveLength(1);
  });

  it.each([['paused', 429], ['backed off', 500]])('a %s second watcher takes no number, so the read of the first one counts', async (_how, status) => {
    await watcher().tick();
    const other = new Host();
    const stuck = watcher({}, core, other);
    other.prStatus = status;
    at(HOUR - 1000); await stuck.tick();
    const taken = post(core, key).attempt;
    host.runs = [run('gate', 'success')];
    host.during = () => stuck.tick();
    at(HOUR); await watcher().tick();
    expect(post(core, key)).toMatchObject({ state: 'green', attempt: taken + 1, settledAt: expect.any(String) });
  });

  it('no request when the six hours end while the watcher waits for its credential', async () => {
    await watcher().tick();
    const asked = host.calls.length;
    at(6 * HOUR - 1000);
    await waiting(host, () => { at(6 * HOUR); }).tick();
    expect(host.calls).toHaveLength(asked);
    expect(post(core, key)).toMatchObject({ reason: 'not_read_in_time', settledAt: expect.any(String) });
  });

  it.each([['/status', 1], ['page=2', 100]])('red seen before the %s request is refused counts', async (part, runs) => {
    host.runs = Array.from({ length: runs }, (_, i) => run(i === 0 ? 'gate' : `part-${i}`, i === 0 ? 'failure' : 'success'));
    host.refuse = (u) => u.includes(`/commits/${MERGE}/`) && (part === '/status' ? u.includes('/status') : u.includes('page=2')) ? 403 : undefined;
    const w = watcher();
    await w.tick(); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'red', checks: [{ outcome: 'red' }] });
    expect(followUps(core)).toHaveLength(1);
  });

  it('a check seen running before the status request is refused removes green so far', async () => {
    host.runs = [run('gate', 'success')];
    await watcher().tick();
    at(10 * MIN); await watcher().tick();
    expect(post(core, key).state).toBe('green');
    host.runs = [run('gate', null)];
    host.refuse = (u) => u.includes(`/commits/${MERGE}/status`) ? 403 : undefined;
    at(20 * MIN); await watcher().tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', checks: [{ outcome: 'pending' }], lastReadAt: new Date(T0 + 10 * MIN).toISOString(), lastError: expect.stringContaining('403') });
  });

  it.each(['refused', 'cut short'])('a cancelled named check in a %s answer removes green so far, a success in it proves nothing', async (how) => {
    core.updateWorkspace('default', { requiredChecks: ['gate', 'lint'] });
    host.runs = [run('gate', 'success'), run('lint', 'success')];
    await watcher().tick();
    at(10 * MIN); await watcher().tick();
    expect(post(core, key).state).toBe('green');
    host.runs = [run('gate', 'cancelled'), run('lint', 'success')];
    if (how === 'refused') host.refuse = (u) => u.includes(`/commits/${MERGE}/status`) ? 503 : undefined; else host.total = 9;
    at(20 * MIN); await watcher().tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', checks: [{ name: 'gate', outcome: 'no_verdict' }, { name: 'lint', outcome: 'success' }] });
    host.runs = [run('gate', 'success'), run('lint', 'success')];
    at(30 * MIN); await watcher().tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', checks: [{ outcome: 'no_verdict' }, { outcome: 'success' }] });
  });

  it('the same failure again refreshes an open page after ten minutes, not every time', async () => {
    host.checksStatus = 403;
    await watcher().tick();
    at(MIN); await watcher().tick();
    const first = core.getVersion();
    at(10 * MIN); await watcher().tick();
    expect(core.getVersion()).toBe(first);
    at(11 * MIN); await watcher().tick();
    expect(core.getVersion()).not.toBe(first);
  });

  it('a merge commit first named by a read whose checks fail stays fixed', async () => {
    host.pr = { ...host.pr, merge_commit_sha: null };
    await watcher().tick();
    host.pr = { ...host.pr, merge_commit_sha: MERGE }; host.checksStatus = 403;
    at(5 * MIN); await watcher().tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', sha: MERGE, lastError: expect.stringMatching(/^github auth failed \(403\)/) });
    const { attempt } = await via(core).beginPostMergeRead(key);
    await via(core).recordDeliveryCheck(key, { prUrl: URL42, prId: '#42', prState: 'merged', checksState: 'unknown', failing: [], mergeCommitSha: 'c'.repeat(40), postMerge: { attempt: attempt!, checks: [{ name: 'gate', result: 'failure', url: null }], complete: true } });
    expect(post(core, key)).toMatchObject({ state: 'watching', sha: MERGE });
  });

  it.each([[429, 'rate limited'], [403, 'set a valid credential in'], [500, 'backing off']] as const)('red is recorded and the watcher still treats the refused request as a failure: %s', async (status, words) => {
    const warn = vi.fn();
    const w = new Watcher(makeConfig(), makeDeps(via(core) as Core, host.fetch, { console: { log: () => {}, warn, error: () => {} } }));
    host.runs = [run('gate', 'failure')];
    host.refuse = (u) => u.includes(`/commits/${MERGE}/status`) ? status : undefined;
    await w.tick(); await w.tick();
    expect(post(core, key).state).toBe('red');
    expect(warn.mock.calls.flat().join()).toContain(words);
    if (status !== 429) return;
    deliverAt(core, 'Another delivery');
    const asked = host.calls.length;
    await w.tick();
    expect(host.calls).toHaveLength(asked); // paused
  });

  it('a good read refreshes an open page again after ten minutes, not every time', async () => {
    host.runs = [run('gate', null)];
    const w = watcher();
    await w.tick();
    at(MIN); await w.tick();
    const first = core.getVersion();
    at(10 * MIN); await w.tick();
    expect(core.getVersion()).toBe(first);
    at(11 * MIN); await w.tick();
    const second = core.getVersion();
    expect(second).not.toBe(first);
    at(20 * MIN); await w.tick();
    expect(core.getVersion()).toBe(second);
  });

  it.each(['status', 'run'])('the named gate itself comes without a state, as a %s', async (kind) => {
    if (kind === 'status') host.statuses = [{ context: 'gate' }]; else host.runs = [{ name: 'gate', status: 'completed' }];
    const w = watcher();
    await w.tick(); at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'not_verified', reason: 'no_verdict', checks: [{ outcome: 'no_verdict', url: null }] });
  });

  it('only an unrelated red check, or green, before a refused request is a failed attempt', async () => {
    host.runs = [run('gate', 'success'), run('deploy', 'failure')];
    host.refuse = (u) => u.includes(`/commits/${MERGE}/status`) ? 403 : undefined;
    const w = watcher();
    await w.tick(); at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', lastReadAt: null, lastError: expect.stringContaining('403') });
  });

  it('the merge commit comes from the one field of the report', async () => {
    await via(core).recordDeliveryCheck(key, { prUrl: URL42, prId: '#42', prState: 'merged', checksState: 'passing', checksTarget: 'merge_commit', failing: [], mergeCommitSha: MERGE, headSha: HEAD, mergedAt: new Date(T0).toISOString() });
    expect(post(core, key)).toMatchObject({ state: 'watching', sha: MERGE, mergedAt: new Date(T0).toISOString() });
  });

  it.each([false, true])('switched on during the read that finds an old merge: unknown, and no later read, global switch %s', async (postMergeChecks) => {
    core.updateWorkspace('default', { verifyMerge: false });
    host.runs = [run('gate', 'success')];
    host.duringPr = () => { core.updateWorkspace('default', { verifyMerge: true }); };
    const w = watcher({ postMergeChecks });
    at(7 * HOUR); await w.tick();
    const asked = host.calls.length;
    at(8 * HOUR); await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'not_read_in_time', mergedAt: new Date(T0).toISOString() });
    expect(host.calls).toHaveLength(asked);
    expect(followUps(core)).toHaveLength(0);
  });

  it.each([false, true])('the workspace points at another repository before the merge is found: unknown and no repair, global switch %s', async (postMergeChecks) => {
    core.recordDeliveryCheck(key, { prUrl: 'https://github.com/other/widgets/pull/42', prId: '#42', prState: 'open', checksState: 'pending' });
    const merged = { ...host.pr, head: { sha: 'f'.repeat(40) } };
    host.pr = ghPr({ head: { sha: 'f'.repeat(40) } });
    host.headRuns = [run('gate', null)]; host.runs = [run('gate', 'failure')];
    const w = watcher({ postMergeChecks });
    await w.tick(); await w.tick();
    expect(core.getTask(key).status).toBe('delivering');
    host.pr = merged; host.calls = [];
    await w.tick(); await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'other_commit', settledAt: expect.any(String) });
    expect(host.checksCalls()).toEqual([]);
    expect(followUps(core)).toHaveLength(0);
  });

  it.each([
    ['after a push or Update branch past the approval', HEAD, 'f'.repeat(40)],
    ['with no approved commit known', null, HEAD],
    ['with no head in the answer', HEAD, null],
  ])('merged %s: unknown, no checks request, no follow-up', async (_how, approved, head) => {
    core.updateStatus(key, 'done', 'human');
    const second = deliverAt(core, 'The one that was merged', approved);
    host.pr = { ...host.pr, head: { sha: head } }; host.runs = [run('gate', 'failure')];
    const w = watcher({ postMergeChecks: true });
    await w.tick(); at(HOUR); await w.tick();
    expect(core.getTask(second).status).toBe('done');
    expect(post(core, second)).toMatchObject({ state: 'unknown', reason: 'other_commit', mergedAt: new Date(T0).toISOString(), settledAt: new Date(T0).toISOString() });
    expect(host.checksCalls()).toEqual([]);
    expect(followUps(core)).toHaveLength(0);
  });

  it.each([['success', 'failure', 'red', 1], ['failure', 'success', 'green', 0]] as const)('reopened after Mark done: the old pull request is %s, the new one %s, and only the new one decides', async (old, own, state, made) => {
    core.updateStatus(key, 'done', 'human');
    at(10 * MIN);
    core.updateStatus(key, 'queued', 'human');
    approveAt(core, key, 'd'.repeat(40));
    host.older = { pr: { ...host.pr, merged_at: new Date(T0 + MIN).toISOString(), merge_commit_sha: 'e'.repeat(40) }, runs: [run('gate', old)] };
    host.pr = { ...host.pr, number: 43, html_url: URL42.replace('42', '43'), merged_at: new Date(T0 + 25 * MIN).toISOString(), head: { sha: 'd'.repeat(40) } };
    host.runs = [run('gate', own)];
    const w = watcher();
    at(30 * MIN); await w.tick(); await w.tick(); await w.tick();
    at(90 * MIN); await w.tick();
    expect(post(core, key)).toMatchObject({ state, prUrl: URL42.replace('42', '43'), sha: MERGE, settledAt: expect.any(String) });
    expect(host.calls.some((u) => u.includes('e'.repeat(40)))).toBe(false);
    expect(followUps(core)).toHaveLength(made);
  });

  it('red in an incomplete answer: a success in it does not replace what was shown for another check', async () => {
    core.updateWorkspace('default', { requiredChecks: ['gate', 'lint'] });
    host.runs = [run('gate', 'success'), run('lint', null)];
    const w = watcher();
    await w.tick(); await w.tick();
    host.runs = [run('gate', 'failure'), run('lint', 'success')]; host.total = 9;
    at(5 * MIN); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'red', checks: [{ name: 'gate', outcome: 'red' }, { name: 'lint', outcome: 'pending' }] });
    expect(followUps(core)).toHaveLength(1);
  });

  it('an answer for another pull request does not fix the merge commit', async () => {
    host.pr = { ...host.pr, merge_commit_sha: null };
    await watcher().tick();
    const { attempt } = await via(core).beginPostMergeRead(key);
    await via(core).recordDeliveryCheck(key, { prUrl: URL42.replace('42', '43'), prId: '#43', prState: 'merged', checksState: 'unknown', failing: [], mergeCommitSha: 'c'.repeat(40), postMerge: { attempt: attempt!, checks: [], complete: true } });
    expect(post(core, key)).toMatchObject({ sha: null, lastError: expect.stringContaining('another pull request') });
  });

  it('a number below one is never the newest', async () => {
    await watcher().tick();
    const answer = { prUrl: URL42, prState: 'merged' as const, checksState: 'unknown' as const, mergeCommitSha: MERGE, postMerge: { attempt: 0, checks: [{ name: 'gate', result: 'failure', url: null }], complete: true } };
    expect(core.recordDeliveryCheck(key, answer).accepted).toBe(false);
  });

  it.each(['x'.repeat(41), 17, 'not a time', null])('a broken merge time does not lose the merge, and the right one later is not used: %s', async (merged_at) => {
    host.pr = { ...host.pr, merged: true, merged_at }; host.runs = [run('gate', 'success')];
    await core.recordDeliveryCheck(key, { prUrl: URL42, prId: '#42', prState: 'open', checksState: 'pending' }); // asked for by its number
    const w = watcher();
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'read_error', mergedAt: null, settledAt: expect.any(String) });
    host.pr = { ...host.pr, merged_at: new Date(T0).toISOString() };
    at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'unknown', reason: 'read_error' });
    expect(host.checksCalls()).toEqual([]);
  });

  it('a merge time in an unusual but readable form counts', async () => {
    host.pr = { ...host.pr, merged_at: '2026-03-01T12:00:00.000000000000000000000000Z' };
    await watcher().tick();
    expect(post(core, key)).toMatchObject({ state: 'watching', mergedAt: new Date(T0).toISOString() });
  });

  it('checks without a state, a conclusion or a usable link prove nothing and lose nothing', async () => {
    host.runs = [run('gate', 'success', { conclusion: 7, html_url: 5 })];
    host.statuses = [{ context: 'lint' }];
    const w = watcher();
    await w.tick();
    expect(core.getTask(key).status).toBe('done');
    at(HOUR); await w.tick();
    expect(post(core, key)).toMatchObject({ state: 'not_verified', reason: 'no_verdict', checks: [{ outcome: 'no_verdict', url: null }], lastError: null });
  });

  it.each(['passing', 'pending'] as const)('a task done before the setting came on keeps its older follow-up, last seen %s', async (before) => {
    core.updateWorkspace('default', { verifyMerge: false });
    host.runs = [run('gate', before === 'passing' ? 'success' : null)];
    const w = watcher({ postMergeChecks: true });
    await w.tick();
    expect(core.getTask(key).delivery!.checksState).toBe(before);
    core.updateWorkspace('default', { verifyMerge: true });
    host.runs = [run('gate', 'failure')];
    at(5 * MIN); await w.tick();
    expect(core.getTask(key).delivery).not.toHaveProperty('postMerge');
    expect(core.getTask(key).delivery!.checksState).toBe('failing');
    expect(followUps(core)).toHaveLength(1);
  });

  it('the first read refreshes an open page, also when every named check is missing', async () => {
    const w = watcher();
    await w.tick();
    const before = core.getVersion();
    at(5 * MIN); await w.tick();
    const first = core.getVersion();
    expect(first).not.toBe(before);
    at(10 * MIN); await w.tick();
    expect(core.getVersion()).toBe(first);
  });

  it('the log line says what the record says', async () => {
    host.runs = [run('gate', 'skipped'), run('deploy', 'failure')];
    const log = vi.fn();
    const w = new Watcher(makeConfig({ postMergeChecks: true }), makeDeps(via(core) as Core, host.fetch, { console: { log, warn: () => {}, error: () => {} } }));
    await w.tick(); log.mockClear();
    at(HOUR); await w.tick();
    expect(log.mock.calls.flat().join()).toContain('merge commit not_verified');
    expect(log.mock.calls.flat().join()).not.toContain('checks');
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

  /** One whole run; `whole` holds the stored row and every answer that names the task, without the random ids. */
  const observe = async (workspace: Parameters<Core['updateWorkspace']>[1], postMergeChecks: boolean, origin: string, fetchJson: (url: string) => Promise<FetchResponse>, calls: string[]) => {
    at(0);
    const dir = mkdtempSync(join(tmpdir(), 'af-merge-'));
    const core = openCore(join(dir, 'board.db'), { resolveOrigin: () => origin });
    try {
      core.updateWorkspace('default', workspace);
      const key = deliverTask(core);
      const w = new Watcher(makeConfig({ postMergeChecks }), makeDeps(core, fetchJson, { resolveOrigin: () => origin }));
      const seen: unknown[] = [];
      for (const m of [0, 10, 90]) { at(m * MIN); await w.tick(); seen.push(core.getTask(key), core.listTasks({}), core.listTasks({ delivery: true }), core.getVersion()); }
      const db = new DatabaseSync(join(dir, 'board.db'));
      const rows = (db.prepare('SELECT * FROM task_delivery').all() as Array<Record<string, unknown>>).map(({ post_merge, ...row }) => { expect(post_merge ?? null).toBeNull(); return row; });
      db.close();
      const whole = JSON.stringify({ rows, seen }).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'id');
      const t = core.getTask(key);
      return { whole, readable: { calls, delivery: t.delivery, activity: t.activity.map((a) => a.body), follow: followUps(core).length } };
    } finally { core.close(); rmSync(dir, { recursive: true, force: true }); }
  };
  const fingerprint = (whole: string) => createHash('sha256').update(whole).digest('hex');

  it.each(cases)('case seven: the same requests, rows and answers, %j', async ({ postMergeChecks, ciMode, how }) => {
    const github = (touch: boolean) => {
      const host = new Host();
      host.runs = [run('gate', 'failure')];
      return observe({ ciMode, requiredChecks: how === 'off' ? ['gate'] : null, ...(touch ? { verifyMerge: how === 'no names' } : {}) }, postMergeChecks, GH_ORIGIN, host.fetch, host.calls);
    };
    const plain = await github(false);
    expect({ ...plain.readable, whole: fingerprint(plain.whole) }).toMatchSnapshot(); // recorded before the setting existed
    expect(await github(true)).toEqual(plain);
    // what the watcher asks and concludes today
    const sha = postMergeChecks ? MERGE : 'a'.repeat(40);
    expect(plain.readable.calls.slice(1, 3).every((u) => u.includes(`/commits/${sha}/`))).toBe(true);
    expect(plain.readable.follow).toBe(postMergeChecks && ciMode !== 'none' && !(ciMode === 'required' && how === 'no names') ? 1 : 0);
  });

  it.each(cases.filter((c) => c.how === 'off').map(({ postMergeChecks, ciMode }) => ({ postMergeChecks, ciMode })))('case seven, Azure DevOps: the setting changes nothing, %j', async ({ postMergeChecks, ciMode }) => {
    const azure = (verifyMerge: boolean) => {
      const calls: string[] = [];
      return observe({ ciMode, requiredChecks: ['gate'], ...(verifyMerge ? { verifyMerge } : {}) }, postMergeChecks, ADO_ORIGIN, async (url) => {
        calls.push(url);
        return { status: 200, headers: {}, body: url.includes('/pullrequests') || url.includes('/pullRequests')
          ? { value: [{ pullRequestId: 7, status: 'completed', lastMergeSourceCommit: { commitId: 'a'.repeat(40) }, lastMergeCommit: { commitId: MERGE }, repository: { webUrl: 'https://dev.azure.com/acme/Widgets/_git/widgets' } }] } : { value: [] } };
      }, calls);
    };
    const off = await azure(false);
    expect({ ...off.readable, whole: fingerprint(off.whole) }).toMatchSnapshot(); // recorded before the setting existed
    expect(off.readable.calls.length).toBeGreaterThan(0);
    expect(await azure(true)).toEqual(off);
  });
});
