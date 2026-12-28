import { describe, it, expect, beforeEach } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createCore, changeAreas, ReviewRefusedError, ValidationError, type Core, type ReviewCard } from '../src/index.js';
import type { DB } from '../src/db.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const AREAS = changeAreas('');

let db: DB;
let core: Core;
let origin: () => string | null;
beforeEach(() => {
  db = makeTestDb();
  origin = () => null;
  core = createCore(db, { resolveOrigin: () => origin() });
});

function handIn(headSha = A, key?: string): { key: string; submissionId: number; headSha: string } {
  if (!key) {
    key = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: '1. Race — one claim wins' }).key;
    core.updateStatus(key, 'queued', 'human');
  }
  core.claimNextTask({ claimedBy: 'w', taskKey: key });
  const s = core.submitResult(key, { summary: 'done', revision: { headSha, baseSha: B, source: 'origin' } }).submission!;
  return { key, submissionId: s.id, headSha };
}
const review = (t: { key: string; submissionId: number; headSha: string }, findings: object[] = []) => core.addComment(t.key, { actor: 'agent',
  body: `ai-review/v1 — review (codex)\n\`\`\`json\n${JSON.stringify({ reviewer: 'codex', verdict: findings.length ? 'findings' : 'clean', findings })}\n\`\`\`\nreview-revision/v1 submission=#${t.submissionId} head=${t.headSha}` });
const cards = (key: string): ReviewCard[] => core.lookAtReview(key, AREAS).cards;
const ids = (key: string) => cards(key).map((c) => c.id);
const approve = (t: { key: string; submissionId: number; headSha: string }, shown: string[] | null, reason: string | null = null) =>
  core.reviewApprove(t.key, null, reason, { submissionId: t.submissionId, headSha: t.headSha }, null, shown && { ids: shown, areas: AREAS });
const notes = (key: string) => core.getTask(key).activity.filter((a) => a.type === 'comment' && a.actor === 'human').map((a) => a.body);
function refusal(fn: () => unknown): ReviewRefusedError {
  try { fn(); } catch (err) { if (err instanceof ReviewRefusedError) return err; throw err; }
  throw new Error('was not refused');
}

describe('approving what was shown', () => {
  it('goes through with a reason and records the cards and the reason', () => {
    const t = handIn();
    review(t);
    expect(cards(t.key).map((c) => c.kind)).toEqual(['tests_unknown', 'ci_unknown', 'risk_unknown']);
    expect(approve(t, ids(t.key), 'Tried it by hand.').status).toBe('done');
    expect(notes(t.key)).toEqual(['approved over no test run on record for this commit, CI: not run yet, risk: not assessed\n\nReason: Tried it by hand.']);
  });

  it('needs a reason while there are cards', () => {
    const t = handIn();
    expect(() => approve(t, ids(t.key), '  ')).toThrow(ValidationError);
    expect(core.getTask(t.key).status).toBe('in_review');
  });

  it('is refused with the present cards when a review landed meanwhile, and passes with those', () => {
    const t = handIn();
    review(t);
    const shown = ids(t.key);
    review(t, [{ title: 'Race', severity: 'error' }]);
    const err = refusal(() => approve(t, shown, 'Fine.'));
    expect(err.code).toBe('cards_changed');
    expect(err.cards![0]).toMatchObject({ kind: 'must_fix', detail: 'Race' });
    expect(core.getTask(t.key).status).toBe('in_review');
    expect(notes(t.key)).toEqual([]);
    approve(t, err.cards!.map((c) => c.id), 'Known, fixed next.');
    expect(notes(t.key)[0]).toMatch(/^override: approved over must fix, no test run on record for this commit, .*\n\nReason: Known, fixed next\.$/);
  });

  it('is refused with the cards when only a comment arrived while the origin was read', () => {
    const t = handIn();
    const shown = ids(t.key);
    db.prepare("UPDATE task SET branch = 'feature/x' WHERE key = ?").run(t.key);
    let year = 2031;
    origin = () => { db.prepare('UPDATE task SET updated_at = ? WHERE key = ?').run(`${year++}-01-01`, t.key); return null; };
    const err = refusal(() => approve(t, shown, 'Fine.'));
    expect(err.code).toBe('cards_changed');
    expect(err.cards!.map((c) => c.id)).toEqual(shown);
    expect(() => approve(t, null)).toThrow(/task changed while resolving/); // as before without cards
  });

  it('names a newer submission, a moved branch and a task that left review', () => {
    const t = handIn();
    const shown = ids(t.key);
    core.observeRevision(t.key, { headSha: B, source: 'git' });
    expect(refusal(() => approve(t, shown, 'x')).code).toBe('branch_moved');
    core.reviewRequestChanges(t.key, { feedback: 'again' });
    expect(refusal(() => approve(t, shown, 'x')).code).toBe('not_in_review');
    handIn(B, t.key);
    expect(refusal(() => approve(t, shown, 'x')).code).toBe('newer_submission');
  });

  it('is only for an implementation in review', () => {
    const { key } = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    expect(refusal(() => core.lookAtReview(key, null)).code).toBe('not_in_review');
  });
});

describe('without cards everything stays as it was, but a reason is kept', () => {
  it('records a reason with a clean review and with none', () => {
    for (const reviewed of [true, false]) {
      const t = handIn();
      if (reviewed) review(t);
      approve(t, null, 'Tried it by hand.');
      expect(notes(t.key)).toEqual(['approved with a reason\n\nReason: Tried it by hand.']);
    }
  });

  it('writes nothing without a reason', () => {
    const t = handIn();
    approve(t, null);
    expect(notes(t.key)).toEqual([]);
  });
});

describe('requesting changes for what was shown', () => {
  const budget = (key: string) => db.prepare('SELECT * FROM retry_budget WHERE task_id = (SELECT id FROM task WHERE key = ?)').all(key);

  it('is refused for a replaced submission, before anything is written', () => {
    const t = handIn();
    core.reviewRequestChanges(t.key, { feedback: 'again' });
    handIn(B, t.key);
    const before = { task: core.getTask(t.key).activity, budget: budget(t.key) };
    const err = refusal(() => core.reviewRequestChanges(t.key, { feedback: 'old thoughts', expected: { submissionId: t.submissionId, headSha: A } }));
    expect(err.code).toBe('newer_submission');
    expect(core.getTask(t.key).status).toBe('in_review');
    expect({ task: core.getTask(t.key).activity, budget: budget(t.key) }).toEqual(before);
  });

  it('is possible when the branch moved, once that was shown', () => {
    const t = handIn();
    const expected = { submissionId: t.submissionId, headSha: A };
    const shown = ids(t.key);
    core.observeRevision(t.key, { headSha: B, source: 'git' });
    const err = refusal(() => core.reviewRequestChanges(t.key, { feedback: 'hand it in again', expected, shown }));
    expect(err).toMatchObject({ code: 'cards_changed', cards: [{ kind: 'branch_moved' }, ...Array.from({ length: err.cards!.length - 1 }, () => ({}))] });
    expect(core.reviewRequestChanges(t.key, { feedback: 'hand it in again', expected, shown: ids(t.key) }).status).toBe('queued');
  });

  it('needs the submission and its commit, both exact, once cards are sent', () => {
    const t = handIn();
    const shown = ids(t.key);
    const ask = (expected: object | null) => () => core.reviewRequestChanges(t.key, { feedback: 'x', shown, expected: expected as never });
    expect(ask(null)).toThrow(ValidationError);
    expect(ask({ submissionId: t.submissionId })).toThrow(ValidationError);
    expect(refusal(ask({ submissionId: t.submissionId, headSha: B })).code).toBe('newer_submission');
    expect(refusal(ask({ submissionId: t.submissionId, headSha: null })).code).toBe('newer_submission');
    expect(core.getTask(t.key).status).toBe('in_review');
    expect(ask({ submissionId: t.submissionId, headSha: A })().status).toBe('queued');
  });

  it('is refused when a card it was given for went away, which an approval is not', () => {
    const t = handIn();
    const expected = { submissionId: t.submissionId, headSha: A };
    review(t, [{ title: 'Race', severity: 'error' }]);
    const shown = ids(t.key);
    review(t);
    const err = refusal(() => core.reviewRequestChanges(t.key, { feedback: 'fix the race', expected, shown }));
    expect(err).toMatchObject({ code: 'cards_changed', cards: cards(t.key) });
    expect(approve(t, shown, 'Tried it.').status).toBe('done');
  });

  it('takes the cards about the diff along without comparing them', () => {
    const t = handIn();
    const areas = changeAreas('diff --git a/a.sql b/a.sql\n--- a/a.sql\n+++ b/a.sql\n@@ -1 +1 @@\n+DROP TABLE x\n');
    const shown = core.lookAtReview(t.key, areas).cards.map((c) => c.id);
    expect(shown.length).toBe(ids(t.key).length + 2);
    expect(core.reviewRequestChanges(t.key, { feedback: 'x', expected: { submissionId: t.submissionId, headSha: A }, shown }).status).toBe('queued');
  });

  it('works as before when no submission is named', () => {
    const t = handIn();
    core.observeRevision(t.key, { headSha: B, source: 'git' });
    expect(core.reviewRequestChanges(t.key, { feedback: 'again' }).status).toBe('queued');
  });
});
