import { describe, it, expect, beforeEach } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createCore, type Core } from '../src/index.js';
import { runMigrations } from '../src/migrate.js';
import { listEarlyPrWork } from '../src/ops/earlyPr.js';
import { recordSubmissionChecks } from '../src/ops/submissionChecks.js';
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
  core.updateWorkspace('default', { draftAtReview: true, requiredChecks: ['ci'] });
});

function handIn(headSha = A): { key: string; submissionId: number } {
  const t = core.createTask({ title: 'Ship the widget', spec: 's', acceptanceCriteria: '1. Works' });
  core.updateStatus(t.key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'w' });
  const sub = core.submitResult(t.key, { summary: 'done', revision: { headSha, baseSha: null, source: 'origin' } }).submission!;
  return { key: t.key, submissionId: sub.id };
}

function openDraft(key: string): string {
  const r = core.reserveEarlyPr(key, core.getTask(key).submission!.id);
  core.recordEarlyPr(key, { mark: r.mark, state: 'open', ...PR });
  return r.mark;
}

describe('submission_checks storage, ticket counter and board refresh', () => {
  it('uses its own ticket counter, independent from revision read tickets', () => {
    const { key, submissionId } = handIn();
    openDraft(key);
    const t1 = core.issueSubmissionCheckTicket(key, submissionId)!;
    expect(t1).toEqual({ submissionId, ticket: 1 });
    // A revision read ticket taken later must NOT invalidate the CI check ticket.
    const revTicket = core.issueRevisionReadTicket(key, submissionId)!;
    core.observeRevision(key, { submissionId, headSha: A, source: 'git', readTicket: revTicket.ticket });
    const t2 = core.issueSubmissionCheckTicket(key, submissionId)!;
    expect(t2).toEqual({ submissionId, ticket: 2 });
    // Newer CI ticket records; older CI ticket is discarded.
    expect(core.recordSubmissionChecks(key, { submissionId, commitSha: A, state: 'passed', suitesComplete: true, checks: [{ name: 'ci', outcome: 'success' }], ticket: t2.ticket })).toEqual({ recorded: true, changed: true });
    expect(core.recordSubmissionChecks(key, { submissionId, commitSha: A, state: 'failed', suitesComplete: true, checks: [{ name: 'ci', outcome: 'failed' }], ticket: t1.ticket })).toEqual({ recorded: false, changed: false });
    // Unissued future ticket is discarded too.
    expect(core.recordSubmissionChecks(key, { submissionId, commitSha: A, state: 'failed', suitesComplete: true, checks: [{ name: 'ci', outcome: 'failed' }], ticket: 99 })).toEqual({ recorded: false, changed: false });
    const look = core.lookAtReview(key, null);
    expect(look.lines).toContainEqual({ label: 'Tests', text: 'passed (CI): ci' });
  });

  it('never touches task.updated_at; bumps getVersion() via changed_at only when visible state or checks change', () => {
    const { key, submissionId } = handIn();
    openDraft(key);
    const updatedBefore = core.getTask(key).updatedAt;
    const v0 = core.getVersion();

    const t1 = core.issueSubmissionCheckTicket(key, submissionId)!;
    expect(recordSubmissionChecks(db, key, { submissionId, commitSha: A, state: 'running', suitesComplete: false, checks: [{ name: 'ci', outcome: 'running' }], ticket: t1.ticket }, () => '2030-01-01T00:01:00.000Z')).toEqual({ recorded: true, changed: true });
    const v1 = core.getVersion();
    expect(v1).not.toBe(v0);
    expect(core.getTask(key).updatedAt).toBe(updatedBefore);

    // Same state & checks (different check order) does NOT bump getVersion()
    const t2 = core.issueSubmissionCheckTicket(key, submissionId)!;
    expect(recordSubmissionChecks(db, key, { submissionId, commitSha: A, state: 'running', suitesComplete: false, checks: [{ name: 'ci', outcome: 'running' }], ticket: t2.ticket }, () => '2030-01-01T00:02:00.000Z')).toEqual({ recorded: true, changed: false });
    expect(core.getVersion()).toBe(v1);

    // Turning passed bumps getVersion() without touching task.updated_at
    const t3 = core.issueSubmissionCheckTicket(key, submissionId)!;
    expect(recordSubmissionChecks(db, key, { submissionId, commitSha: A, state: 'passed', suitesComplete: true, checks: [{ name: 'ci', outcome: 'success' }], ticket: t3.ticket }, () => '2030-01-01T00:03:00.000Z')).toEqual({ recorded: true, changed: true });
    expect(core.getVersion()).not.toBe(v1);
    expect(core.getTask(key).updatedAt).toBe(updatedBefore);
  });

  it('re-checks running/incomplete every poll, and completed suites at most every 10 minutes', () => {
    const { key, submissionId } = handIn();
    openDraft(key);
    let now = Date.parse('2030-01-01T00:00:00.000Z');
    const clock = () => new Date(now).toISOString();
    const watchWork = () => listEarlyPrWork(db, () => origin, { now: clock }).filter((w) => w.action === 'watch');

    expect(watchWork()).toHaveLength(1);
    // Running -> still due immediately
    const t1 = core.issueSubmissionCheckTicket(key, submissionId)!;
    recordSubmissionChecks(db, key, { submissionId, commitSha: A, state: 'running', suitesComplete: false, checks: [{ name: 'ci', outcome: 'running' }], ticket: t1.ticket }, clock);
    expect(watchWork()).toHaveLength(1);

    // Complete -> not due within 10 minutes
    const t2 = core.issueSubmissionCheckTicket(key, submissionId)!;
    recordSubmissionChecks(db, key, { submissionId, commitSha: A, state: 'passed', suitesComplete: true, checks: [{ name: 'ci', outcome: 'success' }], ticket: t2.ticket }, clock);
    now += 9 * 60_000 + 59_000;
    expect(watchWork()).toHaveLength(0);

    // At 10 minutes -> due again
    now += 1_000;
    expect(watchWork()).toHaveLength(1);
  });

  it('slows an unchanged running or unreadable answer to every 10 minutes after 15 minutes, and speeds back up on change', () => {
    const { key, submissionId } = handIn();
    openDraft(key);
    let now = Date.parse('2030-01-01T00:00:00.000Z');
    const clock = () => new Date(now).toISOString();
    const watchWork = () => listEarlyPrWork(db, () => origin, { now: clock }).filter((w) => w.action === 'watch');

    // Initial running answer (e.g. pending preview status) at T=0
    const t1 = core.issueSubmissionCheckTicket(key, submissionId)!;
    recordSubmissionChecks(db, key, { submissionId, commitSha: A, state: 'running', suitesComplete: false, checks: [{ name: 'preview', outcome: 'running' }], ticket: t1.ticket }, clock);

    // At T=14m: still polled every poll
    now += 14 * 60_000;
    expect(watchWork()).toHaveLength(1);
    const t2 = core.issueSubmissionCheckTicket(key, submissionId)!;
    recordSubmissionChecks(db, key, { submissionId, commitSha: A, state: 'running', suitesComplete: false, checks: [{ name: 'preview', outcome: 'running' }], ticket: t2.ticket }, clock);

    // At T=15m: unchanged for 15m, last checked 1m ago -> NOT due until T=24m (10m after T=14m)
    now += 60_000;
    expect(watchWork()).toHaveLength(0);
    now += 8 * 60_000 + 59_000;
    expect(watchWork()).toHaveLength(0);
    now += 1_000;
    expect(watchWork()).toHaveLength(1);

    // When the answer changes (e.g. a new check appears), it resumes polling every poll
    const t3 = core.issueSubmissionCheckTicket(key, submissionId)!;
    recordSubmissionChecks(db, key, { submissionId, commitSha: A, state: 'running', suitesComplete: false, checks: [{ name: 'preview', outcome: 'running' }, { name: 'ci', outcome: 'running' }], ticket: t3.ticket }, clock);
    now += 60_000;
    expect(watchWork()).toHaveLength(1);
  });

  it('hides watch work when includeWatch is false, ciMode is none, origin is ADO, or draft is left', () => {
    const { key, submissionId } = handIn();
    const mark = openDraft(key);
    expect(listEarlyPrWork(db, () => origin, { includeWatch: false })).toEqual([]);
    expect(listEarlyPrWork(db, () => origin)).toEqual([expect.objectContaining({ action: 'watch', key, submissionId, headSha: A, mark, ...PR })]);

    core.updateWorkspace('default', { ciMode: 'none' });
    expect(listEarlyPrWork(db, () => origin)).toEqual([]);
    core.updateWorkspace('default', { ciMode: null });

    origin = 'https://dev.azure.com/acme/Widgets/_git/widgets';
    expect(listEarlyPrWork(db, () => origin)).toEqual([]);
    origin = GITHUB;

    core.recordEarlyPr(key, { mark, state: 'left' });
    expect(listEarlyPrWork(db, () => origin)).toEqual([]);
    expect(core.issueSubmissionCheckTicket(key, submissionId)).toBeNull();
  });

  it('hides stored CI results if the draft is later marked left or workspace ignores CI', () => {
    const { key, submissionId } = handIn();
    const mark = openDraft(key);
    const t = core.issueSubmissionCheckTicket(key, submissionId)!;
    core.recordSubmissionChecks(key, { submissionId, commitSha: A, state: 'passed', suitesComplete: true, checks: [{ name: 'ci', outcome: 'success' }], ticket: t.ticket });
    expect(core.lookAtReview(key, null).lines).toContainEqual({ label: 'Tests', text: 'passed (CI): ci' });

    core.updateWorkspace('default', { ciMode: 'none' });
    expect(core.lookAtReview(key, null).cards.map((c) => c.kind)).toContain('ci_unknown');
    core.updateWorkspace('default', { ciMode: null });

    core.recordEarlyPr(key, { mark, state: 'left' });
    expect(core.lookAtReview(key, null).cards.map((c) => c.kind)).toContain('ci_unknown');
  });

  it('moves changed_at (bumping getVersion) when an open draft with recorded checks is marked left', () => {
    const { key, submissionId } = handIn();
    const mark = openDraft(key);
    const t = core.issueSubmissionCheckTicket(key, submissionId)!;
    recordSubmissionChecks(db, key, { submissionId, commitSha: A, state: 'passed', suitesComplete: true, checks: [{ name: 'ci', outcome: 'success' }], ticket: t.ticket }, () => '2025-01-01T00:01:00.000Z');
    const before = core.getVersion();
    core.recordEarlyPr(key, { mark, state: 'left' });
    expect(core.getVersion()).not.toBe(before);
  });

  it('migrates cleanly from a real #48 database (without submission_checks) to #49', () => {
    db.exec('DROP TABLE submission_checks; PRAGMA user_version = 48;');
    const execCols = (db.prepare("PRAGMA table_info('task_execution')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(execCols).toContain('model_profile');
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='submission_checks'").get()).toBeUndefined();

    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 51 });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='submission_checks'").get()).toBeDefined();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_submission_checks_changed'").get()).toBeDefined();

    const { key, submissionId } = handIn();
    openDraft(key);
    const t = core.issueSubmissionCheckTicket(key, submissionId)!;
    core.recordSubmissionChecks(key, { submissionId, commitSha: A, state: 'passed', suitesComplete: true, checks: [{ name: 'ci', outcome: 'success' }], ticket: t.ticket });
    expect(core.lookAtReview(key, null).lines).toContainEqual({ label: 'Tests', text: 'passed (CI): ci' });
  });
});
