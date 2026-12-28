import { describe, it, expect, vi, afterEach } from 'vitest';
import { openCore, POST_MERGE_CHECK_PUBLICATION_MS, type Core } from '../src/index.js';
import { makeTestDb } from './helpers.js';
import { createTask } from '../src/ops/createTask.js';
import { reviewApprove } from '../src/ops/reviewApprove.js';
import { buildFailureComment, isFailureMarker, parseFailureComment } from '../src/failure.js';
import { InvalidTransitionError, ValidationError } from '../src/errors.js';
import { expectedRevisionOf } from '../src/ops/approval.js';
import { getTask } from '../src/ops/getTask.js';

const GH = 'https://github.com/acme/widgets.git';

afterEach(() => { vi.useRealTimers(); });

function makeCore(origin: string | null = GH): Core {
  return openCore(':memory:', { resolveOrigin: () => origin });
}

/** create → queue → claim → submit → approve ⇒ delivering (GitHub origin injected). */
function deliverTask(core: Core): string {
  const t = core.createTask({ title: 'Ship it', spec: 's', acceptanceCriteria: 'a' });
  core.updateStatus(t.key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'w1' });
  core.submitResult(t.key, { summary: 'done' });
  expect(core.reviewApprove(t.key, undefined, undefined, expectedRevisionOf(core.getTask(t.key))).status).toBe('delivering');
  return t.key;
}

describe('approve → delivering routing', () => {
  it('implementation + branch + recognizable origin routes to delivering and seeds the row', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const t = core.getTask(key);
    expect(t.status).toBe('delivering');
    expect(t.delivery).toMatchObject({ provider: 'github', prState: 'unknown', checksState: 'unknown' });
    expect(t.delivery!.branch).toBe(t.branch);
    const act = t.activity.filter((a) => a.type === 'status_change').at(-1)!;
    expect(act).toMatchObject({ actor: 'human', fromStatus: 'in_review', toStatus: 'delivering' });
    expect(act.body).toContain('awaiting PR merge');
  });

  it('the seed picks up the newest pr link from submit_result', () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Ship it', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w1' });
    core.submitResult(t.key, { summary: 'done', links: [{ kind: 'pr', label: '#7', url: 'https://github.com/acme/widgets/pull/7' }] });
    core.reviewApprove(t.key, undefined, undefined, expectedRevisionOf(core.getTask(t.key)));
    expect(core.getDelivery(t.key)!.prUrl).toBe('https://github.com/acme/widgets/pull/7');
  });

  it('an unrecognizable origin approves straight to done (pre-#18 behavior)', () => {
    const core = makeCore('https://gitlab.com/acme/widgets.git');
    const t = core.createTask({ title: 'T', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w1' });
    core.submitResult(t.key, { summary: 'done' });
    expect(core.reviewApprove(t.key, undefined, undefined, expectedRevisionOf(core.getTask(t.key))).status).toBe('done');
    expect(core.getDelivery(t.key)).toBeNull();
  });

  it('no origin at all approves straight to done', () => {
    const core = makeCore(null);
    const t = core.createTask({ title: 'T', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w1' });
    core.submitResult(t.key, { summary: 'done' });
    expect(core.reviewApprove(t.key, undefined, undefined, expectedRevisionOf(core.getTask(t.key))).status).toBe('done');
  });

  it('a legacy no-branch task (pre-#6 claim) approves straight to done', () => {
    const db = makeTestDb();
    const t = createTask(db, { title: 'L', spec: 's', acceptanceCriteria: 'a' });
    db.prepare("UPDATE task SET status='in_review', branch=NULL WHERE key=?").run(t.key);
    const detail = reviewApprove(db, t.key, undefined, null, () => GH, undefined, expectedRevisionOf(getTask(db, t.key)));
    expect(detail.status).toBe('done');
    expect(detail.delivery).toBeNull();
  });

  it('doc stages still advance the stage and re-queue (never delivering)', () => {
    const core = makeCore();
    const t = core.createTask({ title: 'T', spec: 's', stage: 'description' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w1' });
    core.submitResult(t.key, { summary: 'wrote it', spec: 'new spec', acceptanceCriteria: 'new ac' });
    const after = core.reviewApprove(t.key, undefined, undefined, expectedRevisionOf(core.getTask(t.key)));
    expect(after.status).toBe('queued');
    expect(after.stage).toBe('implementation');
    expect(core.getDelivery(t.key)).toBeNull();
  });

  it('re-approval after a bounce resets the delivery row', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.recordDeliveryCheck(key, { prState: 'open', checksState: 'failing', failing: [{ name: 'build', url: null }] });
    core.failDelivery(key, { reason: 'ci_failed', detail: 'build failed' });
    // fix round: reclaim, resubmit, re-approve
    core.claimNextTask({ claimedBy: 'w2' });
    core.submitResult(key, { summary: 'fixed' });
    expect(core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key))).status).toBe('delivering');
    expect(core.getDelivery(key)).toMatchObject({ prState: 'unknown', checksState: 'unknown', failing: [] });
  });
});

describe('delivery ops', () => {
  it('refreshes an open PR during rework without changing the task status or activity', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    core.claimNextTask({ claimedBy: 'repair-worker' });
    core.updateStatus(key, 'blocked', 'agent', 'setup failed');
    const before = core.getTask(key);
    expect(core.recordDeliveryCheck(key, { prState: 'open', checksState: 'failing' }).changed).toBe(true);
    const after = core.getTask(key);
    expect(after.status).toBe('blocked');
    expect(after.claimedBy).toBe('repair-worker');
    expect(after.activity).toEqual(before.activity);
    expect(after.delivery?.prState).toBe('open');
  });

  it('rejects an observation from a previous delivery or task status', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const before = core.getTask(key);
    const expected = { status: before.status, branch: before.delivery!.branch,
      prUrl: before.delivery!.prUrl, stateChangedAt: before.delivery!.stateChangedAt };
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    expect(core.recordDeliveryCheck(key, { expected, prState: 'merged', checksState: 'passing' })).toMatchObject({ skipped: true });
    core.claimNextTask({ claimedBy: 'repair-worker' });
    core.submitResult(key, { summary: 'fix', links: [{ kind: 'pr', label: '#43', url: 'https://github.com/acme/widgets/pull/43' }] });
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    expect(core.recordDeliveryCheck(key, { expected, prState: 'merged', checksState: 'passing' })).toMatchObject({ skipped: true });
    expect(core.getTask(key).delivery).toMatchObject({ prState: 'unknown', prUrl: 'https://github.com/acme/widgets/pull/43' });
  });

  it('recordDeliveryCheck bumps the version only when the observed state changes', () => {
    // The version is a time stamp in milliseconds, so every step gets a millisecond of its own.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00.000Z') });
    const nextMs = () => vi.setSystemTime(Date.now() + 1);
    const core = makeCore();
    const key = deliverTask(core);
    const v0 = core.getVersion();
    nextMs();
    const first = core.recordDeliveryCheck(key, { prUrl: 'https://x/pull/1', prId: '#1', prState: 'open', checksState: 'pending' });
    expect(first.changed).toBe(true);
    const v1 = core.getVersion();
    expect(v1).not.toBe(v0);
    nextMs();
    const second = core.recordDeliveryCheck(key, { prUrl: 'https://x/pull/1', prId: '#1', prState: 'open', checksState: 'pending' });
    expect(second.changed).toBe(false);
    expect(core.getVersion()).toBe(v1);
    expect(core.getDelivery(key)!.checkedAt).not.toBeNull();
  });

  it('recordDeliveryCheck is a no-op once the task left delivering (human wins the race)', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.updateStatus(key, 'done', 'human'); // force-complete
    const r = core.recordDeliveryCheck(key, { prState: 'merged', checksState: 'passing' });
    expect(r.changed).toBe(false);
    expect(core.getDelivery(key)!.prState).toBe('unknown');
  });

  it('records delivery facts while a queued repair is waiting for reconciliation', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    const result = core.recordDeliveryCheck(key, { prState: 'merged', checksState: 'pending' });
    expect(result.changed).toBe(true);
    expect(core.getDelivery(key)).toMatchObject({ prState: 'merged', checksState: 'pending' });
  });

  it('does not claim a queued task whose current delivery is already merged', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    core.recordDeliveryCheck(key, { prUrl: 'https://github.com/acme/widgets/pull/42', prState: 'merged', checksState: 'failing', failing: [{ name: 'build', url: null }] });
    expect(core.getTask(key).status).toBe('done');
    expect(core.claimNextTask({ claimedBy: 'retry-worker' })).toBeNull();
    expect(core.reserveRetry(key, { operation: 'dispatcher:implementation', maxAttempts: 2 })).toBeNull();
  });

  it('rejects an observation fenced to an older approval episode', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const oldEpisode = core.getDelivery(key)!.stateChangedAt;
    core.updateStatus(key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'new-worker' });
    core.submitResult(key, { summary: 'replacement' });
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    expect(core.getDelivery(key)!.stateChangedAt).not.toBe(oldEpisode);
    const recorded = core.recordDeliveryCheck(key, {
      expectedStateChangedAt: oldEpisode,
      prState: 'merged',
      checksState: 'passing',
    });
    expect(recorded).toMatchObject({ changed: false, accepted: false, stateChangedAt: null });
    expect(core.getTask(key).status).toBe('delivering');
    expect(core.getDelivery(key)).toMatchObject({ prState: 'unknown', checksState: 'unknown' });
  });

  it('rejects a late submission from an old claim after completion and re-claim', () => {
    const core = makeCore();
    const t = core.createTask({ title: 'T', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    const oldClaim = core.claimNextTask({ claimedBy: 'old-worker' }, () => '2030-08-01T10:00:00.000Z')!;
    core.submitResult(t.key, { summary: 'original', claimAt: oldClaim.claimedAt! });
    core.reviewApprove(t.key, undefined, undefined, expectedRevisionOf(core.getTask(t.key)));
    core.recordDeliveryCheck(t.key, { prUrl: 'https://github.com/acme/widgets/pull/42', prState: 'merged', checksState: 'passing' });
    expect(core.getTask(t.key).status).toBe('done');

    core.updateStatus(t.key, 'queued', 'human');
    const newClaim = core.claimNextTask({ claimedBy: 'new-worker' }, () => '2030-08-01T11:00:00.000Z')!;

    expect(() => core.submitResult(t.key, { summary: 'stale repair', claimAt: oldClaim.claimedAt! })).toThrow(/stale claim/);
    expect(core.getTask(t.key)).toMatchObject({ status: 'in_progress', claimedBy: 'new-worker', claimedAt: newClaim.claimedAt, resultSummary: 'original' });
  });

  it('allows merged delivery completion from a queued repair', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    core.recordDeliveryCheck(key, { prUrl: 'https://github.com/acme/widgets/pull/42', prState: 'merged', checksState: 'pending' });
    const done = core.getTask(key);
    expect(done.status).toBe('done');
  });

  it('a late repair submission cannot overwrite the completed merged result', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    core.claimNextTask({ claimedBy: 'repair-worker' });
    core.recordDeliveryCheck(key, {
      prState: 'merged', checksState: 'failing', prId: '#42',
      prUrl: 'https://github.com/acme/widgets/pull/42',
      failing: [{ name: 'post-merge build', url: null }],
    });

    expect(() => core.submitResult(key, { summary: 'late repair result' })).toThrow(InvalidTransitionError);
    const submitted = core.getTask(key);

    expect(submitted.status).toBe('done');
    expect(submitted.resultSummary).toBe('done');
    expect(submitted.delivery).toMatchObject({ prState: 'merged', checksState: 'failing', prId: '#42' });
    expect(submitted.failure).toMatchObject({ source: 'watcher', reason: 'ci_failed' });
    expect(submitted.activity.some((a) => a.type === 'comment' && a.body.includes('late repair result'))).toBe(false);
  });

  it('completeDelivery closes with an agent status_change carrying the note; a second call throws', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.recordDeliveryCheck(key, { prUrl: 'https://github.com/acme/widgets/pull/1', prId: '#1', prState: 'merged', checksState: 'passing' });
    const done = core.getTask(key);
    expect(done.status).toBe('done');
    const act = done.activity.filter((a) => a.type === 'status_change').at(-1)!;
    expect(act).toMatchObject({ actor: 'agent', toStatus: 'done' });
    expect(act.body).toContain('PR #1 merged; checks passing');
    expect(() => core.completeDelivery(key, 'again')).toThrow(InvalidTransitionError);
  });

  it('failing post-merge checks create exactly one linked backlog follow-up task', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const prUrl = 'https://github.com/acme/widgets/pull/1';
    const merged = { prUrl, prId: '#1', prState: 'merged' as const, checksState: 'failing' as const, checksTarget: 'merge_commit' as const, failing: [{ name: 'deploy', url: 'https://ci/1' }] };
    core.recordDeliveryCheck(key, merged);
    core.recordDeliveryCheck(key, merged);
    core.recordDeliveryCheck(key, { ...merged, failing: [{ name: 'deploy', url: 'https://ci/2' }] });

    const done = core.getTask(key);
    expect(done.status).toBe('done');
    expect(done.dependents).toHaveLength(1);
    const follow = core.getTask(done.dependents[0]!.key);
    expect(follow).toMatchObject({ status: 'backlog', workspace: done.workspace });
    expect(follow.title).toContain(key);
    expect(follow.spec).toContain('deploy');
    // A reference, not a delivery: a 'pr' link would seed the follow-up's own delivery with the
    // original (already merged) PR when its implementation is approved.
    expect(follow.links).toEqual([expect.objectContaining({ kind: 'url', url: prUrl })]);
    expect(follow.dependencies.map((d) => d.key)).toEqual([key]);
    expect(done.activity.at(-1)!.body).toContain(follow.key);
  });

  it('post-merge checks that turn red after completion still create one follow-up', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const prUrl = 'https://github.com/acme/widgets/pull/1';
    const pending = { prUrl, prId: '#1', prState: 'merged' as const, checksState: 'pending' as const, checksTarget: 'merge_commit' as const, failing: [] };
    core.recordDeliveryCheck(key, pending);
    expect(core.getTask(key)).toMatchObject({ status: 'done', dependents: [] });

    const failing = { ...pending, checksState: 'failing' as const, failing: [{ name: 'deploy', url: null }] };
    core.recordDeliveryCheck(key, failing);
    core.recordDeliveryCheck(key, failing);
    const done = core.getTask(key);
    expect(done.delivery).toMatchObject({ checksState: 'failing' });
    expect(done.dependents).toHaveLength(1);
  });

  it("approving the follow-up's implementation delivers its own branch, not the original PR", () => {
    const core = makeCore();
    const key = deliverTask(core);
    const prUrl = 'https://github.com/acme/widgets/pull/1';
    core.recordDeliveryCheck(key, { prUrl, prId: '#1', prState: 'merged', checksState: 'failing', checksTarget: 'merge_commit', failing: [{ name: 'deploy', url: null }] });
    const followKey = core.getTask(key).dependents[0]!.key;

    core.updateStatus(followKey, 'queued', 'human');
    expect(core.claimNextTask({ claimedBy: 'w2' })?.key).toBe(followKey);
    core.submitResult(followKey, { summary: 'spec', spec: 'repair the deploy check', acceptanceCriteria: '1. deploy is green' });
    core.reviewApprove(followKey, undefined, undefined, expectedRevisionOf(core.getTask(followKey)));
    expect(core.getTask(followKey).stage).toBe('implementation');
    if (core.getTask(followKey).status !== 'queued') core.updateStatus(followKey, 'queued', 'human');
    expect(core.claimNextTask({ claimedBy: 'w3' })?.key).toBe(followKey);
    core.submitResult(followKey, { summary: 'fixed' });
    expect(core.reviewApprove(followKey, undefined, undefined, expectedRevisionOf(core.getTask(followKey))).status).toBe('delivering');
    expect(core.getDelivery(followKey)).toMatchObject({ prUrl: null, prState: 'unknown' });
  });

  describe('post-merge checks not yet published', () => {
    const prUrl = 'https://github.com/acme/widgets/pull/1';
    const obs = (checksState: 'none' | 'unknown' | 'pending' | 'passing' | 'failing') =>
      ({ prUrl, prId: '#1', prState: 'merged' as const, checksState, checksTarget: 'merge_commit' as const,
        failing: checksState === 'failing' ? [{ name: 'deploy', url: null }] : [] });

    it('none → pending → failing on a done task still creates exactly one follow-up', () => {
      const core = makeCore();
      const key = deliverTask(core);
      core.recordDeliveryCheck(key, obs('none'));
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { checksState: 'none' }, dependents: [] });
      expect(core.recordDeliveryCheck(key, obs('pending')).accepted).toBe(true);
      expect(core.getTask(key).delivery).toMatchObject({ checksState: 'pending' });
      core.recordDeliveryCheck(key, obs('failing'));
      core.recordDeliveryCheck(key, obs('failing'));
      expect(core.getTask(key).dependents).toHaveLength(1);
    });

    it('unknown checks after the merge are also still observed', () => {
      const core = makeCore();
      const key = deliverTask(core);
      core.recordDeliveryCheck(key, obs('unknown'));
      expect(core.getTask(key).status).toBe('done');
      core.recordDeliveryCheck(key, obs('failing'));
      expect(core.getTask(key).dependents).toHaveLength(1);
    });

    it('passing → pending → failing (a check published after a fast one passed) still creates exactly one follow-up', () => {
      const core = makeCore();
      const key = deliverTask(core);
      core.recordDeliveryCheck(key, obs('passing'));
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { checksState: 'passing' }, dependents: [] });
      expect(core.recordDeliveryCheck(key, obs('pending')).accepted).toBe(true);
      core.recordDeliveryCheck(key, obs('failing'));
      core.recordDeliveryCheck(key, obs('failing'));
      expect(core.getTask(key)).toMatchObject({ delivery: { checksState: 'failing' } });
      expect(core.getTask(key).dependents).toHaveLength(1);
    });

    it('passing checks stop being observed after the publication window', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const t0 = Date.parse('2026-10-26T12:00:00Z');
      vi.setSystemTime(t0);
      const core = makeCore();
      const key = deliverTask(core);
      core.recordDeliveryCheck(key, obs('passing'));
      vi.setSystemTime(t0 + POST_MERGE_CHECK_PUBLICATION_MS + 1000);
      expect(core.recordDeliveryCheck(key, obs('failing'))).toMatchObject({ skipped: true, accepted: false });
      expect(core.getTask(key).dependents).toEqual([]);
    });

    it('a done task accepts no observation without post-merge (merge-commit) check evidence', () => {
      const core = makeCore();
      const key = deliverTask(core);
      core.recordDeliveryCheck(key, obs('pending'));
      const { checksTarget: _t, ...headOnly } = obs('failing');
      expect(core.recordDeliveryCheck(key, headOnly)).toMatchObject({ skipped: true, accepted: false });
      expect(core.recordDeliveryCheck(key, { ...obs('failing'), checksTarget: 'head' })).toMatchObject({ skipped: true, accepted: false });
      expect(core.getTask(key)).toMatchObject({ delivery: { checksState: 'pending' }, dependents: [] });
    });

    it('checks that never appear stop being observed after the publication window', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const t0 = Date.parse('2026-10-26T12:00:00Z');
      vi.setSystemTime(t0);
      const core = makeCore();
      const key = deliverTask(core);
      core.recordDeliveryCheck(key, obs('none'));
      vi.setSystemTime(t0 + POST_MERGE_CHECK_PUBLICATION_MS - 1000);
      expect(core.recordDeliveryCheck(key, obs('none')).accepted).toBe(true); // still within the window
      vi.setSystemTime(t0 + POST_MERGE_CHECK_PUBLICATION_MS + 1000);
      expect(core.recordDeliveryCheck(key, obs('failing'))).toMatchObject({ skipped: true, accepted: false });
      expect(core.getTask(key)).toMatchObject({ delivery: { checksState: 'none' }, dependents: [] });
    });
  });

  it('failing PR-head checks on a merged PR create no follow-up (no post-merge evidence)', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const head = { prUrl: 'https://github.com/acme/widgets/pull/1', prId: '#1', prState: 'merged' as const, checksState: 'failing' as const, failing: [{ name: 'build', url: null }] };
    core.recordDeliveryCheck(key, head);
    core.recordDeliveryCheck(key, { ...head, checksTarget: 'head' });
    const done = core.getTask(key);
    expect(done.status).toBe('done');
    expect(done.dependents).toEqual([]);
    expect(done.activity.filter((a) => a.type === 'status_change').at(-1)!.body).toContain('further CI repair is separate work');
  });

  it('passing post-merge checks create no follow-up', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.recordDeliveryCheck(key, { prUrl: 'https://github.com/acme/widgets/pull/1', prId: '#1', prState: 'merged', checksState: 'passing' });
    expect(core.getTask(key).dependents).toEqual([]);
  });

  it('failDelivery re-queues, clears the claimant, and posts exactly one parseable failure/v1', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const t = core.failDelivery(key, { reason: 'ci_failed', detail: 'PR #1 checks failed: build', body: 'Failing checks:\n- build' });
    expect(t.status).toBe('queued');
    expect(t.claimedBy).toBeNull();
    const failures = t.activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body));
    expect(failures).toHaveLength(1);
    expect(parseFailureComment(failures[0]!.body)).toMatchObject({
      reason: 'ci_failed', source: 'watcher', attempt: 1, maxAttempts: 2,
    });
    expect(t.failure).toMatchObject({ reason: 'ci_failed', skipListed: false });
    expect(() => core.failDelivery(key, { reason: 'pr_closed', detail: 'x' })).toThrow(InvalidTransitionError);
  });

  it('a delivery bounce gives the repair a fresh dispatcher budget (merge conflicts get a worker)', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const op = { operation: 'dispatcher:implementation', maxAttempts: 2 } as const;
    core.reserveRetry(key, op);
    core.reserveRetry(key, op);
    expect(core.reserveRetry(key, op)).toBeNull(); // earlier implementation rounds burned the budget

    core.failDelivery(key, { reason: 'merge_conflict', detail: 'PR #1 has merge conflicts' });

    expect(core.reserveRetry(key, op)).toMatchObject({ generation: 2, attempt: 1 });
  });

  it('a successful re-submission supersedes the delivery failure chip', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    core.claimNextTask({ claimedBy: 'w2' });
    core.submitResult(key, { summary: 'fixed' });
    expect(core.getTask(key).failure).toBeNull();
  });

  it('stops repeated CI repair bounces after two delivery repairs, including after re-approval', () => {
    const core = makeCore();
    const key = deliverTask(core);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red 1' });
    core.claimNextTask({ claimedBy: 'w2' });
    core.submitResult(key, { summary: 'fixed 1' });
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red 2' });

    const blocked = core.getTask(key);
    expect(blocked.status).toBe('queued');
    expect(blocked.failure).toMatchObject({ source: 'watcher', attempt: 2, maxAttempts: 2, skipListed: true });
    expect(core.claimNextTask({ claimedBy: 'interactive-worker' })).toBeNull();

    core.restartTask(key);
    expect(core.claimNextTask({ claimedBy: 'interactive-worker' })?.key).toBe(key);
  });

  it('an exhausted repair budget posts exactly one repair_exhausted note and keeps the task delivering', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const op = { operation: 'delivery', maxAttempts: 2 } as const;
    core.reserveRetry(key, op);
    core.reserveRetry(key, op); // 2 of 2 repairs already spent

    const first = core.failDelivery(key, { reason: 'ci_failed', detail: 'PR #1 checks failed: build' });
    const again = core.failDelivery(key, { reason: 'ci_failed', detail: 'PR #1 checks failed: build' });

    expect(first.status).toBe('delivering');
    expect(again.status).toBe('delivering');
    const notes = again.activity.filter((a) => a.type === 'comment' && isFailureMarker(a.body));
    expect(notes).toHaveLength(1);
    expect(parseFailureComment(notes[0]!.body)).toMatchObject({ reason: 'repair_exhausted', source: 'watcher', attempt: 2, maxAttempts: 2 });
    expect(notes[0]!.body).toMatch(/restart/i);
    expect(again.failure).toMatchObject({ reason: 'repair_exhausted', skipListed: true });
    expect(again.activity.filter((a) => a.type === 'status_change').at(-1)).toMatchObject({ toStatus: 'delivering' });
  });

  it('a later supervisor failure note does not reopen the exhausted episode: one note until Restart task', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const op = { operation: 'delivery', maxAttempts: 2 } as const;
    core.reserveRetry(key, op);
    core.reserveRetry(key, op);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    expect(core.getTask(key).delivery?.repairExhausted).toBe(true);
    // a feedback evaluation already in flight posts its own failure after the exhaustion note
    core.addComment(key, { actor: 'human', body: buildFailureComment({ reason: 'review_failed', source: 'reviewer', detail: 'feedback eval crashed', attempt: 1, maxAttempts: 2 }) });
    expect(core.getTask(key).failure).toMatchObject({ reason: 'review_failed', source: 'reviewer' });

    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    const after = core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
    expect(after.status).toBe('delivering');
    expect(after.delivery?.repairExhausted).toBe(true);
    const exhausted = after.activity.filter((a) => a.type === 'comment' && parseFailureComment(a.body)?.reason === 'repair_exhausted');
    expect(exhausted).toHaveLength(1);

    // Restart task still finds the exhausted delivery behind the newer reviewer note
    const restarted = core.restartTask(key);
    expect(restarted.delivery?.repairExhausted).toBe(false);
    expect(core.failDelivery(key, { reason: 'ci_failed', detail: 'red again' }).status).toBe('queued');
  });

  it('Restart task on an exhausted delivery restores the allowance; the next failure bounces normally', () => {
    const core = makeCore();
    const key = deliverTask(core);
    const op = { operation: 'delivery', maxAttempts: 2 } as const;
    core.reserveRetry(key, op);
    core.reserveRetry(key, op);
    core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });

    const restarted = core.restartTask(key);
    expect(restarted.status).toBe('delivering');
    expect(restarted.failure).toBeNull();

    const bounced = core.failDelivery(key, { reason: 'ci_failed', detail: 'red again' });
    expect(bounced.status).toBe('queued');
    expect(bounced.failure).toMatchObject({ reason: 'ci_failed', attempt: 1, maxAttempts: 2, skipListed: false });
  });

  it('beginDelivery requires delivering status', () => {
    const core = makeCore();
    const t = core.createTask({ title: 'T', spec: 's', acceptanceCriteria: 'a' });
    expect(() => core.beginDelivery(t.key, { provider: 'github', branch: 'feature/x' })).toThrow(ValidationError);
  });
});
