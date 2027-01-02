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

  describe('a merged pull request of an earlier round', () => {
    const H1 = '1'.repeat(40), H2 = '2'.repeat(40);
    const early = { prUrl, prId: '#42', prState: 'merged' as const, checksState: 'passing' as const, headSha: H1, mergedAt: '2020-01-01T00:00:00Z' };
    /** Force-completed by a person, reopened, and approved again (at `head`; null = no recorded head). */
    const secondRound = (head: string | null = H2) => {
      const f = fixture('delivering');
      f.core.updateStatus(f.key, 'done', 'human');
      f.core.updateStatus(f.key, 'queued', 'human');
      f.core.claimNextTask({ claimedBy: 'worker-2' });
      f.core.submitResult(f.key, { summary: 'second round', ...(head ? { revision: { headSha: head, source: 'origin' as const } } : {}) });
      f.core.reviewApprove(f.key, undefined, undefined, expectedRevisionOf(f.core.getTask(f.key)));
      expect(f.core.getTask(f.key).delivery).toMatchObject({ prUrl, approvedHeadSha: head });
      return f;
    };

    const nextRound = (core: ReturnType<typeof createCore>, key: string, head: string | null) => {
      core.claimNextTask({ claimedBy: 'worker' });
      core.submitResult(key, { summary: 'work', ...(head ? { revision: { headSha: head, source: 'origin' as const } } : {}) });
      core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    };
    /** A task in its first round, approved at `head`. */
    const makeRound = (head: string) => {
      const core = createCore(makeTestDb(), { resolveOrigin: () => 'https://github.com/acme/widgets.git' });
      const key = core.createTask({ title: 'Round', spec: 's', acceptanceCriteria: 'a' }).key;
      core.updateStatus(key, 'queued', 'human');
      nextRound(core, key, head);
      return { core, key };
    };

    it('records nothing of it, forgets its address and keeps what was approved', () => {
      const { core, key } = secondRound();
      const before = core.getTask(key).delivery!;
      expect(core.recordDeliveryCheck(key, early)).toMatchObject({ skipped: true, accepted: false });
      const after = core.getTask(key);
      expect(after).toMatchObject({ status: 'delivering', delivery: { prUrl: null, prId: null, prState: 'unknown', headSha: null, checkedAt: null,
        approvedHeadSha: H2, submissionId: before.submissionId, branch: before.branch, spentPrs: ['#42'] } });
      expect(after.activity.at(-1)).toMatchObject({ type: 'comment', actor: 'agent' });
      // the answer of a second watcher, started before the address was dropped, writes nothing more
      core.recordDeliveryCheck(key, { ...early, expected: { status: 'delivering', branch: before.branch, prUrl, stateChangedAt: before.stateChangedAt } });
      core.recordDeliveryCheck(key, early);
      expect(core.getTask(key).activity).toEqual(after.activity);
    });

    it('goes by the time alone when the approved head is unknown', () => {
      const { core, key } = secondRound(null);
      core.recordDeliveryCheck(key, early);
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { spentPrs: ['#42'] } });
    });

    it.each([undefined, null, '', 'not a date'])('completes as before when the merge time is %j', (mergedAt) => {
      const { core, key } = secondRound();
      core.recordDeliveryCheck(key, { ...early, mergedAt });
      expect(core.getTask(key).status).toBe('done');
    });

    it('leaves the pull request this round already has in place', () => {
      const { core, key } = secondRound();
      const pr43 = prUrl.replace('42', '43');
      core.recordDeliveryCheck(key, { prUrl: pr43, prId: '#43', prState: 'open', checksState: 'pending', headSha: H2 });
      core.recordDeliveryCheck(key, early);
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prUrl: pr43, prId: '#43', prState: 'open', spentPrs: ['#42'] } });
    });

    it('opens no follow-up for its red checks and leaves the approved submission current', () => {
      const { core, key } = secondRound();
      const before = core.getTask(key).submission;
      core.recordDeliveryCheck(key, { ...early, checksState: 'failing', checksTarget: 'merge_commit', mergeCommitSha: '9'.repeat(40), failing: [{ name: 'verify', url: null }] });
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { spentPrs: ['#42'] } });
      expect(core.getTask(key).submission).toEqual(before);
      expect(core.listTasks()).toHaveLength(1);
    });

    it('names the reported pull request, not the tracked one, when the answer carries only an address', () => {
      const { core, key } = secondRound();
      const pr43 = prUrl.replace('42', '43');
      core.recordDeliveryCheck(key, { prUrl: pr43, prId: '#43', prState: 'open', checksState: 'pending', headSha: H2 });
      core.recordDeliveryCheck(key, { ...early, prId: undefined });
      expect(core.getTask(key).delivery).toMatchObject({ prId: '#43', prState: 'open', spentPrs: [prUrl] });
      core.recordDeliveryCheck(key, { prUrl: pr43, prId: '#43', prState: 'merged', checksState: 'passing', headSha: H2 });
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: '#43' } });
    });

    it('refuses a slower watcher that still saw it open, when the delivery had no address yet', () => {
      const { core, db, key } = secondRound();
      db.prepare('UPDATE task_delivery SET pr_url = NULL').run(); // approved without a link: found by the branch
      const d = core.getTask(key).delivery!;
      const expected = { status: 'delivering' as const, branch: d.branch, prUrl: null, stateChangedAt: d.stateChangedAt };
      core.recordDeliveryCheck(key, { ...early, expected });
      const before = core.getTask(key);
      expect(core.recordDeliveryCheck(key, { ...early, prState: 'open', mergedAt: undefined, expected })).toMatchObject({ skipped: true });
      expect(core.getTask(key)).toMatchObject({ delivery: before.delivery, submission: before.submission });
    });

    it.each([['with', '2999-01-01T00:00:00Z'], ['without', undefined]])('completes by a later merge at the old head when the approved head is unknown, %s a merge time', (_how, mergedAt) => {
      const { core, key } = makeRound(H1);
      core.updateStatus(key, 'queued', 'human'); // pulled back; no code change is needed
      nextRound(core, key, null);
      core.recordDeliveryCheck(key, { ...early, mergedAt });
      expect(core.getTask(key)).toMatchObject({ status: 'done', delivery: { prId: '#42', approvedHeadSha: null } });
    });

    it('keeps a passed-over pull request spent when a later round approves exactly its head', () => {
      const { core, key } = secondRound();
      core.recordDeliveryCheck(key, early);
      core.updateStatus(key, 'queued', 'human');
      nextRound(core, key, H1);
      expect(core.recordDeliveryCheck(key, early)).toMatchObject({ skipped: true });
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { approvedHeadSha: H1, spentPrs: ['#42'] } });
    });

    it('goes by the latest reopening, also when the clock was set back in between', () => {
      const { core, db, key } = secondRound(null);
      // an older reopening with a later time than the real one
      db.prepare("UPDATE activity SET created_at = '2999-01-01T00:00:00.000Z' WHERE from_status = 'done' AND to_status = 'queued'").run();
      db.prepare("INSERT INTO activity (task_id, type, actor, from_status, to_status, body, created_at) SELECT id, 'status_change', 'human', 'done', 'queued', '', '2021-01-01T00:00:00.000Z' FROM task WHERE key = ?").run(key);
      core.recordDeliveryCheck(key, { ...early, mergedAt: '2022-01-01T00:00:00Z' });
      expect(core.getTask(key).status).toBe('done');
    });

    it('refuses an answer fenced only by an older expectedStateChangedAt', () => {
      const { core, key } = secondRound();
      const before = core.getTask(key);
      expect(core.recordDeliveryCheck(key, { ...early, expectedStateChangedAt: '2020-01-01T00:00:00.000Z' })).toMatchObject({ skipped: true });
      expect(core.getTask(key)).toMatchObject({ delivery: before.delivery, activity: before.activity });
    });

    it('a repair of a task that was never reopened completes by a merge at the older head', () => {
      const { core, key } = makeRound(H1);
      core.failDelivery(key, { reason: 'ci_failed', detail: 'red' });
      nextRound(core, key, H2);
      core.recordDeliveryCheck(key, early);
      expect(core.getTask(key).status).toBe('done');
    });

    it('refuses an answer that was asked for before the reopening, without a note', () => {
      const { core, key } = fixture('delivering');
      const old = core.getTask(key).delivery!;
      core.updateStatus(key, 'done', 'human');
      core.updateStatus(key, 'queued', 'human');
      core.claimNextTask({ claimedBy: 'worker-2' });
      core.submitResult(key, { summary: 'second round', revision: { headSha: H2, source: 'origin' } });
      core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
      const before = core.getTask(key);
      const stale = '2020-01-01T00:00:00.000Z';
      expect(core.recordDeliveryCheck(key, { ...early, expected: { status: 'delivering', branch: old.branch, prUrl, stateChangedAt: stale } })).toMatchObject({ skipped: true });
      expect(core.recordDeliveryCheck(key, { ...early, expectedStateChangedAt: stale })).toMatchObject({ skipped: true });
      expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: before.delivery, activity: before.activity });
    });

    it('is not something an agent can write as a comment, and a person writing it changes nothing', () => {
      const { core, key } = secondRound();
      const body = 'PR #43 belongs to an earlier round of this task, so it does not complete this one.';
      expect(() => core.addComment(key, { actor: 'agent', body })).toThrow(InvalidTransitionError);
      expect(() => core.addComment(key, { actor: 'agent', body: `\n${body} ` })).toThrow(InvalidTransitionError);
      core.addComment(key, { actor: 'agent', body: `I saw this: ${body}` });
      core.addComment(key, { actor: 'agent', body: `${body}\nmore` });
      core.addComment(key, { actor: 'human', body });
      expect(core.getTask(key).delivery?.spentPrs).toBeUndefined();
    });
  });
});
