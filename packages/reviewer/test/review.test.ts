import { describe, it, expect } from 'vitest';
import type { TaskDetail } from '@agentfactory/core';
import { buildReviewPrompt, truncateDiff, ensureMarker, buildFeedbackEvalPrompt, ensureFeedbackEvalMarker } from '../src/review.js';

/** A minimal TaskDetail for prompt-builder tests. */
function detail(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: 1,
    key: 'AF-1',
    title: 'The title',
    spec: 'the spec',
    acceptanceCriteria: 'the acceptance criteria',
    status: 'in_review',
    stage: 'implementation',
    resultSummary: 'did it',
    seq: 1,
    workspace: 'ws',
    claimedBy: null,
    claimedAt: null,
    archivedAt: null,
    aiReview: null,
    createdAt: 't',
    updatedAt: 't',
    activity: [
      {
        id: 1, taskId: 1, type: 'result', actor: 'agent', fromStatus: null, toStatus: null,
        body: 'the implementer summary', createdAt: 't', actorUserId: null, actorName: null,
      },
    ],
    links: [],
    attachments: [],
    repoPath: '/repo',
    branch: 'feature/x',
    plan: null,
    metrics: {
      queueMin: 0, workMin: 0, reviewMin: 0, blockedMin: 0, rounds: 0, reopened: false,
      claimCount: 0, doneAt: null, model: null, tokensIn: null, tokensOut: null, costUsd: null,
    },
    ...over,
  };
}

describe('buildReviewPrompt', () => {
  it('description: compares the rewrite with the saved original request and criteria', () => {
    const p = buildReviewPrompt({ task: detail({ stage: 'description',
      originalSpec: 'Preserve offline access', originalAcceptanceCriteria: 'Works without a network',
    }), engine: 'codex' });
    expect(p).toContain('=== ORIGINAL REQUEST');
    expect(p).toContain('Preserve offline access');
    expect(p).toContain('Works without a network');
    expect(p).toContain('the spec');
    expect(p).toContain('the acceptance criteria');
  });

  it('description: explicitly marks missing originals instead of substituting the rewrite', () => {
    const p = buildReviewPrompt({ task: detail({ stage: 'description',
      originalSpec: null, originalAcceptanceCriteria: null,
    }), engine: 'codex' });
    expect(p).toContain('(original request not recorded)');
    expect(p).toContain('(original acceptance criteria not recorded)');
  });

  it('description: preserves an intentionally empty original without treating it as missing', () => {
    const p = buildReviewPrompt({ task: detail({ stage: 'description',
      originalSpec: '', originalAcceptanceCriteria: '',
    }), engine: 'codex' });
    expect(p).toContain('=== ORIGINAL REQUEST');
    expect(p).not.toContain('(original request not recorded)');
    expect(p).not.toContain('(original acceptance criteria not recorded)');
  });

  it('implementation: supplies the approved plan for checking material deviations', () => {
    const p = buildReviewPrompt({ task: detail({ plan: 'Migrate existing records before adding the constraint' }),
      engine: 'codex', branch: 'feature/x', diff: { baseRef: 'main', diff: 'D', commits: 1 } });
    expect(p).toContain('=== APPROVED IMPLEMENTATION PLAN ===');
    expect(p).toContain('Migrate existing records before adding the constraint');
    expect(p).toContain('justified improvements');
  });

  it('implementation: permits direct implementation tasks with no approved plan', () => {
    const p = buildReviewPrompt({ task: detail({ plan: null }), engine: 'codex',
      branch: 'feature/x', diff: { baseRef: 'main', diff: 'D', commits: 1 } });
    expect(p).toContain('(no approved plan recorded; review against the spec and acceptance criteria)');
  });

  it('plan: identifies the repository and requires read-only inspection', () => {
    const p = buildReviewPrompt({ task: detail({ stage: 'plan', repoPath: '/target/repository' }), engine: 'claude' });
    expect(p).toContain('/target/repository');
    expect(p).toContain('Inspect the relevant files read-only');
  });

  it('implementation: includes the diff, branch line, result summary, and the contract', () => {
    const p = buildReviewPrompt({
      task: detail(),
      engine: 'codex',
      branch: 'feature/x',
      diff: { baseRef: 'main', diff: 'THE-DIFF-BODY', commits: 3 },
    });
    expect(p).toContain('=== DIFF ===');
    expect(p).toContain('THE-DIFF-BODY');
    expect(p).toContain('feature/x (3 commit(s) vs main)');
    expect(p).toContain('the implementer summary');
    expect(p).toContain('ai-review/v1 - <N> findings (codex)');
  });

  it('implementation: lists the criteria by id for findings to cite, with the general text as "Also required"', () => {
    const diff = { baseRef: 'main', diff: 'D', commits: 1 };
    const p = buildReviewPrompt({ task: detail({ acceptanceCriteria: 'Done when:\n1. Race — one claim wins\n2. Logs — one line per claim\n\nEach item has a test.' }), engine: 'codex', branch: 'feature/x', diff });
    expect(p).toContain('=== ACCEPTANCE CRITERIA (cite these ids in each finding\'s "criteria") ===\nAC1. Race — one claim wins\nAC2. Logs — one line per claim\nAlso required: Done when:\n\nEach item has a test.');
    // the contract asks for the links and keeps the problem apart from the remedy
    expect(p).toContain('"criteria": ["AC<n>", ...]');
    expect(p).toContain('"fix": "<the change that resolves it>"');
    expect(p).toContain('"detail": "<what is wrong and why it matters>"');
    // criteria with no list are one criterion, AC1
    expect(buildReviewPrompt({ task: detail(), engine: 'codex', branch: 'feature/x', diff })).toContain('\nAC1. the acceptance criteria\n');
  });

  it('asks for change before/after only on code implementation reviews, not spec, plan, pr-review, or feedback-eval', () => {
    const diff = { baseRef: 'main', diff: 'D', commits: 1 };
    const impl = buildReviewPrompt({ task: detail({ stage: 'implementation', kind: 'code' }), engine: 'codex', branch: 'feature/x', diff });
    expect(impl).toContain('"change": { "before":');
    expect(impl).toContain('at most 200 characters each');
    expect(impl).toContain('omit "change" rather than guessing');

    const spec = buildReviewPrompt({ task: detail({ stage: 'description', kind: 'code' }), engine: 'codex' });
    const plan = buildReviewPrompt({ task: detail({ stage: 'plan', kind: 'code' }), engine: 'codex' });
    const pr = buildReviewPrompt({ task: detail({ stage: 'implementation', kind: 'pr-review' }), engine: 'codex', branch: 'feature/x', diff });
    const fb = buildFeedbackEvalPrompt({ task: detail({ stage: 'implementation', kind: 'code' }), engine: 'codex', feedback: 'note', branch: 'feature/x', diff });
    for (const p of [spec, plan, pr, fb]) expect(p).not.toContain('"change":');
  });

  it('description: the criteria are the deliverable, shown as written, not as ids', () => {
    const p = buildReviewPrompt({ task: detail({ stage: 'description', acceptanceCriteria: '1. Race — one claim wins' }), engine: 'codex' });
    expect(p).toContain('=== ACCEPTANCE CRITERIA (the deliverable under review) ===\n1. Race — one claim wins');
    expect(p).not.toContain('AC1.');
  });

  it('implementation: throws without a branch + diff', () => {
    expect(() => buildReviewPrompt({ task: detail(), engine: 'codex' })).toThrow();
  });

  it('description: reviews spec + AC as the deliverable, no diff, mentions auto-advance', () => {
    const p = buildReviewPrompt({ task: detail({ stage: 'description' }), engine: 'codex' });
    expect(p).toContain('FEATURE DESCRIPTION');
    expect(p).toMatch(/more than 8 acceptance criteria/i);
    expect(p).toMatch(/do not ask for more criteria/i);
    expect(p).toContain('=== SPEC (the deliverable under review) ===');
    expect(p).not.toContain('=== DIFF ===');
    expect(p).toContain('advances to its next stage automatically unless you report an `error`');
  });

  it('plan: reviews the plan body, interpolates the engine into the contract', () => {
    const p = buildReviewPrompt({ task: detail({ stage: 'plan', plan: 'PLAN-BODY' }), engine: 'claude' });
    expect(p).toContain('IMPLEMENTATION PLAN');
    expect(p).toContain('PLAN-BODY');
    expect(p).toContain('"reviewer": "claude"');
  });

  it('includes the workspace policy when set, on both implementation and doc reviews', () => {
    const impl = buildReviewPrompt({
      task: detail({ policy: 'No new dependencies without a note.' }),
      engine: 'codex', branch: 'feature/x', diff: { baseRef: 'main', diff: 'D', commits: 1 },
    });
    expect(impl).toContain('=== WORKSPACE POLICY');
    expect(impl).toContain('No new dependencies without a note.');

    const doc = buildReviewPrompt({ task: detail({ stage: 'plan', plan: 'P', policy: 'House rule X' }), engine: 'codex' });
    expect(doc).toContain('House rule X');
  });

  it('omits the policy section when no policy is set', () => {
    const p = buildReviewPrompt({
      task: detail(), engine: 'codex', branch: 'feature/x', diff: { baseRef: 'main', diff: 'D', commits: 1 },
    });
    expect(p).not.toContain('WORKSPACE POLICY');
  });
});

describe('buildReviewPrompt evidence', () => {
  const impl = (evidence: TaskDetail['evidence']) => buildReviewPrompt({
    task: detail(evidence === undefined ? {} : { evidence }), engine: 'codex', branch: 'feature/x',
    diff: { baseRef: 'main', diff: 'D', commits: 1 },
  });

  it('lists one labelled line per evidence item', () => {
    const p = impl([
      { source: 'runner', state: 'passed', headSha: 'abc1234def5678', at: 't', label: 'npm test' },
      { source: 'reported', state: 'unverified', headSha: null, at: 't', label: 'all green' },
      { source: 'provider', state: 'passed', headSha: 'abc1234def5678', at: 't', label: 'build' },
    ]);
    const lines = p.split('\n');
    expect(lines).toContain('Runner · passed · abc1234');
    expect(lines).toContain('Reported · unverified');
    expect(lines).toContain('Provider · passed · build');
  });

  it('says what is shown about the base, beside the end of both logs', () => {
    const prompt = (baseMark: TaskDetail['baseMark']) => buildReviewPrompt({
      task: detail({ evidence: [], baseMark: baseMark ?? null }), engine: 'codex', branch: 'feature/x',
      diff: { baseRef: 'main', diff: 'D', commits: 1 },
    });
    const shown = prompt({ kind: 'fails', text: 'shown: fails on base bbbbbbb too', reason: null, runLog: 'BRANCH-END', baseLog: 'BASE-END' });
    expect(shown).toContain('shown: fails on base bbbbbbb too');
    expect(shown.indexOf('BRANCH-END')).toBeLessThan(shown.indexOf('BASE-END'));
    const claimed = prompt({ kind: 'claimed', text: 'claimed, not shown', reason: 'missing: dist/' });
    expect(claimed).toContain('claimed, not shown (missing: dist/)');
    expect(claimed).not.toContain('end of the log');
    expect(prompt(null)).not.toContain('older than the change');
  });

  it('says so when no evidence is recorded', () => {
    expect(impl([]).split('\n')).toContain('Evidence: none recorded');
  });

  it('marks reported evidence as a claim and stale evidence as an older commit', () => {
    const p = impl([]);
    expect(p).toContain("Reported evidence is the worker's claim, not proof.");
    expect(p).toContain('Stale evidence covers an older commit');
  });

  it('falls back to the label for a runner item without a commit', () => {
    const p = impl([{ source: 'runner', state: 'errored', headSha: null, at: 't', label: 'npm test' }]);
    expect(p.split('\n')).toContain('Runner · errored · npm test');
  });
});

describe('truncateDiff', () => {
  it('truncates past the limit and flags the cut', () => {
    const out = truncateDiff('x'.repeat(100), 10);
    expect(out.startsWith('xxxxxxxxxx')).toBe(true);
    expect(out).toContain('diff truncated at 10 chars');
  });

  it('leaves a short diff, and a 0 limit, untouched', () => {
    expect(truncateDiff('short', 10)).toBe('short');
    expect(truncateDiff('anything', 0)).toBe('anything');
  });
});

describe('ensureMarker', () => {
  it('leaves a properly-marked body unchanged (trimmed)', () => {
    const body = 'ai-review/v1 - clean (codex)\nsummary\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```';
    expect(ensureMarker(`  ${body}  `, 'codex')).toBe(body);
  });

  it('prepends a marker with the right count when the engine omits it', () => {
    const raw = 'I reviewed it.\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"title":"bug"}]}\n```';
    const out = ensureMarker(raw, 'codex');
    expect(out.startsWith('ai-review/v1 - 1 findings (codex)')).toBe(true);
    expect(out).toContain('I reviewed it.');
  });
});

describe('buildFeedbackEvalPrompt', () => {
  const diff = { branch: 'feature/x', baseRef: 'origin/main', diff: 'diff --git a b\n+risky code', commits: 1 };
  it('includes the PR comment, the diff, configured evaluator instructions, and the feedback-eval contract', () => {
    const p = buildFeedbackEvalPrompt({
      task: detail(), engine: 'codex', feedback: 'this null check is missing', branch: 'feature/x', diff,
      systemPrompt: 'weigh test coverage heavily',
    });
    expect(p).toContain('this null check is missing');
    expect(p).toContain('risky code');
    expect(p).toContain('EVALUATOR INSTRUCTIONS');
    expect(p).toContain('weigh test coverage heavily');
    expect(p).toContain('feedback-eval/v1 - <disposition>');
  });
});

describe('ensureFeedbackEvalMarker', () => {
  it('leaves a marked body; prepends the marker when absent', () => {
    expect(ensureFeedbackEvalMarker('  feedback-eval/v1 - warranted\nok  ')).toBe('feedback-eval/v1 - warranted\nok');
    expect(ensureFeedbackEvalMarker('```json\n{"disposition":"partial"}\n```').startsWith('feedback-eval/v1\n')).toBe(true);
  });
});
