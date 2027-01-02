import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NeedsYouView } from '../../client/src/views/NeedsYouView.js';
import { DeliveryChip } from '../../client/src/components/DeliveryChip.js';
import type { Task } from '../../client/src/types.js';

vi.mock('../../client/src/api.js', () => ({
  api: {
    listSupervisors: vi.fn().mockResolvedValue([]),
    answerBlock: vi.fn().mockResolvedValue({}),
    approve: vi.fn().mockResolvedValue({}),
    restart: vi.fn().mockResolvedValue({}),
    addComment: vi.fn().mockResolvedValue({}),
    setStatus: vi.fn().mockResolvedValue({}),
  },
}));

async function api() {
  const mod = await import('../../client/src/api.js');
  return mod.api as unknown as Record<'listSupervisors' | 'answerBlock' | 'approve' | 'restart' | 'addComment' | 'setStatus', ReturnType<typeof vi.fn>>;
}

const now = new Date().toISOString();
function task(key: string, over: Partial<Task>): Task {
  return {
    id: 1, key, title: `Title ${key}`, status: 'backlog', stage: 'implementation', kind: 'code', spec: 's', acceptanceCriteria: 'a',
    resultSummary: null, seq: 1, workspace: 'repo-a', claimedBy: null, claimedAt: null, archivedAt: null,
    aiReview: null, failure: null, delivery: null, unmetDependencyCount: 0, createdAt: now, updatedAt: now, ...over,
  } as Task;
}
const decision = { question: 'Refresh on every request or near expiry?', options: [
  { id: 'expiry', label: 'Only near expiry', detail: 'one refresh per hour' }, { id: 'every', label: 'On every request' },
], recommended: 'expiry' };
const card = (key: string) => screen.getByRole('article', { name: new RegExp(`^${key} `) });

describe('NeedsYouView', () => {
  beforeEach(async () => { for (const fn of Object.values(await api())) fn.mockClear(); });

  it('shows a task waiting for a host that has no dispatcher for its workspace', () => {
    render(<NeedsYouView tasks={[task('AF-9', { status: 'queued', workerHost: 'CTX-WS1', hostHold: { host: 'CTX-WS1', ready: false } })]} multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} />);
    const c = card('AF-9');
    expect(c).toHaveAccessibleName('AF-9 Waiting for host');
    expect(c).toHaveTextContent('No running dispatcher on CTX-WS1 serves repo-a');
  });

  it('a delivery whose only pull request goes into another branch: points at the note, and blames nothing that works', () => {
    const since = new Date(Date.now() - 61 * 60_000).toISOString();
    const delivery: NonNullable<Task['delivery']> = { provider: 'github', branch: 'feature/x', prUrl: null, prId: null, prState: 'not_found', checksState: 'unknown', failing: [], checkedAt: now, stateChangedAt: since };
    render(<><NeedsYouView tasks={[task('AF-8', { status: 'delivering', delivery })]} multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} /><DeliveryChip delivery={delivery} /></>);
    expect(card('AF-8')).toHaveTextContent('No pull request that can complete this task after 1h. If a note on the task names one that goes into another branch, follow it. Otherwise check the watcher and the workspace token.');
    expect(screen.getByTitle('Delivery: no matching PR')).toBeInTheDocument();
  });

  it('the same for a pull request the watcher had stored before it was moved away', () => {
    const since = new Date(Date.now() - 61 * 60_000).toISOString();
    const delivery: NonNullable<Task['delivery']> = { provider: 'github', branch: 'feature/x', prUrl: 'https://github.com/acme/widgets/pull/44', prId: '#44', prState: 'not_found', checksState: 'unknown', failing: [], checkedAt: now, stateChangedAt: since };
    render(<><NeedsYouView tasks={[task('AF-8', { status: 'delivering', delivery })]} multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} /><DeliveryChip delivery={delivery} /></>);
    expect(card('AF-8')).toHaveTextContent('No pull request that can complete this task after 1h. If a note on the task names one that goes into another branch, follow it. Otherwise check the watcher and the workspace token.');
    expect(screen.getByTitle('Delivery: no matching PR')).toBeInTheDocument();
  });

  it('shows an agent question with its options, the recommended one preselected, and sends the answer', async () => {
    const onChanged = vi.fn();
    render(<NeedsYouView multiWs={false} onOpen={vi.fn()} onChanged={onChanged} tasks={[
      task('AF-1', { status: 'blocked', block: { reason: 'spec is ambiguous', decision, at: now } }),
    ]} />);
    const c = card('AF-1');
    expect(within(c).getByRole('heading', { name: decision.question })).toBeInTheDocument();
    expect(within(c).getByText('spec is ambiguous')).toBeInTheDocument();
    expect(within(c).getByRole('radio', { name: /Only near expiry/ })).toBeChecked();
    await userEvent.click(within(c).getByRole('radio', { name: /On every request/ }));
    await userEvent.click(within(c).getByRole('button', { name: 'Answer and put back in queue' }));
    expect((await api()).answerBlock).toHaveBeenCalledWith('AF-1', { optionId: 'every' });
    expect(onChanged).toHaveBeenCalled();
  });

  it('marks an option that closes the task, and only that one', () => {
    const closing = { question: 'Close as delivered?', options: [
      { id: 'close', label: 'Close as delivered', closes: true }, { id: 'redo', label: 'Redo it' },
    ], recommended: 'close' };
    render(<NeedsYouView multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} tasks={[
      task('AF-9', { status: 'blocked', block: { reason: 'already delivered', decision: closing, at: now } }),
    ]} />);
    const c = card('AF-9');
    expect(within(c).getByRole('radio', { name: /Close as delivered.*closes the task/ })).toBeInTheDocument();
    expect(within(c).getByRole('radio', { name: /Redo it/ }).closest('label')!.textContent).not.toContain('closes the task');
    expect(within(c).getAllByText('closes the task')).toHaveLength(1);
  });

  it('needs written text for "Something else" and for a plain block', async () => {
    render(<NeedsYouView multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} tasks={[
      task('AF-2', { status: 'blocked', block: { reason: 'needs a DB password', decision: null, at: now } }),
    ]} />);
    const c = card('AF-2');
    const send = within(c).getByRole('button', { name: 'Answer and put back in queue' });
    expect(send).toBeDisabled();
    await userEvent.type(within(c).getByRole('textbox', { name: 'Your answer' }), 'it is in the vault');
    await userEvent.click(send);
    expect((await api()).answerBlock).toHaveBeenCalledWith('AF-2', { answer: 'it is in the vault' });
  });

  it('offers an inline approve only for a clean, fully met review, naming the submission it approves', async () => {
    const brief = { counts: { must: 0, call: 0, should: 0, fyi: 0, merged: 0, rejected: 0 }, criteria: [{ id: 'AC1', name: null, text: 't', status: 'clear', issueIds: [] }] };
    const clean = { verdict: 'clean' as const, findings: 0, reviewer: 'codex', items: [], binding: 'current' as const };
    render(<NeedsYouView multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} tasks={[
      task('AF-3', { status: 'in_review', aiReview: clean, reviewBrief: brief as unknown as NonNullable<Task['reviewBrief']>, submission: { id: 4, headSha: 'a41c9e2abcdef' } }),
      task('AF-4', { status: 'in_review', aiReview: { ...clean, verdict: 'findings', findings: 2 } }),
    ]} />);
    expect(within(card('AF-3')).getByText('1 of 1 criteria met')).toBeInTheDocument();
    expect(within(card('AF-3')).getByText('Approving sends it to delivery: by default the watcher opens the PR and, on GitHub, merges it once it is ready (not a draft) and checks pass on a41c9e2.')).toBeInTheDocument();
    await userEvent.click(within(card('AF-3')).getByRole('button', { name: 'Approve a41c9e2' }));
    expect((await api()).approve).toHaveBeenCalledWith('AF-3', undefined, { submissionId: 4, headSha: 'a41c9e2abcdef' });
    expect(within(card('AF-4')).queryByRole('button', { name: /Approve/ })).toBeNull();
    expect(within(card('AF-4')).getByRole('button', { name: 'Open the review' })).toBeInTheDocument();
  });

  it('restarts an out-of-attempts task with a note, or cancels it', async () => {
    const failure = { reason: 'timeout', detail: 'tests timed out', source: 'dispatcher', attempt: 3, maxAttempts: 3, skipListed: true, at: now };
    render(<NeedsYouView multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} tasks={[
      task('AF-5', { status: 'queued', failure }), task('AF-6', { status: 'queued', failure }),
    ]} />);
    const a = card('AF-5');
    await userEvent.type(within(a).getByRole('textbox', { name: 'Note for the next session' }), 'raise the timeout');
    await userEvent.click(within(a).getByRole('button', { name: 'Do it' }));
    const m = await api();
    expect(m.addComment).toHaveBeenCalledWith('AF-5', 'raise the timeout');
    expect(m.restart).toHaveBeenCalledWith('AF-5');
    const b = card('AF-6');
    await userEvent.click(within(b).getByRole('radio', { name: /Cancel the task/ }));
    await userEvent.click(within(b).getByRole('button', { name: 'Do it' }));
    expect(m.setStatus).toHaveBeenCalledWith('AF-6', 'cancelled');
  });

  it('says so when nothing waits, and lists active work beside the list', () => {
    render(<NeedsYouView multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} tasks={[task('AF-7', { status: 'in_progress' })]} />);
    expect(screen.getByText('Nothing is waiting on you.')).toBeInTheDocument();
    const side = screen.getByRole('complementary', { name: 'All work' });
    expect(within(side).getByText('Title AF-7')).toBeInTheDocument();
    expect(within(side).getByText('Running')).toBeInTheDocument();
  });

  it('shows a banner when a supervisor is offline', async () => {
    (await api()).listSupervisors.mockResolvedValueOnce([{ name: 'reviewer', kind: 'reviewer', healthy: false }]);
    render(<NeedsYouView multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} tasks={[]} />);
    expect(await screen.findByText(/reviewer is offline/)).toBeInTheDocument();
  });

  it('leaves a down supervisor out of the banner while the same kind runs on another host', async () => {
    (await api()).listSupervisors.mockResolvedValueOnce([
      { name: 'dispatcher', kind: 'dispatcher', healthy: false, host: null },
      { name: 'dispatcher-agentvm01', kind: 'dispatcher', healthy: true, host: 'agentvm01' },
      { name: 'reviewer', kind: 'reviewer', healthy: false, host: null },
      { name: 'reviewer-agentvm01', kind: 'reviewer', healthy: true, host: 'agentvm01' },
      { name: 'watcher', kind: 'watcher', healthy: false, host: null },
    ]);
    render(<NeedsYouView multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} tasks={[]} />);
    expect(await screen.findByText('watcher is offline.')).toBeInTheDocument();
    expect(screen.queryByText(/dispatcher|reviewer/)).toBeNull();
  });

  it('shows no banner when every down supervisor is replaced', async () => {
    const m = await api();
    m.listSupervisors.mockResolvedValueOnce([
      { name: 'dispatcher', kind: 'dispatcher', healthy: false, host: null },
      { name: 'dispatcher-agentvm01', kind: 'dispatcher', healthy: true, host: 'agentvm01' },
    ]);
    render(<NeedsYouView multiWs={false} onOpen={vi.fn()} onChanged={vi.fn()} tasks={[]} />);
    await act(async () => { await m.listSupervisors.mock.results[0]!.value; });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('on a phone has one way into a review, and that shows everything there is to look at', async () => {
    const brief = { counts: { must: 0, call: 0, should: 0, fyi: 0, merged: 0, rejected: 0 }, criteria: [{ id: 'AC1', name: null, text: 't', status: 'clear', issueIds: [] }] };
    const clean = { verdict: 'clean' as const, findings: 0, reviewer: 'codex', items: [], binding: 'current' as const };
    const review = { status: 'in_review' as const, aiReview: clean, reviewBrief: brief as unknown as NonNullable<Task['reviewBrief']>, submission: { id: 4, headSha: 'a41c9e2abcdef' } };
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    try {
      const onOpen = vi.fn();
      render(<NeedsYouView multiWs={false} onOpen={onOpen} onChanged={vi.fn()} tasks={[task('AF-3', review), task('AF-4', { ...review, stage: 'description', aiReview: { ...clean, verdict: 'findings', findings: 1 } })]} />);
      expect(within(card('AF-3')).queryByRole('button', { name: /Approve/ })).toBeNull();
      await userEvent.click(within(card('AF-3')).getByRole('button', { name: 'Decide' }));
      expect(onOpen).toHaveBeenCalledWith('AF-3');
      expect(within(card('AF-4')).getByRole('button', { name: 'Open the review' })).toBeInTheDocument();
    } finally { vi.unstubAllGlobals(); }
  });
});
