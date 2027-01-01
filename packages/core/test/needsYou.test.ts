import { describe, it, expect } from 'vitest';
import { isReviewReady, needsSetup, needsYou, REVIEW_WAIT_MS } from '../src/index.js';
import type { AiReviewSummary, FailureSummary, Task } from '../src/types.js';

const NOW = Date.parse('2030-01-01T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

function task(key: string, over: Partial<Task> = {}): Task {
  return {
    id: 1, key, title: key, status: 'queued', stage: 'implementation', kind: 'code', spec: 's', acceptanceCriteria: 'a',
    resultSummary: null, seq: 1, workspace: 'default', claimedBy: null, claimedAt: null, archivedAt: null,
    aiReview: null, failure: null, delivery: null, unmetDependencyCount: 0,
    createdAt: ago(600), updatedAt: ago(5), ...over,
  } as Task;
}

const failure = (detail: string, over: Partial<FailureSummary> = {}): FailureSummary => ({
  reason: 'crashed', detail, source: 'dispatcher', attempt: 3, maxAttempts: 3, skipListed: true, at: ago(10), ...over,
});

const review = (verdict: AiReviewSummary['verdict'], binding: AiReviewSummary['binding'] = 'current'): AiReviewSummary => ({
  verdict, findings: verdict === 'findings' ? 1 : 0, reviewer: 'codex', items: [], binding,
});

describe('needsSetup', () => {
  it('flags a missing program at the start of the detail as setup', () => {
    expect(needsSetup({ failure: failure('could not start codex: ENOENT') })).toBe(true);
    expect(needsSetup({ failure: failure('could not start claude: ENOENT') })).toBe(true);
    expect(needsSetup({ failure: failure('could not start antigravity: ENOENT') })).toBe(true);
  });

  it('does not flag host shortages or ENOENT elsewhere in the detail as setup', () => {
    expect(needsSetup({ failure: failure('could not start codex: EMFILE') })).toBe(false);
    expect(needsSetup({ failure: failure('could not start codex: ENOMEM') })).toBe(false);
    expect(needsSetup({ failure: failure('tests failed: ENOENT no such file or directory') })).toBe(false);
    expect(needsSetup({ failure: failure('wrapper failed: could not start codex: ENOENT') })).toBe(false);
    expect(needsSetup({ failure: failure('could not start codex: ENOENT2') })).toBe(false);
  });

  it('reports ENOENT start failure as setup in needsYou and EMFILE/test ENOENT as attempts', () => {
    const items = needsYou([
      task('AF-1', { failure: failure('could not start codex: ENOENT') }),
      task('AF-2', { failure: failure('could not start codex: EMFILE') }),
      task('AF-3', { failure: failure('tests failed: ENOENT missing fixture') }),
    ], NOW);
    expect(items.map((n) => `${n.task.key}:${n.kind}`)).toEqual(['AF-2:attempts', 'AF-3:attempts', 'AF-1:setup']);
  });
});

describe('isReviewReady', () => {
  it('matches the board review rule with default and custom waiting times', () => {
    expect(isReviewReady(task('AF-1', { status: 'in_review', aiReview: null, updatedAt: ago(5) }), NOW)).toBe(false);
    expect(isReviewReady(task('AF-1', { status: 'in_review', aiReview: null, updatedAt: ago(30) }), NOW)).toBe(true);
    expect(isReviewReady(task('AF-1', { status: 'in_review', aiReview: null, updatedAt: ago(10) }), NOW, 5 * 60_000)).toBe(true);
    expect(isReviewReady(task('AF-1', { status: 'in_review', aiReview: review('clean'), updatedAt: ago(1) }), NOW, REVIEW_WAIT_MS)).toBe(true);
    expect(isReviewReady(task('AF-1', { status: 'in_review', aiReview: review('pending', 'stale'), updatedAt: ago(1) }), NOW)).toBe(false);
    expect(isReviewReady(task('AF-1', { status: 'in_review', aiReview: review('pending', 'unverified'), updatedAt: ago(1) }), NOW)).toBe(true);
    expect(isReviewReady(task('AF-1', { status: 'in_review', kind: 'pr-review', aiReview: null, updatedAt: ago(1) }), NOW)).toBe(true);
    expect(isReviewReady(task('AF-1', { status: 'in_review', stage: 'plan', aiReview: review('clean'), updatedAt: ago(1) }), NOW)).toBe(false);
    expect(isReviewReady(task('AF-1', { status: 'in_review', stage: 'plan', aiReview: review('findings'), updatedAt: ago(1) }), NOW)).toBe(true);
    expect(isReviewReady(task('AF-1', { status: 'in_review', stage: 'plan', aiReview: review('disputed'), updatedAt: ago(1) }), NOW)).toBe(true);
    expect(isReviewReady(task('AF-1', { status: 'in_review', archivedAt: ago(1), aiReview: review('clean') }), NOW)).toBe(false);
    expect(isReviewReady(task('AF-1', { status: 'queued', aiReview: review('clean') }), NOW)).toBe(false);
  });
});
