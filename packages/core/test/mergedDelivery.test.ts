import { describe, it, expect } from 'vitest';
import { createCore, InvalidTransitionError, reviewApprove, type Status } from '../src/index.js';
import { makeTestDb } from './helpers.js';
import { expectedRevisionOf } from '../src/ops/approval.js';
import { getTask } from '../src/ops/getTask.js';

const prUrl = 'https://github.com/acme/widgets/pull/42';
const merged = { prUrl, prId: '#42', prState: 'merged' as const, checksState: 'failing' as const,
  failing: [{ name: 'verify', url: 'https://ci/42' }] };

function fixture(status: Status = 'blocked') {
  const db = makeTestDb();
  const core = createCore(db, { resolveOrigin: () => 'https://github.com/acme/widgets.git' });
  const key = core.createTask({ title: 'Merge recovery', spec: 's', acceptanceCriteria: 'a' }).key;
  core.updateStatus(key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'worker' });
  core.submitResult(key, { summary: 'original fix', links: [{ kind: 'pr', label: '#42', url: prUrl }] });
  core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
  if (status !== 'delivering') {
    core.failDelivery(key, { reason: 'ci_failed', detail: 'verify failed' });
    if (status !== 'queued') core.claimNextTask({ claimedBy: 'repair' });
    if (status === 'blocked') core.updateStatus(key, 'blocked', 'agent', 'Docker denied');
    if (status === 'in_review') core.submitResult(key, { summary: 'repair' });
  }
  // Model an old server which stored the observation without reconciling status.
  const legacyMerge = () => db.prepare("UPDATE task_delivery SET pr_state='merged', checks_state='failing', pr_id='#42', checked_at='2026-09-14T12:00:00Z' WHERE task_id=(SELECT id FROM task WHERE key=?)").run(key);
  return { core, db, key, legacyMerge };
}

describe('merged delivery recovery', () => {
  it('reconciles a legacy merge before reserving another dispatcher attempt', () => {
    const { core, key, legacyMerge } = fixture('queued');
    legacyMerge();
    expect(core.reserveRetry(key, { operation: 'dispatcher:implementation', maxAttempts: 2 })).toBeNull();
    expect(core.getTask(key).status).toBe('done');
  });

  it('retains a late repair summary when submission discovers a legacy merge', () => {
    const { core, key, legacyMerge } = fixture('in_progress');
    legacyMerge();
    const task = core.submitResult(key, { summary: 'late repair result', claimAt: core.getTask(key).claimedAt! });
    expect(task).toMatchObject({ status: 'done', resultSummary: 'original fix' });
    expect(task.activity.at(-1)?.body).toContain('late repair result');
  });

  it.each(['delivering', 'queued', 'in_progress', 'blocked', 'in_review'] as const)(
    'finishes %s atomically, retaining checks and ending its session once', (status) => {
      const { core, key } = fixture(status);
      const before = core.getTask(key);
      expect(core.recordDeliveryCheck(key, merged).changed).toBe(true);
      const done = core.getTask(key);
      expect(done.status).toBe('done');
      expect(done.delivery).toMatchObject(merged);
      expect(done.resultSummary).toBe(before.resultSummary);
      expect(done.activity.slice(0, before.activity.length)).toEqual(before.activity);
      expect(done.activity.at(-1)).toMatchObject({ fromStatus: status, toStatus: 'done' });
      expect(done.activity.at(-1)!.body).toContain('checks failing');
      expect(core.listLiveAgents()).toEqual([]);
      expect(core.recordDeliveryCheck(key, merged)).toMatchObject({ skipped: true });
      expect(core.getTask(key).activity).toEqual(done.activity);
      expect(() => core.submitResult(key, { summary: 'late repair' })).toThrow(InvalidTransitionError);
      expect(() => core.updateStatus(key, 'blocked', 'agent')).toThrow(InvalidTransitionError);
      expect(() => core.releaseClaim(key)).toThrow(InvalidTransitionError);
    },
  );

  it.each(['passing', 'none', 'pending', 'unknown'] as const)('merge completes with checks %s', (checksState) => {
    const { core, key } = fixture();
    core.recordDeliveryCheck(key, { ...merged, checksState, failing: [] });
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { checksState } });
  });

  it.each(['queued', 'in_progress'] as const)('retry toward %s reconciles a previously recorded merge', (target) => {
    const { core, key, legacyMerge } = fixture();
    legacyMerge();
    expect(core.updateStatus(key, target, target === 'queued' ? 'human' : 'agent').status).toBe('done');
    expect(core.claimNextTask({ taskKey: key, claimedBy: 'unneeded' })).toBeNull();
  });

  it('a queued legacy merged delivery is completed without claiming it or blocking the next task', () => {
    const { core, key, legacyMerge } = fixture('queued');
    legacyMerge();
    const next = core.createTask({ title: 'Next', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(next.key, 'queued', 'human');
    expect(core.claimNextTask({ claimedBy: 'next-worker' })?.key).toBe(next.key);
    expect(core.getTask(key).status).toBe('done');
    expect(core.getTask(key).activity.filter(a => a.toStatus === 'in_progress')).toHaveLength(1);
  });

  it('a resumed legacy repair claim reconciles instead of returning more work', () => {
    const { core, key, legacyMerge } = fixture('in_progress');
    legacyMerge();
    expect(core.claimNextTask({ claimedBy: 'repair', taskKey: key })).toBeNull();
    expect(core.getTask(key).status).toBe('done');
  });

  it('a human can explicitly reopen completed work without an old observation completing it again', () => {
    const { core, key } = fixture();
    const before = core.getTask(key);
    const expected = { status: before.status, branch: before.delivery!.branch,
      prUrl, stateChangedAt: before.delivery!.stateChangedAt };
    core.recordDeliveryCheck(key, merged);
    core.updateStatus(key, 'queued', 'human');
    expect(core.getTask(key).delivery).toBeNull();
    expect(core.recordDeliveryCheck(key, { ...merged, expected })).toMatchObject({ skipped: true });
    expect(core.claimNextTask({ taskKey: key })?.key).toBe(key);
    expect(core.getTask(key).links.some(l => l.url === prUrl)).toBe(true);
  });

  it('an old merged PR cannot complete a newly submitted replacement PR', () => {
    const { core, key } = fixture('in_progress');
    core.submitResult(key, { summary: 'new work', links: [{ kind: 'pr', label: '#43', url: prUrl.replace('42', '43') }] });
    core.recordDeliveryCheck(key, merged);
    expect(core.getTask(key).status).toBe('in_review');
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    expect(core.getTask(key).delivery?.prUrl).toContain('/43');
  });

  it('raw status and completion calls cannot bypass approval or merge evidence', () => {
    const { core, key } = fixture('in_progress');
    expect(() => core.updateStatus(key, 'done', 'agent')).toThrow(InvalidTransitionError);
    expect(() => core.completeDelivery(key, 'pretend it merged')).toThrow(InvalidTransitionError);
    expect(core.getTask(key).status).toBe('in_progress');
  });

  it('a slow approval cannot restore Delivering after the watcher completed its repair', () => {
    const { core, db, key } = fixture('in_review');
    expect(() => reviewApprove(db, key, undefined, null, () => {
      core.recordDeliveryCheck(key, merged);
      return 'https://github.com/acme/widgets.git';
    }, undefined, expectedRevisionOf(getTask(db, key)))).toThrow(InvalidTransitionError);
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prState: 'merged' } });
  });

  it('archived work cannot be changed by a late merge observation', () => {
    const { core, key } = fixture('delivering');
    core.updateStatus(key, 'done', 'human');
    core.archiveTask(key);
    expect(core.recordDeliveryCheck(key, merged)).toMatchObject({ skipped: true });
    expect(() => core.completeDelivery(key, 'late merge')).toThrow(InvalidTransitionError);
    expect(core.getTask(key).delivery?.prState).toBe('unknown');
  });

  it('refuses a spent PR after reopen across recordDeliveryCheck and reconcileMergedDelivery, while letting the new PR complete even with the old link', () => {
    const { core, key } = fixture('delivering');
    core.recordDeliveryCheck(key, merged);
    expect(core.getTask(key).status).toBe('done');
    // While done, spentPrs is empty so post-merge checks on the completing PR stay observed.
    expect(core.getTask(key).delivery?.spentPrs).toBeUndefined();

    // Reopen, resubmit without a new PR link (the historical #42 link remains), and approve again.
    core.updateStatus(key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'worker-2' });
    core.submitResult(key, { summary: 'second round' });
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    expect(core.getTask(key).delivery).toMatchObject({ prUrl: null, spentPrs: ['#42'] });

    // An observation of spent #42 (by id, or by url alone) is skipped and cannot complete.
    expect(core.recordDeliveryCheck(key, merged)).toMatchObject({ skipped: true, accepted: false });
    expect(core.recordDeliveryCheck(key, { prUrl, prId: null, prState: 'merged', checksState: 'passing' })).toMatchObject({ skipped: true, accepted: false });
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prUrl: null, prState: 'unknown' } });

    // A fresh PR #43 completes the task even though the historical #42 link is still on the task.
    const pr43 = prUrl.replace('42', '43');
    expect(core.recordDeliveryCheck(key, { prUrl: pr43, prId: '#43', prState: 'merged', checksState: 'passing' })).toMatchObject({ changed: true, accepted: true });
    expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: '#43', prUrl: pr43, prState: 'merged' } });
  });

  it('beginDelivery on a raw drag of a reopened task drops a spent prUrl and exposes spentPrs', () => {
    const { core, key } = fixture('delivering');
    core.recordDeliveryCheck(key, merged);
    core.updateStatus(key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'worker-2' });
    core.submitResult(key, { summary: 'drag round' });
    core.updateStatus(key, 'delivering', 'human', undefined, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    const seeded = core.beginDelivery(key, { provider: 'github', branch: core.getTask(key).branch!, prUrl });
    expect(seeded).toMatchObject({ prUrl: null, spentPrs: ['#42'] });
  });

  it('recognizes exact historical completion note formats (GitHub, Azure DevOps, URLs) and ignores unrelated text', () => {
    const { core, db, key } = fixture('delivering');
    const taskId = (db.prepare('SELECT id FROM task WHERE key = ?').get(key) as { id: number }).id;
    const adoPr9Url = 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/9';
    const notes = [
      'PR #42 merged; checks green',
      'PR !7 merged; checks not configured',
      'PR #43 merged; checks failing; merge resolved the original task (CI status retained)',
      `PR ${adoPr9Url} merged; checks pending; merge resolved the original task (CI status retained)`,
      'PR current merged; checks green',
      'PR #99 merged; checks custom text that never existed',
    ];
    const ins = db.prepare("INSERT INTO activity (task_id, type, actor, from_status, to_status, body, created_at) VALUES (?, 'status_change', 'agent', 'delivering', 'done', ?, '2026-09-14T12:00:00Z')");
    for (const body of notes) ins.run(taskId, body);

    expect(core.getTask(key).delivery?.spentPrs).toEqual(['#42', '!7', '#43', adoPr9Url]);
    expect(core.recordDeliveryCheck(key, { prUrl, prId: '#42', prState: 'merged', checksState: 'passing' })).toMatchObject({ skipped: true });
    expect(core.recordDeliveryCheck(key, { prUrl: 'https://dev.azure.com/acme/Widgets/_git/widgets/pullrequest/7', prId: '!7', prState: 'merged', checksState: 'passing' })).toMatchObject({ skipped: true });
    expect(core.recordDeliveryCheck(key, { prUrl: prUrl.replace('42', '43'), prId: '#43', prState: 'merged', checksState: 'passing' })).toMatchObject({ skipped: true });
    expect(core.recordDeliveryCheck(key, { prUrl: adoPr9Url, prId: '!9', prState: 'merged', checksState: 'passing' })).toMatchObject({ skipped: true });
    // Unrelated text did not mark #99 spent.
    expect(core.recordDeliveryCheck(key, { prUrl: prUrl.replace('42', '99'), prId: '#99', prState: 'merged', checksState: 'passing' })).toMatchObject({ changed: true, accepted: true });
    expect(core.getTask(key).status).toBe('done');
  });

  it('when the newest pr link is spent, latestPrLinkUrl returns null rather than resurrecting an older superseded link', () => {
    const db = makeTestDb();
    const core = createCore(db, { resolveOrigin: () => 'https://github.com/acme/widgets.git' });
    const key = core.createTask({ title: 'Superseded link', spec: 's', acceptanceCriteria: 'a' }).key;
    const pr9 = 'https://github.com/acme/widgets/pull/9';
    const pr10 = 'https://github.com/acme/widgets/pull/10';
    core.updateStatus(key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w1' });
    core.submitResult(key, { summary: 'first try', links: [{ kind: 'pr', label: '#9', url: pr9 }] });
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    core.failDelivery(key, { reason: 'pr_closed', detail: 'PR #9 closed' });
    core.claimNextTask({ claimedBy: 'w2' });
    core.submitResult(key, { summary: 'second try', links: [{ kind: 'pr', label: '#10', url: pr10 }] });
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    core.recordDeliveryCheck(key, { prUrl: pr10, prId: '#10', prState: 'merged', checksState: 'passing' });
    expect(core.getTask(key).status).toBe('done');

    // Reopen without submitting a new PR link: #10 is newest and spent, so #9 must NOT be resurrected.
    core.updateStatus(key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w3' });
    core.submitResult(key, { summary: 'reopened' });
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    expect(core.getTask(key).delivery).toMatchObject({ prUrl: null, spentPrs: ['#10'] });
  });
});
