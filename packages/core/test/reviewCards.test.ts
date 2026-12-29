import { describe, it, expect } from 'vitest';
import { reviewCards, changedCards, cardsPhrase, type CardFacts } from '../src/reviewCards.js';
import { changeAreas, type ChangeAreas } from '../src/changeAreas.js';
import { verificationEvidence } from '../src/verificationEvidence.js';
import { buildReviewBrief } from '../src/reviewBrief.js';
import type { AiReviewFinding, AiReviewSummary, EvidenceState } from '../src/types.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const CRITERIA = '1. Race — one claim wins\n2. Logs — one line';
const none = changeAreas('');
const review = (items: Partial<AiReviewFinding>[] = [], over: Partial<AiReviewSummary> = {}): AiReviewSummary => ({
  reviewId: 7, verdict: items.length ? 'findings' : 'clean', findings: items.length, reviewer: 'codex',
  items: items.map((i) => ({ title: 't', severity: 'error', file: null, line: null, detail: null, ...i })) as AiReviewFinding[],
  binding: 'current', revision: { submissionId: 3, headSha: A }, ...over,
});
const intake = (risk: string, state = 'current') => ({ state, assessment: { status: 'assessed', decisions: { risk: { value: risk } } }, policy: null, overridden: false }) as never;
const run = (state: EvidenceState, at = '2030-01-01') => ({ source: 'runner' as const, state, headSha: A, at, label: 'npm test', exact: true });

/** A task with nothing to look at but CI, which the board does not know before the approval. */
function facts(over: Partial<CardFacts> = {}, areas: ChangeAreas | null = none, aiReview: AiReviewSummary | null = review()) {
  const base: CardFacts = {
    acceptanceCriteria: CRITERIA, verifyCommand: 'npm test', baseMark: null, failure: null, intake: intake('low'),
    submission: { id: 3, headSha: A, baseSha: B, freshness: 'current', lastObservation: null } as never,
    evidence: [run('passed')], aiReview, reviewBrief: buildReviewBrief(aiReview, over.acceptanceCriteria ?? CRITERIA, 'implementation'),
  };
  return reviewCards({ ...base, ...over }, areas);
}
const kinds = (r: ReturnType<typeof reviewCards>) => r.cards.map((c) => c.kind).filter((k) => k !== 'ci_unknown');
const line = (r: ReturnType<typeof reviewCards>, label: string) => r.lines.find((l) => l.label === label)?.text;

describe('reviewCards', () => {
  it('has only the CI card when everything else is known and fine, and says the rest in lines', () => {
    const r = facts();
    expect(r.cards.map((c) => c.kind)).toEqual(['ci_unknown']);
    expect(line(r, 'AI review')).toBe('no findings (codex)');
    expect(line(r, 'Criteria')).toBe('2, no concern raised');
    expect(line(r, 'Tests')).toBe('passed (system): npm test');
    expect(line(r, 'Risk')).toBe('low');
    expect(line(r, 'Areas')).toBe('No matching patterns found');
  });

  it.each<[string, Partial<CardFacts>, string[]]>([
    ['the branch moved', { submission: { id: 3, headSha: A, freshness: 'stale', lastObservation: { headSha: B } } as never }, ['branch_moved']],
    ['the branch could not be checked', { submission: { id: 3, headSha: A, freshness: 'unknown', lastObservation: { error: 'origin timed out' } } as never }, ['branch_unchecked']],
    ['a failed run', { evidence: [run('failed')] }, ['tests_failed']],
    ['a run that timed out', { evidence: [run('timed_out')] }, ['tests_failed']],
    ['a run on an older commit', { evidence: [run('stale')] }, ['tests_unknown']],
    ['only the word of the worker', { evidence: [{ source: 'reported', state: 'unverified', headSha: null, at: 'x', label: 'npm test (exit 0)' }] }, ['tests_unknown']],
    ['no verify command', { evidence: [], verifyCommand: null }, ['tests_unknown']],
    ['an open failure note', { failure: { reason: 'crashed', detail: 'timed out after 60m', at: 'x' } as never }, ['failure_note']],
    ['high risk', { intake: intake('critical') }, ['high_risk']],
    ['an outdated risk rating', { intake: intake('low', 'stale') }, ['risk_unknown']],
    ['no risk rating', { intake: null }, ['risk_unknown']],
    ['a claim about the base that a run disproves', { baseMark: { kind: 'claimed_passes', text: 'claimed, but passes on base 1234567', reason: null } }, ['claim_wrong']],
    ['a claim about the base without proof', { baseMark: { kind: 'claimed', text: 'claimed, not shown', reason: null } }, ['claim_unproven']],
    ['no criteria', { acceptanceCriteria: ' ' }, ['no_criteria']],
    ['criteria nobody has written yet', { acceptanceCriteria: 'To be defined by the description stage.' }, ['no_criteria']],
    ['criteria as plain text', { acceptanceCriteria: 'It should just work.' }, []],
  ])('%s', (_what, over, expected) => { expect(kinds(facts(over))).toEqual(expected); });

  it('names the missing setting', () => {
    expect(facts({ evidence: [], verifyCommand: null }).cards.find((c) => c.kind === 'tests_unknown')!.detail).toContain('no verify command');
  });

  it('makes one card of each must-fix finding and open decision; smaller ones are one line', () => {
    const r = facts({}, none, review([{ title: 'AC1 two claims win', detail: 'Both write.' }, { title: 'Slow', severity: 'warning' }]));
    expect(r.cards[0]).toMatchObject({ kind: 'must_fix', title: 'Must fix', detail: 'AC1 two claims win: Both write.' });
    expect(kinds(r)).toEqual(['must_fix', 'criterion_not_met']); // the title names AC1
    expect(line(r, 'AI review')).toBe('1 minor finding (codex)');
    expect(line(r, 'Criteria')).toBe('2, 1 with a concern');
  });

  it.each<[string, Partial<AiReviewSummary> | null, string]>([
    ['there is none', null, 'not finished'],
    ['it names no commit', { revision: { submissionId: 3, headSha: null } }, 'does not name'],
    ['it is unbound', { binding: 'legacy', revision: null }, 'does not name'],
    ['it is for an older submission', { verdict: 'pending', binding: 'superseded' }, 'older version'],
  ])('a review is no good news when %s', (_what, over, text) => {
    const r = facts({}, none, over && review([], over));
    expect(kinds(r)).toEqual(['no_ai_review']);
    expect(r.cards.find((c) => c.kind === 'no_ai_review')!.detail).toContain(text);
    expect(line(r, 'Criteria')).toBeUndefined();
  });

  it('still shows the findings of an unbound review, marked as unverified, but none of a replaced one', () => {
    const finding = [{ title: 'Race' }];
    const unbound = facts({}, none, review(finding, { binding: 'legacy', revision: null }));
    expect(kinds(unbound)).toEqual(['must_fix', 'no_ai_review']);
    expect(unbound.cards[0]!.detail).toContain('unverified');
    expect(kinds(facts({}, none, review(finding, { verdict: 'pending', binding: 'superseded' })))).toEqual(['no_ai_review']);
  });

  it('puts the worst first, with the areas of the change among them', () => {
    const big = changeAreas(['diff --git a/src/schema.ts b/src/schema.ts', '--- a/src/schema.ts', '+++ b/src/schema.ts', '@@ -9 +9 @@',
      "+db.exec('DELETE FROM task');", ...Array.from({ length: 401 }, () => '+x')].join('\n'));
    const r = facts({ evidence: [run('failed')], intake: intake('high') }, { ...big, undetermined: ['tool.exe'] }, review([{ title: 'Race' }]));
    expect(r.cards.map((c) => c.kind)).toEqual(['must_fix', 'tests_failed', 'deletes_data', 'high_risk', 'database', 'ci_unknown', 'big_change', 'undetermined']);
    expect(r.cards.find((c) => c.kind === 'deletes_data')!.detail).toContain("schema.ts: db.exec('DELETE FROM task');");
    expect(cardsPhrase(r.cards.slice(0, 2).concat(r.cards[0]!))).toBe('2 × must fix, tests failed');
  });

  it('names each criterion that is not met', () => {
    const r = facts({}, none, review([{ title: 'Two lines', criteria: ['AC2'] }, { title: 'Slow', severity: 'warning', criteria: ['AC1'] }]));
    expect(kinds(r)).toEqual(['must_fix', 'criterion_not_met']);
    expect(r.cards[1]).toMatchObject({ title: 'Criterion not met', detail: 'AC2: Logs — one line' });
    expect(line(r, 'Criteria')).toBe('2, 2 with a concern');
  });

  it('counts a run only when it was of exactly the submitted commit, and mentions an earlier failure', () => {
    const { exact: _, ...earlier } = { ...run('failed'), headSha: B };
    const r = facts({ evidence: [earlier] });
    expect(kinds(r)).toEqual(['tests_unknown']);
    expect(r.cards[0]).toMatchObject({ title: 'No test run on record for this commit' });
    expect(r.cards[0]!.detail).toContain('An earlier run failed: npm test (at bbbbbbb)');
    const { exact: __, ...dirty } = run('failed');
    expect(facts({ evidence: [dirty] }).cards[0]!.detail).toContain('An earlier run failed: npm test (not exactly this commit)');
    expect(kinds(facts({ evidence: [earlier, run('passed')] }))).toEqual([]);
    expect(kinds(facts({ evidence: [run('failed'), { ...earlier, at: '2031-01-01' }] }))).toEqual(['tests_failed']);
  });

  it('names no commit for a run during which the folder moved, except when Dagger read a copy', () => {
    const detail = (command: string) => {
      const verifications = [{ command, status: 'failed', submissionId: 3, validForRevision: false, headBefore: B, headAfter: A, cleanBefore: true, cleanAfter: true, finishedAt: 'x' }] as never;
      return facts({ evidence: verificationEvidence({ submission: { id: 3, headSha: A }, verifications, activity: [], delivery: null }) }).cards.find((c) => c.kind === 'tests_unknown')!.detail;
    };
    expect(detail('npm test')).toContain('An earlier run failed: npm test (not exactly this commit)');
    expect(detail('dagger call ci')).toContain('(at bbbbbbb)');
  });

  it('does not say that a review names no commit when only the branch moved', () => {
    const submission = { id: 3, headSha: A, freshness: 'stale', lastObservation: { headSha: B } } as never;
    const moved = facts({ submission }, none, review([{ title: 'Race' }], { verdict: 'pending', binding: 'stale' }));
    expect(kinds(moved)).toEqual(['branch_moved', 'must_fix']);
    expect(moved.cards[1]!.detail).toBe('Race');
    const other = facts({ submission }, none, review([], { verdict: 'pending', binding: 'stale', revision: { submissionId: 3, headSha: B } }));
    expect(kinds(other)).toEqual(['branch_moved', 'no_ai_review']);
  });

  it('stays within what both actions accept, however much a review says', () => {
    const items = Array.from({ length: 700 }, (_, i) => ({ title: `Finding ${i}` }));
    const r = facts({}, none, review(items));
    expect(r.cards.length).toBeLessThanOrEqual(100);
    expect(r.cards.find((c) => c.kind === 'more_findings')!.detail).toContain('650 more');
    expect(changedCards(r.cards.map((c) => c.id), facts({}, null, review(items)).cards)).toEqual([]);
  });

  it('leaves the change out when it was not asked for', () => { expect(line(facts({}, null), 'Areas')).toBeUndefined(); });
});

describe('what counts as the same card', () => {
  const ids = (r: ReturnType<typeof reviewCards>) => r.cards.map((c) => c.id);

  it('a newer time or another order changes nothing', () => {
    const at = (t: string) => facts({ evidence: [run('failed', t)], failure: { reason: 'crashed', detail: 'd', at: t } as never });
    expect(ids(at('2030-01-01'))).toEqual(ids(at('2031-01-01')));
    const now = facts({}, none, review([{ title: 'One' }, { title: 'Two' }])).cards;
    expect(changedCards(now.map((c) => c.id).reverse(), now)).toEqual([]);
  });

  it('another review with a finding at the same position does', () => {
    const shown = facts({}, none, review([{ title: 'Race' }]));
    const again = facts({}, none, review([{ title: 'Leak' }], { reviewId: 8 }));
    expect(changedCards(ids(shown), again.cards).map((c) => c.detail)).toEqual(['Leak']);
    const sameWords = facts({}, none, review([{ title: 'Race' }], { reviewId: 8 }));
    expect(changedCards(ids(shown), sameWords.cards)).toHaveLength(1);
  });

  it('another reason why the branch could not be checked does, another time or number does not', () => {
    const card = (error: string) => facts({ submission: { id: 3, headSha: A, freshness: 'unknown', lastObservation: { error } } as never }).cards.find((c) => c.kind === 'branch_unchecked')!.id;
    expect(card('origin timed out')).not.toBe(card('branch x is not on origin'));
    expect(card('HTTP 401')).not.toBe(card('HTTP 502'));
    expect(card('timed out after 1503 ms at 2030-01-01T10:00:00.123Z (request 9f3a7c21)')).toBe(card('timed out after 98 ms at 2031-02-03T11:22:33Z (request 1b2c3d4e5f)'));
  });

  it('a card that went away does not, a new one does', () => {
    const shown = facts({ intake: intake('high') });
    expect(changedCards(ids(shown), facts().cards)).toEqual([]);
    expect(changedCards(ids(facts()), shown.cards).map((c) => c.kind)).toEqual(['high_risk']);
  });
});

describe('CI before approval cards and card ids', () => {
  const ci = (over: Partial<NonNullable<CardFacts['submissionChecks']>> = {}): NonNullable<CardFacts['submissionChecks']> => ({
    submissionId: 3, commitSha: A, state: 'passed', suitesComplete: true,
    checks: [{ name: 'ci', outcome: 'success' }], error: null, ...over,
  });

  it('listed required checks passing removes tests_unknown and shows Tests: passed (CI)', () => {
    const r = facts({ evidence: [], verifyCommand: null, requiredChecks: ['ci'], submissionChecks: ci() });
    expect(r.cards).toEqual([]);
    expect(line(r, 'Tests')).toBe('passed (CI): ci');
  });

  it('none listed: shows CI: passed but keeps tests_unknown with No required checks listed', () => {
    const r = facts({ evidence: [], verifyCommand: null, requiredChecks: null, submissionChecks: ci({ checks: [{ name: 'build', outcome: 'success' }] }) });
    expect(r.cards.map((c) => c.kind)).toEqual(['tests_unknown']);
    expect(r.cards[0]!.detail).toContain('No required checks listed');
    expect(line(r, 'CI')).toBe('passed: build');
  });

  it('keeps tests_failed for a failed system run on this commit, whatever CI says', () => {
    const r = facts({ evidence: [run('failed')], requiredChecks: ['ci'], submissionChecks: ci() });
    expect(r.cards.map((c) => c.kind)).toEqual(['tests_failed']);
    expect(line(r, 'CI')).toBe('passed: ci');
  });

  it('emits ci_failed, ci_running, ci_unreadable and head_mismatch cards with names and plain reasons', () => {
    const failed = facts({ submissionChecks: ci({ state: 'failed', checks: [{ name: 'lint', outcome: 'failed' }, { name: 'test', outcome: 'failed' }] }) });
    expect(failed.cards.map((c) => c.kind)).toEqual(['ci_failed']);
    expect(failed.cards[0]!.detail).toContain('lint, test');

    const running = facts({ submissionChecks: ci({ state: 'running', suitesComplete: false, checks: [{ name: 'ci', outcome: 'running' }] }) });
    expect(running.cards.map((c) => c.kind)).toEqual(['ci_running']);
    expect(running.cards[0]!.detail).toContain('ci');

    const unreadable = facts({ submissionChecks: ci({ state: 'unreadable', suitesComplete: false, checks: [], error: 'GitHub rate limit reached; try again later.' }) });
    expect(unreadable.cards.map((c) => c.kind)).toEqual(['ci_unreadable']);
    expect(unreadable.cards[0]!.detail).toContain('rate limit');

    const mismatch = facts({ submissionChecks: ci({ commitSha: B, state: 'not_run', suitesComplete: false, checks: [] }) });
    expect(mismatch.cards.map((c) => c.kind)).toEqual(['ci_unknown']);
    expect(mismatch.cards[0]!.detail).toContain(B.slice(0, 7));
  });

  it('card id changes when state or failing names change, not when running turns into passed', () => {
    const running = facts({ evidence: [], requiredChecks: ['ci'], submissionChecks: ci({ state: 'running', suitesComplete: false, checks: [{ name: 'ci', outcome: 'running' }] }) });
    const passed = facts({ evidence: [], requiredChecks: ['ci'], submissionChecks: ci() });
    expect(changedCards(running.cards.map((c) => c.id), passed.cards)).toEqual([]);

    // Also when no required checks are listed: tests_unknown stays with "No required checks listed" and must not refuse approve
    const runningNoReq = facts({ evidence: [], requiredChecks: null, submissionChecks: ci({ state: 'running', suitesComplete: false, checks: [{ name: 'build', outcome: 'running' }] }) });
    const passedNoReq = facts({ evidence: [], requiredChecks: null, submissionChecks: ci({ checks: [{ name: 'build', outcome: 'success' }] }) });
    expect(changedCards(runningNoReq.cards.map((c) => c.id), passedNoReq.cards)).toEqual([]);

    // Running turning into failed MUST refuse approve
    const failed1 = facts({ evidence: [], requiredChecks: ['ci'], submissionChecks: ci({ state: 'failed', checks: [{ name: 'ci', outcome: 'failed' }] }) });
    expect(changedCards(running.cards.map((c) => c.id), failed1.cards).map((c) => c.kind)).toEqual(['ci_failed']);

    // Adding a second failing check changes the card id and MUST refuse approve
    const failed2 = facts({ evidence: [], requiredChecks: ['ci'], submissionChecks: ci({ state: 'failed', checks: [{ name: 'ci', outcome: 'failed' }, { name: 'lint', outcome: 'failed' }] }) });
    expect(changedCards(failed1.cards.map((c) => c.id), failed2.cards).map((c) => c.kind)).toEqual(['ci_failed']);
  });

  it('shows a stale CI card after 30 minutes without time in its id, while keeping stored failures', () => {
    const t1 = '2030-01-01T00:00:00.000Z';
    const t2 = '2030-01-01T00:05:00.000Z';
    const later = Date.parse('2030-01-01T01:00:00.000Z');
    const stale1 = facts({ evidence: [], requiredChecks: ['ci'], submissionChecks: ci({ checkedAt: t1 }), nowMs: later });
    const stale2 = facts({ evidence: [], requiredChecks: ['ci'], submissionChecks: ci({ checkedAt: t2 }), nowMs: later });
    expect(stale1.cards.map((c) => c.kind)).toEqual(['tests_unknown', 'ci_stale']);
    expect(stale1.cards[1]!.detail).toContain('CI: last read');
    expect(stale1.cards[1]!.detail).toContain('not since');
    expect(stale1.cards[1]!.id).toBe(stale2.cards[1]!.id); // id never carries the timestamp

    const staleFail = facts({ evidence: [], requiredChecks: ['ci'], submissionChecks: ci({ state: 'failed', checks: [{ name: 'ci', outcome: 'failed' }], checkedAt: t1 }), nowMs: later });
    expect(staleFail.cards.map((c) => c.kind)).toEqual(['ci_failed', 'tests_unknown']);
  });

  it('hands out changeText only for a current review naming the submitted head, without altering card ids', () => {
    const text = { before: 'Old way.', after: 'New way.', partial: true as const };
    const without = facts();
    const withText = facts({ changeText: text });
    expect(without.changeText).toBeNull();
    expect(withText.changeText).toEqual(text);
    expect(withText.cards).toEqual(without.cards);

    // Not handed out for stale (branch moved), superseded/pending, legacy, unverified, wrong head, or missing review
    expect(facts({ changeText: text }, none, null).changeText).toBeNull();
    expect(facts({ changeText: text }, none, review([], { binding: 'stale' })).changeText).toBeNull();
    expect(facts({ changeText: text }, none, review([], { verdict: 'pending', binding: 'superseded' })).changeText).toBeNull();
    expect(facts({ changeText: text }, none, review([], { binding: 'legacy', revision: null })).changeText).toBeNull();
    expect(facts({ changeText: text }, none, review([], { binding: 'unverified', revision: { submissionId: 3, headSha: null } })).changeText).toBeNull();
    expect(facts({ changeText: text }, none, review([], { revision: { submissionId: 3, headSha: B } })).changeText).toBeNull();
  });

  it('hands out reviewBrief only for a current review naming this submission and head', () => {
    const items = [{ title: 'Race', severity: 'error' as const }, { title: 'Note', severity: 'info' as const }];
    const cur = facts({}, none, review(items));
    expect(cur.reviewBrief?.issues.map((i) => i.title)).toEqual(['Race', 'Note']);

    expect(facts({}, none, null).reviewBrief).toBeNull();
    expect(facts({}, none, review(items, { binding: 'stale' })).reviewBrief).toBeNull();
    expect(facts({}, none, review(items, { verdict: 'pending', binding: 'superseded' })).reviewBrief).toBeNull();
    expect(facts({}, none, review(items, { binding: 'legacy', revision: null })).reviewBrief).toBeNull();
    expect(facts({}, none, review(items, { binding: 'unverified', revision: { submissionId: 3, headSha: null } })).reviewBrief).toBeNull();
    expect(facts({}, none, review(items, { revision: { submissionId: 3, headSha: B } })).reviewBrief).toBeNull();
    expect(facts({}, none, review(items, { revision: { submissionId: 2, headSha: A } })).reviewBrief).toBeNull();
  });
});
