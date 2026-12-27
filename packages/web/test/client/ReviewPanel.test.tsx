import { useLayoutEffect } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { buildReviewBrief, formatReviewRevision, parseAiReviewComment, summarizeAiReview, type ReviewBinding } from '@agentfactory/core';
import { ReviewPanel } from '../../client/src/components/ReviewPanel.js';
import type { TaskDetailView } from '../../client/src/types.js';
import { af146Brief, af146Review, AF146_CRITERIA, v1Brief } from './fixtures/reviewBrief.js';

vi.mock('../../client/src/api.js', () => ({ api: { getDiff: vi.fn() } }));
async function getDiffMock() {
  const mod = await import('../../client/src/api.js');
  return (mod.api as unknown as { getDiff: ReturnType<typeof vi.fn> }).getDiff;
}

const DIFF = [
  'diff --git a/packages/dispatcher/src/dispatcher.ts b/packages/dispatcher/src/dispatcher.ts',
  '--- a/packages/dispatcher/src/dispatcher.ts',
  '+++ b/packages/dispatcher/src/dispatcher.ts',
  '@@ -250,4 +250,5 @@ export class Dispatcher {',
  '   enforceTimeouts(now: number) {',
  '     for (const s of this.sessions) {',
  '+      const age = now - s.startedAtMs;',
  '       if (age > this.max) s.kill();',
  '     }',
  '',
].join('\n');

function task(over: Partial<TaskDetailView> = {}): TaskDetailView {
  const brief = af146Brief({ links: true });
  return {
    id: 146, key: 'AF-146', title: 'Bind executions', spec: 's', acceptanceCriteria: AF146_CRITERIA,
    status: 'in_review', stage: 'implementation', kind: 'code', resultSummary: 'done', seq: 1, workspace: 'agentfactory',
    unmetDependencyCount: 0, claimedBy: null, claimedAt: null, archivedAt: null,
    aiReview: af146Review({ links: true }), reviewBrief: brief, failure: null, delivery: null,
    createdAt: 't', updatedAt: 'u1', activity: [], links: [{ id: 1, taskId: 146, kind: 'branch', label: 'feature/AF-146-x', url: 'u' }],
    attachments: [], dependencies: [], dependents: [], repoPath: '.', branch: 'feature/AF-146-x', plan: null,
    originalSpec: null, originalAcceptanceCriteria: null, policy: null, verifyCommand: null, hasVisualization: false, visualizationGeneratedAt: null,
    metrics: { queueMin: 0, workMin: 0, reviewMin: 0, blockedMin: 0, deliveringMin: 0, rounds: 0, reopened: false, claimCount: 0, doneAt: null, model: null, tokensIn: null, tokensOut: null, costUsd: null },
    criteriaClaims: [{ id: 'AC6', claim: 'Heartbeats keep a session alive; liveness.test.ts advances the clock.' }],
    ...over,
  };
}

function renderPanel(over: Partial<TaskDetailView> = {}, props: Partial<Parameters<typeof ReviewPanel>[0]> = {}) {
  const onApprove = vi.fn().mockResolvedValue(undefined);
  const onRequestChanges = vi.fn().mockResolvedValue(undefined);
  const onOpenChanges = vi.fn();
  render(<ReviewPanel task={task(over)} willDeliver onApprove={onApprove} onRequestChanges={onRequestChanges} onOpenChanges={onOpenChanges} {...props} />);
  return { onApprove, onRequestChanges, onOpenChanges, user: userEvent.setup() };
}
const row = (id: string) => screen.getByRole('button', { name: new RegExp(`^${id} [^:]*: `) });
const decision = (id: string) => screen.getByRole('radiogroup', { name: `Decision for ${id}` });
const checked = (id: string) => within(decision(id)).queryAllByRole('radio').find((r) => (r as HTMLInputElement).checked)?.getAttribute('value') ?? null;

beforeEach(async () => { (await getDiffMock()).mockReset().mockResolvedValue({ branch: 'feature/AF-146-x', baseRef: 'main', diff: DIFF, commits: 1 }); });

describe('ReviewPanel — verdict card', () => {
  it('states the verdict, the groups and where the review came from', () => {
    renderPanel();
    expect(screen.getByRole('heading', { name: 'Changes needed' })).toBeInTheDocument();
    expect(screen.getByText(/^2 must-fix issues: AC4 Race and AC6 Liveness aren't met\./)).toBeInTheDocument();
    const pills = screen.getByRole('group', { name: 'Filter issues by group' });
    expect(within(pills).getAllByRole('button').map((b) => b.textContent)).toEqual(['2Must fix', '3Your call', '2Should fix']);
    expect(screen.getByLabelText('Review details').textContent).toBe('Claude + Codex · commit 4699e45 · 2 duplicates merged · 0 rejected');
    expect(screen.getByRole('button', { name: 'Request changes (4)' })).toHaveClass('af-btn-primary');
  });

  it('lists each blocking issue by name, must-fix first, and repeats nothing the sentence says', () => {
    renderPanel();
    const brief = task().reviewBrief!;
    const blocking = [...brief.issues.filter((i) => i.group === 'must'), ...brief.issues.filter((i) => i.group === 'call')];
    const items = within(screen.getByRole('list', { name: 'Blocking issues' })).getAllByRole('listitem');
    expect(items.map((li) => li.querySelector('.id')?.textContent)).toEqual(blocking.map((i) => i.id));
    expect(items[0]!.textContent).toContain(blocking[0]!.title);
    // the counts and unmet criteria live in the sentence only
    expect(screen.queryByLabelText('Concerns')).toBeNull();
    expect(screen.queryByText('2 must-fix issues')).toBeNull();
  });

  it('offers group filters only when there is more than one group to filter', () => {
    const b = task().reviewBrief!;
    renderPanel({ reviewBrief: { ...b, counts: { ...b.counts, call: 0, should: 0, fyi: 0 }, issues: b.issues.filter((i) => i.group === 'must') } });
    expect(screen.queryByRole('group', { name: 'Filter issues by group' })).toBeNull();
  });

  it('a blocking issue jumps to its card, clearing a filter that hides it', async () => {
    const { user } = renderPanel();
    const brief = task().reviewBrief!;
    const must = brief.issues.find((i) => i.group === 'must')!;
    await user.click(screen.getByRole('button', { name: 'Your call · 3' }));
    expect(document.querySelector(`[data-issue="${must.id}"]`)).toBeNull();
    await user.click(within(screen.getByRole('list', { name: 'Blocking issues' })).getAllByRole('button')[0]!);
    expect(document.querySelector(`article[data-issue="${must.id}"]`)).toHaveClass('flash');
    expect(screen.getAllByRole('article')).toHaveLength(7);
  });

  it('shows the verification result in one line, with the details in a history', () => {
    renderPanel({ verifyCommand: 'npm test', evidence: [{ source: 'reported', state: 'unverified', headSha: null, at: 't', label: 'green' }] });
    expect(screen.getByLabelText('Verification status').textContent).toBe('No test run recorded; only the agent\'s own report');
    expect(screen.getByText('History (1)')).toBeInTheDocument();
  });

  it('a pill filters the issues to its group and a second click clears it', async () => {
    const { user } = renderPanel();
    const pill = screen.getByRole('button', { name: 'Your call · 3' });
    await user.click(pill);
    expect(pill).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByRole('article').map((a) => a.getAttribute('data-issue'))).toEqual(['F3', 'F5', 'F8']);
    await user.click(pill);
    expect(screen.getAllByRole('article')).toHaveLength(7);
  });
});

describe('ReviewPanel — criteria and issues', () => {
  it('lists each criterion with the worker\'s claim and what the reviewers found', async () => {
    const { user } = renderPanel();
    const ac6 = row('AC6');
    expect(ac6).toHaveTextContent('Not met');
    expect(ac6).toHaveTextContent('Liveness');
    expect(ac6).toHaveTextContent('Heartbeats keep a session alive');
    expect(ac6).toHaveTextContent('F1');
    expect(row('AC1')).toHaveTextContent('No claim');
    expect(row('AC1')).toHaveTextContent('Nothing flagged');
    expect(screen.getByText(/^Also required: Each item is covered/)).toBeInTheDocument();
    // a row expands its full text and filters the issues to that criterion
    await user.click(ac6);
    expect(ac6).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/test clock advances past maxSessionMinutes/)).toBeVisible();
    expect(screen.getAllByRole('article').map((a) => a.getAttribute('data-issue'))).toEqual(['F1']);
  });

  it('a legacy review says how many issues are unlinked', () => {
    renderPanel({ reviewBrief: af146Brief(), aiReview: af146Review() });
    expect(screen.getByText('4 issues aren\'t linked to a criterion (this review predates criterion links)')).toBeInTheDocument();
    expect(row('AC1')).toHaveTextContent('No linked issues');
  });

  it('groups the issues in order, preselects must and should, and leaves your-call undecided', () => {
    renderPanel();
    expect(screen.getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual(['Must fix · 2', 'Your call · 3', 'Should fix · 2']);
    expect([checked('F1'), checked('F6'), checked('F3'), checked('F2'), checked('F4')]).toEqual(['must', 'must', null, 'should', 'should']);
    const f3 = screen.getByRole('article', { name: /F3/ });
    expect(within(f3).getByText('Also raised as F9 (Codex)')).toBeInTheDocument();
    expect(within(f3).getByText('Claude rates it Should fix')).toBeInTheDocument();
    expect(within(f3).getByText('Codex rates it Must fix')).toBeInTheDocument();
    expect(within(f3).getByText('claude reason for F3.')).toBeInTheDocument();
    const f1 = screen.getByRole('article', { name: /F1/ });
    expect(within(f1).getByText('Claude and Codex agree: must fix')).toBeInTheDocument();
    expect(within(f1).getByText('Fix for F1.')).toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: /F4/ })).getByText('Outside the criteria')).toBeInTheDocument();
  });

  it('deciding a your-call issue updates the count and the hint', async () => {
    const { user } = renderPanel();
    await user.click(within(decision('F3')).getByRole('radio', { name: 'Must fix' }));
    expect(screen.getByRole('button', { name: 'Request changes (5)' })).toBeInTheDocument();
    expect(screen.getByText('2 issues need your decision')).toBeInTheDocument();
  });

  it('a pending review shows its issues read-only', () => {
    renderPanel({ reviewBrief: af146Brief({ links: true, superseded: true }) });
    expect(screen.getByRole('heading', { name: 'Review pending' })).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(7);
    for (const radio of within(decision('F1')).getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(checked('F1')).toBeNull();
  });
});

describe('ReviewPanel — evidence', () => {
  it('opens on file:line with the criterion, the claim, the hunk around the line and every opinion', async () => {
    const { user } = renderPanel();
    await user.click(screen.getAllByRole('button', { name: 'packages/dispatcher/src/dispatcher.ts:253' })[0]!);
    const panel = await screen.findByRole('dialog', { name: /AC6 liveness not met/ });
    expect(within(panel).getByText(/test clock advances past maxSessionMinutes/)).toBeInTheDocument();
    expect(within(panel).getByText('Heartbeats keep a session alive; liveness.test.ts advances the clock.')).toBeInTheDocument();
    expect(within(panel).getByText('reviewed at 4699e45')).toBeInTheDocument();
    const hit = within(panel).getByText('if (age > this.max) s.kill();', { exact: false }).closest('.af-rv-codeline');
    expect(hit).toHaveClass('hit');
    expect(within(within(panel).getByRole('region', { name: 'What each reviewer found' })).getAllByText(/rates it Must fix/)).toHaveLength(2);
    expect(within(within(panel).getByRole('region', { name: 'Merged duplicates' })).getByText('F7')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says when the line or the file is not in the diff', async () => {
    const getDiff = await getDiffMock();
    getDiff.mockResolvedValue({ branch: 'b', baseRef: 'main', diff: DIFF.replace('@@ -250,4 +250,5 @@', '@@ -10,4 +10,5 @@'), commits: 1 });
    const { user } = renderPanel();
    await user.click(screen.getAllByRole('button', { name: 'packages/dispatcher/src/dispatcher.ts:253' })[0]!);
    expect(await screen.findByText('Line 253 isn\'t among the changed lines.')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    const f2 = screen.getByRole('article', { name: /F2/ });
    await user.click(within(f2).getByRole('button', { name: /reviewer\.ts/ }));
    expect(await screen.findByText('This file isn\'t changed on the branch.')).toBeInTheDocument();
  });
});

describe('ReviewPanel — a new review resets the decisions', () => {
  const props = { willDeliver: true, onApprove: vi.fn(), onRequestChanges: vi.fn(), onOpenChanges: vi.fn() };
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);

  const sub = (id: number, over: Partial<NonNullable<TaskDetailView['submission']>> = {}): NonNullable<TaskDetailView['submission']> => ({
    id, stage: 'implementation', executionId: null, branch: 'feature/AF-146-x', headSha: A, baseSha: null, contentHash: null,
    source: 'origin', observedAt: 't', createdAt: 't', lastObservation: null, freshness: 'current', ...over,
  });

  /** Builds a real core-parseable v1 review comment + its derived aiReview/reviewBrief/activity row. */
  const parsedV1Review = (opts: {
    reviewId: number;
    submissionId?: number;
    headSha?: string;
    binding?: ReviewBinding;
    superseded?: boolean;
    title?: string;
    detail?: string | null;
    extraFindings?: Array<{ severity: 'error' | 'warning' | 'info'; file: string; line: number; title: string; detail: string }>;
  }) => {
    const payload = {
      reviewer: 'codex',
      verdict: 'findings',
      findings: [
        { severity: 'error', file: 'src/a.ts', line: 10, title: opts.title ?? 'Broken', detail: opts.detail ?? 'Same problem.' },
        ...(opts.extraFindings ?? []),
      ],
    };
    const revLine = opts.submissionId !== undefined ? `\n\n${formatReviewRevision({ submissionId: opts.submissionId, headSha: opts.headSha ?? A })}` : '';
    const body = `ai-review/v1 - findings\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`${revLine}`;
    const parsed = parseAiReviewComment(body);
    if (!parsed) throw new Error('test marker must parse through core');
    const aiReview = summarizeAiReview(parsed, opts.superseded ?? false, opts.binding ?? (opts.submissionId !== undefined ? 'current' : 'legacy'), opts.reviewId)!;
    const reviewBrief = buildReviewBrief(aiReview, '1. Race — one claim wins', 'implementation')!;
    const activity = {
      id: opts.reviewId, taskId: 146, type: 'comment' as const, actor: 'agent' as const,
      fromStatus: null, toStatus: null, body, createdAt: `2026-01-01T00:00:${String(opts.reviewId % 60).padStart(2, '0')}Z`,
      actorUserId: null, actorName: null, actorDelegate: null,
    };
    return { aiReview, reviewBrief, activity };
  };

  const humanComment = (id: number, body: string) => ({
    id, taskId: 146, type: 'comment' as const, actor: 'human' as const,
    fromStatus: null, toStatus: null, body, createdAt: '2026-01-01T00:01:00Z',
    actorUserId: 1, actorName: 'Reviewer', actorDelegate: null,
  });

  it('even when it reuses the same issue ids and groups (older board without reviewId)', async () => {
    const first = v1Brief([{ severity: 'error', file: null, line: null, title: 'Broken', detail: null }]);
    const user = userEvent.setup();
    const { rerender } = render(<ReviewPanel task={task({ reviewBrief: first, aiReview: null })} {...props} />);
    await user.click(within(decision('F1')).getByRole('radio', { name: 'Dismiss' }));
    expect(checked('F1')).toBe('dismiss');
    // Turning pending on an older board without reviewId keeps an open dialog's draft
    await user.click(screen.getByRole('button', { name: 'Request changes (0)' }));
    await user.type(screen.getByLabelText(/Your note to the agent/), 'Older board draft.');
    rerender(<ReviewPanel task={task({ reviewBrief: { ...first, headline: 'pending' }, aiReview: null })} {...props} />);
    expect(screen.getByLabelText(/Your note to the agent/)).toHaveValue('Older board draft.');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    // Different finding content resets the decision
    const second = v1Brief([{ severity: 'error', file: null, line: null, title: 'Still broken after the rework', detail: null }]);
    rerender(<ReviewPanel task={task({ reviewBrief: second, aiReview: null })} {...props} />);
    expect(checked('F1')).toBe('must');
  });

  it('on an older board without reviewId, a replacement differing only in file or line resets decisions', async () => {
    const first = v1Brief([{ severity: 'error', file: 'src/a.ts', line: 10, title: 'Broken', detail: 'Same problem.' }]);
    const second = v1Brief([{ severity: 'error', file: 'src/a.ts', line: 42, title: 'Broken', detail: 'Same problem.' }]);
    const user = userEvent.setup();
    const { rerender } = render(<ReviewPanel task={task({ reviewBrief: first, aiReview: null })} {...props} />);
    await user.click(within(decision('F1')).getByRole('radio', { name: 'Dismiss' }));
    expect(checked('F1')).toBe('dismiss');
    rerender(<ReviewPanel task={task({ reviewBrief: second, aiReview: null })} {...props} />);
    expect(checked('F1')).toBe('must');
  });

  it('when a new review with equal content arrives (new reviewId)', async () => {
    const first = parsedV1Review({ reviewId: 10, submissionId: 7 });
    const second = parsedV1Review({ reviewId: 11, submissionId: 7 });
    const user = userEvent.setup();
    const { rerender } = render(
      <ReviewPanel task={task({ reviewBrief: first.reviewBrief, aiReview: first.aiReview, submission: sub(7), activity: [first.activity] })} {...props} />,
    );
    await user.click(within(decision('F1')).getByRole('radio', { name: 'Dismiss' }));
    expect(checked('F1')).toBe('dismiss');

    rerender(
      <ReviewPanel task={task({ reviewBrief: second.reviewBrief, aiReview: second.aiReview, submission: sub(7), activity: [first.activity, second.activity] })} {...props} />,
    );
    expect(checked('F1')).toBe('must');
  });

  it('when another task with equal review content is shown in the same panel', async () => {
    const review = parsedV1Review({ reviewId: 10, submissionId: 7 });
    const user = userEvent.setup();
    const { rerender } = render(
      <ReviewPanel task={task({ id: 146, key: 'AF-146', reviewBrief: review.reviewBrief, aiReview: review.aiReview, submission: sub(7), activity: [review.activity] })} {...props} />,
    );
    await user.click(within(decision('F1')).getByRole('radio', { name: 'Dismiss' }));
    expect(checked('F1')).toBe('dismiss');

    rerender(
      <ReviewPanel task={task({ id: 147, key: 'AF-147', reviewBrief: structuredClone(review.reviewBrief), aiReview: structuredClone(review.aiReview), submission: sub(7), activity: [review.activity] })} {...props} />,
    );
    expect(checked('F1')).toBe('must');
  });

  it('when a new submission arrives with equal review content', async () => {
    const review = parsedV1Review({ reviewId: 10, submissionId: 7 });
    const user = userEvent.setup();
    const { rerender } = render(
      <ReviewPanel task={task({ reviewBrief: review.reviewBrief, aiReview: review.aiReview, submission: sub(7), activity: [review.activity] })} {...props} />,
    );
    await user.click(within(decision('F1')).getByRole('radio', { name: 'Dismiss' }));
    expect(checked('F1')).toBe('dismiss');

    rerender(
      <ReviewPanel task={task({ reviewBrief: structuredClone(review.reviewBrief), aiReview: structuredClone(review.aiReview), submission: sub(8), activity: [review.activity] })} {...props} />,
    );
    expect(checked('F1')).toBe('must');
  });

  it('keeps decisions, filter, and a filled dialog when 50 newer comments displace the review from recent activity', async () => {
    const user = userEvent.setup();
    const review = parsedV1Review({
      reviewId: 10,
      submissionId: 7,
      extraFindings: [{ severity: 'warning', file: 'src/b.ts', line: 20, title: 'Slow path', detail: 'Extra allocation.' }],
    });
    const comments49 = Array.from({ length: 49 }, (_, i) => humanComment(11 + i, `Plain comment ${i + 1}`));
    const comments50 = [...comments49, humanComment(60, 'Plain comment 50')];

    const { rerender } = render(
      <ReviewPanel task={task({ aiReview: review.aiReview, reviewBrief: review.reviewBrief, submission: sub(7), activity: [review.activity, ...comments49], updatedAt: 'u1' })} {...props} />,
    );
    await user.click(within(decision('F1')).getByRole('radio', { name: 'Dismiss' }));
    await user.click(screen.getByRole('button', { name: 'Must fix · 1' }));
    await user.click(screen.getByRole('button', { name: 'Request changes (1)' }));
    const sendBack = screen.getByRole('dialog', { name: 'Send back to the agent' });
    await user.type(within(sendBack).getByLabelText(/Your note to the agent/), 'Keep this draft across 50 comments.');

    // 50th newer comment pushes review #10 out of the 50-row recent activity slice; core still returns reviewId: 10
    rerender(
      <ReviewPanel task={task({ aiReview: structuredClone(review.aiReview), reviewBrief: structuredClone(review.reviewBrief), submission: sub(7), activity: comments50, updatedAt: 'u2' })} {...props} />,
    );
    expect(screen.getByRole('dialog', { name: 'Send back to the agent' })).toBeInTheDocument();
    expect(screen.getByLabelText(/Your note to the agent/)).toHaveValue('Keep this draft across 50 comments.');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Must fix · 1' })).toHaveAttribute('aria-pressed', 'true');
    expect(checked('F1')).toBe('dismiss');
  });

  it('keeps reason and 409 error when a failed approval turns the same bound review pending and stale', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn().mockRejectedValueOnce(new Error('submission #7 is stale: branch moved to bbbbbbb'));
    const extraFindings = [{ severity: 'warning' as const, file: 'src/b.ts', line: 20, title: 'Minor', detail: 'Minor note.' }];
    const current = parsedV1Review({ reviewId: 10, submissionId: 7, headSha: A, binding: 'current', extraFindings });
    const staleRev = parsedV1Review({ reviewId: 10, submissionId: 7, headSha: A, binding: 'stale', extraFindings });
    const currentSub = sub(7, { headSha: A, freshness: 'current' });
    const staleSub = sub(7, { headSha: A, freshness: 'stale', lastObservation: { headSha: B, source: 'git', observedAt: 't2', error: null } });

    const { rerender } = render(
      <ReviewPanel
        task={task({ aiReview: current.aiReview, reviewBrief: current.reviewBrief, submission: currentSub, activity: [current.activity] })}
        {...props}
        onApprove={onApprove}
      />,
    );
    await user.click(within(decision('F2')).getByRole('radio', { name: 'Dismiss' }));
    expect(screen.getByRole('button', { name: 'Request changes (1)' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Approve anyway…' }));
    const dialog = screen.getByRole('dialog', { name: 'Approve with open issues?' });
    await user.type(within(dialog).getByLabelText(/Why is it OK to ship this\?/), 'Approved with follow-up.');
    await user.click(within(dialog).getByRole('button', { name: 'Approve anyway → deliver' }));
    expect(await within(dialog).findByText(/submission #7 is stale/)).toBeInTheDocument();

    // Refresh after the 409 head-check turns the same review pending and the submission stale
    rerender(
      <ReviewPanel
        task={task({ aiReview: staleRev.aiReview, reviewBrief: staleRev.reviewBrief, submission: staleSub, activity: [current.activity], updatedAt: 'u2' })}
        {...props}
        onApprove={onApprove}
      />,
    );
    const stillOpen = screen.getByRole('dialog', { name: 'Approve with open issues?' });
    expect(within(stillOpen).getByLabelText(/Why is it OK to ship this\?/)).toHaveValue('Approved with follow-up.');
    expect(within(stillOpen).getByText(/submission #7 is stale/)).toBeInTheDocument();
    expect(within(stillOpen).getByRole('button', { name: 'Approve anyway → deliver' })).toBeDisabled();

    // Back on the panel: pending is read-only, count is 0, stale approval stays disabled, and send-back preview sends no findings
    await user.click(within(stillOpen).getByRole('button', { name: 'Back to review' }));
    expect(screen.getByRole('heading', { name: 'Review pending' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve → deliver' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Request changes (0)' })).toBeInTheDocument();
    for (const radio of within(decision('F1')).getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(checked('F1')).toBeNull();
    expect(checked('F2')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Request changes (0)' }));
    const sendBack = screen.getByRole('dialog', { name: 'Send back to the agent' });
    expect(within(sendBack).getByRole('button', { name: 'Send note' })).toBeDisabled();
    expect(within(sendBack).getByText(/F1 Broken · not decided/)).toBeInTheDocument();
    expect(within(sendBack).queryByText('Show the exact message')).toBeNull();
    await user.click(within(sendBack).getByRole('button', { name: 'Cancel' }));

    // If the same review is current again, the kept decisions come back
    rerender(
      <ReviewPanel
        task={task({ aiReview: current.aiReview, reviewBrief: current.reviewBrief, submission: currentSub, activity: [current.activity], updatedAt: 'u3' })}
        {...props}
        onApprove={onApprove}
      />,
    );
    expect(screen.getByRole('button', { name: 'Request changes (1)' })).toBeInTheDocument();
    expect(checked('F1')).toBe('must');
    expect(checked('F2')).toBe('dismiss');
  });

  it('first committed render after replacement already has reset decisions and no open dialog', async () => {
    const user = userEvent.setup();
    const first = parsedV1Review({ reviewId: 10, submissionId: 7 });
    const second = parsedV1Review({ reviewId: 11, submissionId: 7 });
    const commits: Array<{ reviewId: number | undefined; f1: string | null; dialogOpen: boolean }> = [];

    function ObservedPanel({ t }: { t: TaskDetailView }) {
      useLayoutEffect(() => {
        const f1Group = document.querySelector('[role="radiogroup"][aria-label="Decision for F1"]');
        const f1 = f1Group
          ? ([...f1Group.querySelectorAll('input[type="radio"]')].find((r) => (r as HTMLInputElement).checked)?.getAttribute('value') ?? null)
          : null;
        commits.push({ reviewId: t.aiReview?.reviewId, f1, dialogOpen: document.querySelector('[role="dialog"]') !== null });
      });
      return <ReviewPanel task={t} {...props} />;
    }

    const { rerender } = render(
      <ObservedPanel t={task({ reviewBrief: first.reviewBrief, aiReview: first.aiReview, submission: sub(7), activity: [first.activity] })} />,
    );
    await user.click(within(decision('F1')).getByRole('radio', { name: 'Dismiss' }));
    await user.click(screen.getByRole('button', { name: 'Request changes (0)' }));
    expect(screen.getByRole('dialog', { name: 'Send back to the agent' })).toBeInTheDocument();
    commits.length = 0;

    rerender(
      <ObservedPanel t={task({ reviewBrief: second.reviewBrief, aiReview: second.aiReview, submission: sub(7), activity: [first.activity, second.activity] })} />,
    );
    expect(commits.length).toBeGreaterThanOrEqual(1);
    expect(commits[0]).toEqual({ reviewId: 11, f1: 'must', dialogOpen: false });
  });
});

describe('ReviewPanel — send back', () => {
  it('previews exactly what the agent gets, lists what is not sent, and posts the composed body', async () => {
    const { user, onRequestChanges } = renderPanel();
    await user.click(within(decision('F2')).getByRole('radio', { name: 'Dismiss' }));
    await user.click(screen.getByRole('button', { name: 'Request changes (3)' }));
    const dialog = screen.getByRole('dialog', { name: 'Send back to the agent' });
    expect(within(dialog).getByText('Not sent')).toBeInTheDocument();
    expect(within(dialog).getByText(/F2 .* · dismissed/)).toBeInTheDocument();
    expect(within(dialog).getByText(/F3 .* · not decided/)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/Your note to the agent/), 'Keep the API stable.');
    // the exact message, problem text included, is one click away before sending
    const exact = within(dialog).getByText('Show the exact message');
    await user.click(exact);
    const preview = exact.closest('details')!.querySelector('pre')!.textContent!;
    expect(preview).toContain('Problem: enforceTimeouts()');
    expect(preview).toContain('Keep the API stable.');
    await user.click(within(dialog).getByRole('button', { name: 'Send back 3 issues' }));
    const body = onRequestChanges.mock.calls[0]![0] as string;
    expect(body).toBe(preview);
    expect(body).toMatch(/^Changes requested after the AI review of 4699e45 \(Claude \+ Codex\)/);
    expect(body).toContain('F1 · AC6');
    expect(body).toContain('F4 ·');
    expect(body).not.toContain('F2 ·');
    expect(body).not.toContain('F3 ·');
    expect(body).toContain('## Note from the human reviewer\n\nKeep the API stable.');
  });

  it('with nothing decided the button sends a note, and is disabled until there is one', async () => {
    const { user, onRequestChanges } = renderPanel({ reviewBrief: af146Brief({ links: true, superseded: true }) });
    await user.click(screen.getByRole('button', { name: 'Request changes (0)' }));
    const send = screen.getByRole('button', { name: 'Send note' });
    expect(send).toBeDisabled();
    await user.type(screen.getByLabelText(/Your note to the agent/), 'Please rebase.');
    await user.click(send);
    expect(onRequestChanges).toHaveBeenCalledWith('Please rebase.');
  });
});

describe('ReviewPanel — approve', () => {
  it('approving over must-fix issues asks why, and shows a server refusal inline', async () => {
    const { user, onApprove } = renderPanel();
    onApprove.mockRejectedValueOnce(new Error('approving over must-fix issues or open decisions needs a reason'));
    await user.click(screen.getByRole('button', { name: 'Approve anyway…' }));
    const dialog = screen.getByRole('dialog', { name: 'Approve with open issues?' });
    expect(within(dialog).getByText('Criteria not met: AC4 Race, AC6 Liveness')).toBeInTheDocument();
    expect(within(dialog).getByText('Still open: 2 must fix · 3 your call · 2 should fix')).toBeInTheDocument();
    const confirm = within(dialog).getByRole('button', { name: 'Approve anyway → deliver' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Why is it OK to ship this\?/), 'AC6 moves to AF-150.');
    await user.click(confirm);
    expect(onApprove).toHaveBeenCalledWith('AC6 moves to AF-150.');
    expect(await within(dialog).findByText(/needs a reason/)).toBeInTheDocument();
  });

  it('minor-only and clean reviews approve in one click', async () => {
    const minor = renderPanel({ reviewBrief: v1Brief([{ severity: 'warning', file: null, line: null, title: 'Slow', detail: null }]) });
    await minor.user.click(screen.getByRole('button', { name: 'Approve → deliver' }));
    expect(minor.onApprove).toHaveBeenCalledWith(undefined);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a doc-stage review has no criteria table and approves into implementation', async () => {
    const { user, onApprove } = renderPanel({ stage: 'description', reviewBrief: af146Brief({ links: true, stage: 'description' }) }, { willDeliver: false });
    expect(screen.queryByRole('button', { name: /^AC1 [^:]*: / })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Approve anyway…' }));
    await user.type(screen.getByLabelText(/Why is it OK to ship this\?/), 'The spec gap is tracked.');
    await user.click(screen.getByRole('button', { name: 'Approve anyway → implementation' }));
    expect(onApprove).toHaveBeenCalledWith('The spec gap is tracked.');
  });

  it('with no review yet it offers a plain approve and a note-only send back', async () => {
    const { user, onApprove } = renderPanel({ reviewBrief: null, aiReview: null });
    expect(screen.getByText('No AI review yet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Approve → deliver' }));
    expect(onApprove).toHaveBeenCalledWith(undefined);
    await user.click(screen.getByRole('button', { name: 'Request changes' }));
    expect(screen.getByRole('button', { name: 'Send note' })).toBeDisabled();
  });

  it('a single-reviewer review reads "Reported by" and has no your-call group', () => {
    renderPanel({ reviewBrief: v1Brief([{ severity: 'error', file: null, line: null, title: 'Broken', detail: 'It throws.', criteria: ['AC1'] }]), aiReview: null });
    expect(screen.getByText('Reported by codex')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Your call/ })).toBeNull();
  });
});

describe('ReviewPanel — revision (AF-148)', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const submission = (over: Partial<NonNullable<TaskDetailView['submission']>> = {}): NonNullable<TaskDetailView['submission']> => ({
    id: 7, stage: 'implementation', executionId: null, branch: 'feature/AF-146-x', headSha: A, baseSha: null, contentHash: null,
    source: 'origin', observedAt: 't', createdAt: 't', lastObservation: null, freshness: 'current', ...over,
  });

  it('names the submission and commit under review', () => {
    renderPanel({ submission: submission() });
    expect(screen.getByText(/Submission #7 · commit aaaaaaa/)).toBeInTheDocument();
  });

  it('a push after submit blocks approval and says why, first among the concerns', () => {
    renderPanel({ submission: submission({ freshness: 'stale', lastObservation: { headSha: B, source: 'git', observedAt: 't2', error: null } }) });
    const items = within(screen.getByLabelText('Concerns')).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual([
      'The branch moved to bbbbbbb after this submission. Approval is blocked until the new revision is submitted and reviewed — request changes.',
      'This AI review names no revision (recorded before revisions were tracked).',
    ]);
    expect(screen.getByRole('button', { name: 'Approve anyway…' })).toHaveAttribute('disabled');
  });

  it('a clean review shows no concerns and no blocking issues', () => {
    renderPanel({ reviewBrief: v1Brief([]), aiReview: null, submission: submission() });
    expect(screen.queryByLabelText('Concerns')).toBeNull();
    expect(screen.queryByRole('list', { name: 'Blocking issues' })).toBeNull();
  });

  it('shows unknown freshness with the observation error', () => {
    renderPanel({ submission: submission({ freshness: 'unknown', lastObservation: { headSha: null, source: 'git', observedAt: 't2', error: 'origin unreachable' } }) });
    expect(screen.getByText(/freshness unknown: origin unreachable/i)).toBeInTheDocument();
  });

  it('labels an AI review of an older revision', () => {
    renderPanel({ submission: submission(), aiReview: { ...af146Review({ links: true }), binding: 'stale', revision: { submissionId: 6, headSha: B } } });
    expect(screen.getByText(/AI review is for an older revision/)).toBeInTheDocument();
  });

  it('labels an AI review of a submission that recorded no commit', () => {
    renderPanel({ submission: submission({ headSha: null, freshness: 'unknown' }), aiReview: { ...af146Review({ links: true }), binding: 'unverified', revision: { submissionId: 7, headSha: A } } });
    expect(screen.getByText(/AI review cannot be matched to the submitted commit/)).toBeInTheDocument();
  });

  it('historical tasks (no submission) render without a revision line', () => {
    renderPanel();
    expect(screen.queryByText(/Submission #/)).toBeNull();
  });
});

describe('ReviewPanel — next action and what changed (AF-181)', () => {
  const stale: NonNullable<TaskDetailView['submission']> = {
    id: 7, stage: 'implementation', executionId: null, branch: 'feature/AF-146-x', headSha: 'a'.repeat(40), baseSha: null, contentHash: null,
    source: 'origin', observedAt: 't', createdAt: 't', freshness: 'stale',
    lastObservation: { headSha: 'b'.repeat(40), source: 'git', observedAt: 't2', error: null },
  };
  const hint = () => screen.queryByLabelText('Next action')?.textContent ?? null;

  it.each([
    ['must-fix', {}, /^Request changes/, null],
    ['clean', { reviewBrief: v1Brief([]), aiReview: null }, /^Approve → deliver$/, null],
    ['stale', { submission: stale }, /^Request changes/, 'Request changes: the branch moved'],
  ] as const)('the %s card hints only what its enabled primary button does not say', (_name, over, button, expected) => {
    renderPanel(over as Partial<TaskDetailView>);
    expect(hint()).toBe(expected);
    expect(screen.getByRole('button', { name: button })).toBeEnabled();
  });

  it('names the changed-file count on the Open changes link', async () => {
    const diff = ['a.ts', 'b.ts', 'c.ts'].map((f) => [
      `diff --git a/${f} b/${f}`, `--- a/${f}`, `+++ b/${f}`, '@@ -1,1 +1,1 @@', '-old', '+new',
    ].join('\n')).join('\n') + '\n';
    (await getDiffMock()).mockResolvedValue({ branch: 'feature/AF-146-x', baseRef: 'main', diff, commits: 1 });
    renderPanel({ resultSummary: 'Adds X.\nMore' });
    expect(await screen.findByRole('button', { name: 'Open changes · 3 files' })).toBeInTheDocument();
    // the worker's summary already has its own section in the drawer
    expect(screen.queryByText('Adds X.')).toBeNull();
  });

  it('Open changes calls onOpenChanges once', async () => {
    const { user, onOpenChanges } = renderPanel();
    await user.click(screen.getByRole('button', { name: /^Open changes/ }));
    expect(onOpenChanges).toHaveBeenCalledTimes(1);
  });

  it('offers Mark done… only on a stale implementation review and submits reason + optional PR URL', async () => {
    const onMarkDone = vi.fn(async () => ({}));
    // Fresh review: Mark done… is hidden
    const freshRender = render(
      <ReviewPanel
        task={task({ reviewBrief: v1Brief([]), aiReview: null, submission: { ...stale, freshness: 'current' } })}
        willDeliver={true}
        onApprove={vi.fn(async () => ({}))}
        onMarkDone={onMarkDone}
        onRequestChanges={vi.fn(async () => ({}))}
        onOpenChanges={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Mark done…' })).toBeNull();
    freshRender.unmount();

    // Stale review: Mark done… opens dialog and requires a reason
    const { user } = renderPanel({ reviewBrief: v1Brief([]), aiReview: null, submission: stale }, { onMarkDone });
    await user.click(screen.getByRole('button', { name: 'Mark done…' }));
    const confirmBtn = screen.getByRole('button', { name: 'Mark done' });
    expect(confirmBtn).toBeDisabled();

    await user.type(screen.getByPlaceholderText(/Merged directly/i), 'Merged in PR #124');
    await user.type(screen.getByPlaceholderText(/https:\/\/github\.com/i), 'https://github.com/akakaule/AgentFactory/pull/124');
    expect(confirmBtn).toBeEnabled();
    await user.click(confirmBtn);

    expect(onMarkDone).toHaveBeenCalledWith('Merged in PR #124', 'https://github.com/akakaule/AgentFactory/pull/124');
  });
});
