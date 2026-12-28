/**
 * What a person should look at before deciding on an implementation: one card per reason, worst
 * first, and one line for everything that is fine. Pure and derived at read time from the task and
 * from what its diff touches. A fact that is missing is a card too: not known is not fine.
 */
import { createHash } from 'node:crypto';
import type { TaskDetail } from './types.js';
import type { AreaKind, ChangeAreas } from './changeAreas.js';
import { parseAcceptanceCriteria, PLACEHOLDER_ACCEPTANCE_CRITERIA } from './acceptanceCriteria.js';

export type CardFacts = Pick<TaskDetail, 'submission' | 'aiReview' | 'reviewBrief' | 'evidence' | 'baseMark' | 'failure' | 'intake' | 'verifyCommand' | 'acceptanceCriteria'>;

/** Every kind with its title, in the order in which the cards are shown. */
const TITLES = {
  branch_moved: 'The branch moved', must_fix: 'Must fix', criterion_not_met: 'Criterion not met', decision: 'Open decision', more_findings: 'More findings', tests_failed: 'Tests failed', failure_note: 'A run failed',
  deletes_data: 'Deletes data', safeguard: 'A safeguard was taken away', high_risk: 'High risk', database: 'Database', security: 'Sign-in or security', safeguard_changed: 'A safeguard was changed',
  claim_wrong: 'Claimed, but passes on base', claim_unproven: 'Claimed, not shown', no_ai_review: 'No AI review of this commit',
  no_criteria: 'No list of criteria to check', tests_unknown: 'No test run on record for this commit', ci_unknown: 'CI: not run yet', risk_unknown: 'Risk: not assessed',
  branch_unchecked: 'Could not check whether the branch moved', big_change: 'Big change', undetermined: 'Could not be determined',
} as const;
export type CardKind = keyof typeof TITLES;
const ORDER = Object.keys(TITLES) as CardKind[];
const BIG_CHANGE = 400;
const MAX_FINDINGS = 50; // the rest is one card, so the ids of a look always fit into a decision

/** What a reason says without the times, durations and long numbers that differ each time. */
const lasting = (reason: string) => reason.replace(/\d{4}-\d\d-\d\d(?:[T ][\d:.]+Z?)?|\d+(?:\.\d+)? ?(?:ms|s|seconds?|minutes?)\b|\b(?=[a-f]*\d)[0-9a-f]{7,}\b|\d{4,}/g, '#');

/** `id` stands for the card's facts: the same id means there is nothing new to read. It starts with
 *  `diff-` when the fact comes from the diff and not from the board's records. */
export interface ReviewCard { kind: CardKind; id: string; title: string; detail: string }
export interface ReviewLine { label: string; text: string }
export interface ReviewLook { cards: ReviewCard[]; lines: ReviewLine[]; submission: { id: number; headSha: string | null } | null }

/** `areas` null = the change was not looked at, so nothing is said about it. */
export function reviewCards(t: CardFacts, areas: ChangeAreas | null): ReviewLook {
  const cards: ReviewCard[] = [];
  const lines: ReviewLine[] = [];
  // no times, tickets or positions in the facts: they change without anything new to read
  let from = '';
  const card = (kind: CardKind, detail: string, ...facts: unknown[]) => cards.push({
    kind, title: TITLES[kind], detail, id: from + createHash('sha256').update(JSON.stringify([kind, ...(facts.length ? facts : [detail])])).digest('hex').slice(0, 16),
  });
  const line = (label: string, text: string) => lines.push({ label, text });

  const { submission: sub, aiReview: review, reviewBrief: brief } = t;
  const observed = sub?.lastObservation;
  if (sub?.freshness === 'stale') card('branch_moved', `It is at ${observed?.headSha?.slice(0, 7) ?? 'another commit'} now, not at the commit that was handed in.`, observed?.headSha);
  else if (sub?.freshness !== 'current') card('branch_unchecked', observed?.error ?? 'No commit is recorded for this submission.', lasting(observed?.error ?? ''));

  // Good news only from a review that names exactly the submitted commit; "current" also holds without one.
  // A branch that moved makes such a review stale, but it is still the review of that commit.
  const names = !!sub?.headSha && review?.revision?.headSha === sub.headSha
    && (review.binding === 'current' ? review.verdict !== 'pending' : review.binding === 'stale' && review.revision.submissionId === sub.id);
  const replaced = review?.verdict === 'pending' && review.binding !== 'stale' && review.binding !== 'unverified';
  const by = brief?.reviewers.length ? ` (${brief.reviewers.join(', ')})` : '';
  if (!names) card('no_ai_review', !review ? 'The AI review is not finished.' : replaced ? 'The AI review is for an older version.' : 'The AI review does not name the commit that was handed in.', review?.reviewId ?? null);
  if (brief && !replaced) {
    const mark = names ? '' : '(unverified) ';
    const open: Array<Parameters<typeof card>> = [
      ...brief.criteria.filter((c) => c.status === 'not_met').map((c): Parameters<typeof card> => ['criterion_not_met', `${mark}${c.id}: ${c.text}`, review!.reviewId, c.id, c.text]),
      ...brief.issues.filter((i) => i.group === 'must' || i.group === 'call').map((i): Parameters<typeof card> =>
        [i.group === 'must' ? 'must_fix' : 'decision', `${mark}${i.title}${i.problem ? `: ${i.problem}` : ''}`, review!.reviewId, i.id, i.title, i.problem])];
    for (const c of open.slice(0, MAX_FINDINGS)) card(...c);
    if (open.length > MAX_FINDINGS) card('more_findings', `${open.length - MAX_FINDINGS} more, all of them in the AI review.`, review!.reviewId, open.length);
    const minor = brief.counts.should + brief.counts.fyi;
    if (names) line('AI review', `${minor ? `${minor} minor finding${minor === 1 ? '' : 's'}` : brief.issues.length ? 'no minor findings' : 'no findings'}${by}`);
  }
  if (t.acceptanceCriteria.trim() === PLACEHOLDER_ACCEPTANCE_CRITERIA || parseAcceptanceCriteria(t.acceptanceCriteria).items.length === 0)
    card('no_criteria', 'This task has no acceptance criteria, so a review without findings says nothing about them.');
  else if (names && brief) {
    const concerns = brief.criteria.filter((c) => c.status !== 'clear').length;
    line('Criteria', `${brief.criteria.length}, ${concerns ? `${concerns} with a concern` : 'no concern raised'}`);
  }

  const runs = (t.evidence ?? []).filter((e) => e.source === 'runner' && e.state !== 'stale');
  const run = runs.filter((e) => e.exact).at(-1);
  if (run?.state === 'passed') line('Tests', `passed (system): ${run.label}`);
  else if (run) card('tests_failed', `${run.label}: ${run.state.replace('_', ' ')}${t.baseMark ? ` (${t.baseMark.text})` : ''}`);
  else {
    const earlier = runs.at(-1); // a failure that came with the submission, but not of its exact commit
    card('tests_unknown', (t.verifyCommand ? 'The system has no run of the verify command on exactly this commit.' : 'This workspace has no verify command, so the system never runs the tests.')
      + (earlier ? ` An earlier run ${earlier.state.replace('_', ' ')}: ${earlier.label} (${earlier.headSha && earlier.headSha !== sub?.headSha ? `at ${earlier.headSha.slice(0, 7)}` : 'not exactly this commit'})` : ''));
  }
  if (t.failure) card('failure_note', t.failure.detail ?? t.failure.reason);
  if (t.baseMark?.kind === 'claimed_passes') card('claim_wrong', t.baseMark.text);
  if (t.baseMark?.kind === 'claimed') card('claim_unproven', t.baseMark.text);
  card('ci_unknown', 'The board does not know a CI result for this commit before the approval.');

  const risk = t.intake?.state === 'current' && t.intake.assessment.status === 'assessed' ? t.intake.assessment.decisions.risk.value : null;
  if (risk === 'high' || risk === 'critical') card('high_risk', `Rated ${risk} from the text of the task.`);
  else if (risk) line('Risk', risk);
  else card('risk_unknown', t.intake ? 'The rating is outdated or could not be made.' : 'Task Intelligence has not rated this task.');

  if (areas) {
    from = FROM_DIFF;
    const what: Record<AreaKind, string> = { deletes_data: 'place', safeguard: 'removed line', safeguard_changed: 'changed line', database: 'place', security: 'place' };
    for (const a of areas.areas) card(a.kind, [`${a.count} ${what[a.kind]}${a.count === 1 ? '' : 's'}${a.strong ? ', where data is also deleted or updated' : ''}`,
      ...a.places.map((p) => (p.line === null ? p.path : `${p.path}: ${p.line}`))].join('\n'));
    if (areas.size > BIG_CHANGE) card('big_change', `${areas.size} lines in ${areas.fileCount} files, without tests and generated files.`);
    else if (areas.fileCount) line('Size', `${areas.size} lines, ${areas.fileCount} file${areas.fileCount === 1 ? '' : 's'}`);
    if (areas.undetermined.length) card('undetermined', areas.undetermined.join('\n'));
    if (!areas.areas.length && !areas.undetermined.length) line('Areas', 'No matching patterns found');
  }
  return { cards: cards.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)), lines, submission: sub ? { id: sub.id, headSha: sub.headSha } : null };
}

const FROM_DIFF = 'diff-';
/** Do the cards from the board's records differ from the ones shown, in either direction? */
export function recordsDiffer(shown: readonly string[], now: readonly ReviewCard[]): boolean {
  const ofRecords = (ids: readonly string[]) => [...new Set(ids.filter((id) => !id.startsWith(FROM_DIFF)))].sort().join();
  return ofRecords(shown) !== ofRecords(now.map((c) => c.id));
}

/** The present cards a person has not seen. One that went away is no news to decide on. */
export function changedCards(shown: readonly string[], now: readonly ReviewCard[]): ReviewCard[] {
  return now.filter((c) => !shown.includes(c.id));
}

/** "2 × must fix, high risk" for the activity log: the kinds only, never what a finding says. */
export function cardsPhrase(cards: readonly ReviewCard[]): string {
  return ORDER.flatMap((kind) => {
    const n = cards.filter((c) => c.kind === kind).length;
    return n === 0 ? [] : [`${n > 1 ? `${n} × ` : ''}${TITLES[kind].replace(/^[A-Z](?=[a-z ])/, (c) => c.toLowerCase())}`];
  }).join(', ');
}
