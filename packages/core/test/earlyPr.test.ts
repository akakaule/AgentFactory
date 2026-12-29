import { describe, it, expect, beforeEach } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createCore, type Core } from '../src/index.js';
import { InvalidTransitionError } from '../src/errors.js';
import { runMigrations } from '../src/migrate.js';
import type { DB } from '../src/db.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const GITHUB = 'https://github.com/acme/widgets.git';
const PR = { prId: '#43', prUrl: 'https://github.com/acme/widgets/pull/43' };

let db: DB;
let core: Core;
let origin: string | null;

beforeEach(() => {
  db = makeTestDb();
  origin = GITHUB;
  core = createCore(db, { resolveOrigin: () => origin });
  core.updateWorkspace('default', { draftAtReview: true });
});

/** A task whose implementation was handed in for review at `headSha`. */
function handIn(headSha = A, source: 'origin' | 'local' = 'origin'): string {
  const t = core.createTask({ title: 'Ship the widget', spec: 's', acceptanceCriteria: 'a' });
  core.updateStatus(t.key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'w', taskKey: t.key });
  core.submitResult(t.key, { summary: 'done', revision: { headSha, baseSha: null, source } });
  return t.key;
}
function handInAgain(key: string, headSha: string): void {
  core.claimNextTask({ claimedBy: 'w', taskKey: key });
  core.submitResult(key, { summary: 'again', revision: { headSha, baseSha: null, source: 'origin' } });
}
/** The task without its running clock (minutes in review). */
const still = (key: string) => { const { metrics: _, ...rest } = core.getTask(key); return rest; };
const work = () => core.listEarlyPrWork().map((w) => `${w.action} ${w.key}`);
const reserve = (key: string) => core.reserveEarlyPr(key, core.getTask(key).submission!.id);
function open(key: string) {
  const r = reserve(key);
  core.recordEarlyPr(key, { mark: r.mark, state: 'open', ...PR });
  return r;
}

describe('which tasks get an early draft', () => {
  it('an implementation in review with a pushed head, in a workspace that wants it', () => {
    const key = handIn();
    expect(core.listEarlyPrWork()).toEqual([expect.objectContaining({
      action: 'open', key, workspace: 'default', branch: core.getTask(key).branch, submissionId: core.getTask(key).submission!.id,
    })]);
  });

  it('the setting is off by default', () => {
    expect(createCore(makeTestDb()).listWorkspaces()[0]).toMatchObject({ draftAtReview: null });
  });

  const refused: Array<[string, (key: string) => void]> = [
    ['the setting is off', () => { core.updateWorkspace('default', { draftAtReview: null }); }],
    ['the watcher opens no pull requests here', () => { core.updateWorkspace('default', { createPullRequests: false }); }],
    ['the origin is on Azure DevOps', () => { origin = 'https://dev.azure.com/acme/Widgets/_git/widgets'; }],
    ['there is no origin', () => { origin = null; }],
    ['the branch moved since the hand-in', (key) => { core.observeRevision(key, { headSha: B, source: 'git' }); }],
    ['the task left review', (key) => { core.reviewRequestChanges(key, { feedback: 'again' }); }],
    ['the task is archived', (key) => { db.prepare("UPDATE task SET archived_at = '2030-01-01' WHERE key = ?").run(key); }],
    ['it is a spec', (key) => { db.prepare("UPDATE task SET stage = 'description' WHERE key = ?").run(key); }],
    ['it is a pull request review', (key) => { db.prepare("UPDATE task SET kind = 'pr-review' WHERE key = ?").run(key); }],
    ['the task already names a pull request', (key) => {
      db.prepare("INSERT INTO link(task_id, kind, label, url) SELECT id, 'pr', 'PR', 'https://github.com/acme/widgets/pull/7' FROM task WHERE key = ?").run(key);
    }],
    ['a delivery already owns the branch', (key) => {
      db.prepare(`INSERT INTO task_delivery(task_id, provider, branch, state_changed_at, created_at, updated_at)
        SELECT id, 'github', branch, '2030', '2030', '2030' FROM task WHERE key = ?`).run(key);
    }],
  ];
  it.each(refused)('none when %s, and a reservation is refused too', (_why, change) => {
    const key = handIn();
    const submission = core.getTask(key).submission!.id;
    change(key);
    expect(work()).toEqual([]);
    expect(() => core.reserveEarlyPr(key, submission)).toThrow(InvalidTransitionError);
  });

  it('none for a head that was never pushed', () => {
    handIn(A, 'local');
    expect(work()).toEqual([]);
  });

  it('refuses a reservation for a replaced submission', () => {
    const key = handIn();
    const old = core.getTask(key).submission!.id;
    core.reviewRequestChanges(key, { feedback: 'again' });
    handInAgain(key, B);
    expect(() => core.reserveEarlyPr(key, old)).toThrow(InvalidTransitionError);
  });
});

describe('one early draft per task', () => {
  it('changes nothing about the task and creates no delivery', () => {
    const key = handIn();
    const before = still(key);
    const version = core.getVersion();
    open(key);
    expect(still(key)).toEqual(before);
    expect(core.getTask(key).delivery).toBeNull();
    expect(core.getVersion()).toBe(version);
  });

  it('keeps the same mark until the request is known to have succeeded', () => {
    const key = handIn();
    const first = reserve(key);
    expect(first.mark).toMatch(/^[0-9a-f]{32}$/);
    expect(work()).toEqual([`open ${key}`]);
    expect(reserve(key).mark).toBe(first.mark);
  });

  it('is done once open: a new hand-in uses the same pull request', () => {
    const key = handIn();
    open(key);
    expect(work()).toEqual([`watch ${key}`]);
    core.reviewRequestChanges(key, { feedback: 'again' });
    handInAgain(key, B);
    expect(work()).toEqual([`watch ${key}`]);
  });

  it('opens none again when the branch belongs to somebody else\'s pull request', () => {
    const key = handIn();
    core.recordEarlyPr(key, { mark: reserve(key).mark, state: 'left' });
    core.reviewRequestChanges(key, { feedback: 'again' });
    handInAgain(key, B);
    expect(work()).toEqual([]);
  });

  it('refuses a record that does not carry the mark', () => {
    const key = handIn();
    reserve(key);
    expect(() => core.recordEarlyPr(key, { mark: 'f'.repeat(32), state: 'open', ...PR })).toThrow(InvalidTransitionError);
  });

  it('is recorded although the task was approved while the request ran', () => {
    const key = handIn();
    const r = reserve(key);
    const s = core.getTask(key).submission!;
    core.reviewApprove(key, null, null, { submissionId: s.id, headSha: s.headSha });
    core.recordEarlyPr(key, { mark: r.mark, state: 'open', ...PR });
    expect(core.getTask(key)).toMatchObject({ status: 'delivering', delivery: { prUrl: null } });
    expect(work()).toEqual([`ready ${key}`]);
    expect(core.listEarlyPrWork({ includeReady: false })).toEqual([]);
  });
});

describe('setting ready after an approval', () => {
  const approve = (key: string) => { const s = core.getTask(key).submission!; core.reviewApprove(key, null, null, { submissionId: s.id, headSha: s.headSha }); };

  it('asks for ready once approved, with the mark, recorded PR, and approved head', () => {
    const key = handIn();
    const { mark } = open(key);
    approve(key);
    expect(core.listEarlyPrWork()).toEqual([expect.objectContaining({ action: 'ready', key, mark, ...PR, approvedHeadSha: A })]);
  });

  it('never asks for ready after a pull-back, send-back, archive, unknown head, other PR, or left state', () => {
    for (const mutate of [
      (key: string) => { core.updateStatus(key, 'queued', 'human'); },
      (key: string) => { core.failDelivery(key, { reason: 'ci_failed', detail: 'red' }); },
      (key: string) => { db.prepare("UPDATE task SET archived_at = '2030-01-01' WHERE key = ?").run(key); },
      (key: string) => { db.prepare('UPDATE task_delivery SET approved_head_sha = NULL WHERE task_id = (SELECT id FROM task WHERE key = ?)').run(key); },
      (key: string) => { db.prepare("UPDATE task_delivery SET pr_id = '#42', pr_url = 'https://github.com/acme/widgets/pull/42' WHERE task_id = (SELECT id FROM task WHERE key = ?)").run(key); },
      (key: string) => { db.prepare("INSERT INTO link(task_id, kind, label, url) SELECT id, 'pr', 'PR #42', 'https://github.com/acme/widgets/pull/42' FROM task WHERE key = ?").run(key); },
      (key: string, mark: string) => { core.recordEarlyPr(key, { mark, state: 'left' }); },
    ]) {
      const key = handIn();
      const { mark } = open(key);
      approve(key);
      mutate(key, mark);
      expect(work()).toEqual([]);
      expect(() => core.recordEarlyPr(key, { mark, state: 'left', readyHead: A })).toThrow(InvalidTransitionError);
    }
  });

  it('refuses recording open once left or closed, while allowing idempotent open for the same PR', () => {
    const key = handIn();
    const { mark } = open(key);
    core.recordEarlyPr(key, { mark, state: 'open', ...PR });
    expect(() => core.recordEarlyPr(key, { mark, state: 'open', prId: '#99', prUrl: 'https://github.com/acme/widgets/pull/99' })).toThrow(InvalidTransitionError);
    approve(key);
    core.recordEarlyPr(key, { mark, state: 'left', readyHead: A });
    expect(() => core.recordEarlyPr(key, { mark, state: 'open', ...PR })).toThrow(InvalidTransitionError);
    expect(work()).toEqual([]);
  });

  it('claims ready atomically at most once, and records a failure note afterwards', () => {
    const key = handIn();
    const { mark } = open(key);
    approve(key);
    expect(() => core.recordEarlyPr(key, { mark, state: 'left', readyHead: B })).toThrow(InvalidTransitionError);
    core.recordEarlyPr(key, { mark, state: 'left', readyHead: A });
    expect(() => core.recordEarlyPr(key, { mark, state: 'left', readyHead: A })).toThrow(InvalidTransitionError);
    core.recordEarlyPr(key, { mark, state: 'left', note: 'Early draft PR #43 could not be set ready, mark it ready on GitHub (the GitHub token lacks permission).' });
    const comments = core.getTask(key).activity.filter((a) => a.type === 'comment' && a.body.includes('could not be set ready'));
    expect(comments).toHaveLength(1);
    expect(core.getTask(key).failure).toBeNull();
  });

  it('allows a fresh early draft after the ready PR merges and the task is reopened', () => {
    const key = handIn();
    const { mark } = open(key);
    approve(key);
    core.recordEarlyPr(key, { mark, state: 'left' });
    core.recordDeliveryCheck(key, { prId: PR.prId, prUrl: PR.prUrl, prState: 'merged', checksState: 'passing', failing: [] });
    core.updateStatus(key, 'queued', 'human');
    handInAgain(key, B);
    expect(work()).toEqual([`open ${key}`]);
  });
});

describe('closing after a cancel', () => {
  const cancelled = () => { const key = handIn(); const r = open(key); core.updateStatus(key, 'cancelled', 'human'); return { key, mark: r.mark }; };

  it('a cancelled task asks for its draft to be closed, with what identifies it', () => {
    const { key, mark } = cancelled();
    expect(core.listEarlyPrWork()).toEqual([expect.objectContaining({ action: 'close', key, mark, ...PR })]);
  });

  it('also when the setting was turned off or the task archived meanwhile', () => {
    const { key } = cancelled();
    core.updateWorkspace('default', { draftAtReview: false });
    core.archiveTask(key);
    expect(work()).toEqual([`close ${key}`]);
  });

  it('turning the setting off or archiving alone closes nothing', () => {
    const key = handIn();
    open(key);
    core.updateWorkspace('default', { draftAtReview: false });
    db.prepare("UPDATE task SET archived_at = '2030-01-01' WHERE key = ?").run(key);
    expect(work()).toEqual([]);
  });

  it('a recorded close is finished', () => {
    const { key, mark } = cancelled();
    core.recordEarlyPr(key, { mark, state: 'closed' });
    expect(work()).toEqual([]);
  });

  it('a close stays recorded when a second watcher reports the same draft as left', () => {
    const { key, mark } = cancelled();
    core.recordEarlyPr(key, { mark, state: 'closed' });
    expect(() => core.recordEarlyPr(key, { mark, state: 'left' })).toThrow(InvalidTransitionError);
    core.updateStatus(key, 'queued', 'human');
    handInAgain(key, B);
    expect(work()).toEqual([`open ${key}`]);
  });

  it('a reopened task gets one new draft with its next hand-in, under a new mark', () => {
    const { key, mark } = cancelled();
    core.recordEarlyPr(key, { mark, state: 'closed' });
    core.updateStatus(key, 'queued', 'human');
    expect(work()).toEqual([]);
    handInAgain(key, B);
    expect(work()).toEqual([`open ${key}`]);
    const again = reserve(key);
    expect(again.mark).not.toBe(mark);
    expect(core.listEarlyPrWork()).toHaveLength(1);
  });
});

it('a database that already carries the table and the column migrates again without harm', () => {
  const key = handIn();
  open(key);
  db.exec('PRAGMA user_version = 46');
  runMigrations(db);
  expect(core.listWorkspaces()[0]!.draftAtReview).toBe(true);
  expect(work()).toEqual([`watch ${key}`]);
});
