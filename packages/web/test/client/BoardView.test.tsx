import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BoardView, canDropTask } from '../../client/src/views/BoardView.js';
import type { Task } from '../../client/src/types.js';
import { af146Brief, AF146_CRITERIA } from './fixtures/reviewBrief.js';

function makeTask(key: string, title: string, status: Task['status']): Task {
  return {
    id: Math.random(),
    key,
    title,
    status,
    stage: 'implementation',
    kind: 'code',
    spec: 'spec',
    acceptanceCriteria: 'ac',
    resultSummary: null,
    seq: 1,
    workspace: 'default',
    claimedBy: null,
    claimedAt: null,
    archivedAt: null,
    aiReview: null,
    failure: null,
    delivery: null,
    unmetDependencyCount: 0,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
  };
}

const tasks: Task[] = [
  makeTask('AF-1', 'Backlog task', 'backlog'),
  makeTask('AF-2', 'Queued task', 'queued'),
  makeTask('AF-3', 'Done task', 'done'),
];

describe('BoardView', () => {
  it('shows the conventional feature branch chip on claimed cards', () => {
    const claimed = {
      ...makeTask('AF-7', 'Barcode scanner intake form', 'in_progress'),
      claimedBy: 'worker-1', claimedAt: '2024-01-01T00:00:00Z',
    };
    render(<BoardView tasks={[claimed]} onSelect={vi.fn()} />);
    expect(screen.getByText('feature/AF-7-barcode-scanner-intake-form')).toBeInTheDocument();
  });

  it('doc-stage claimed cards show the stage chip but never a branch chip', () => {
    const claimed = {
      ...makeTask('AF-7', 'Barcode scanner intake form', 'in_progress'),
      stage: 'description' as const,
      claimedBy: 'worker-1', claimedAt: '2024-01-01T00:00:00Z',
    };
    render(<BoardView tasks={[claimed]} onSelect={vi.fn()} />);
    expect(screen.getByText('Spec')).toBeInTheDocument();
    expect(screen.queryByText('feature/AF-7-barcode-scanner-intake-form')).not.toBeInTheDocument();
  });

  it('shows the review verdict chip and the criteria strip on an in_review card', () => {
    const reviewed = { ...makeTask('AF-8', 'Reviewed task', 'in_review'), acceptanceCriteria: AF146_CRITERIA, reviewBrief: af146Brief({ links: true }) };
    render(<BoardView tasks={[reviewed]} onSelect={vi.fn()} />);
    expect(screen.getByText('Changes needed')).toBeInTheDocument();
    expect(screen.getByText('2 must fix · 3 your call')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /^Criteria: AC1 nothing flagged, AC2 your call, .*AC6 not met/ })).toBeInTheDocument();
    expect(screen.getByText('2 of 8 criteria not met')).toBeInTheDocument();
  });

  it('a pr-review card gets the chip only, and a pending review reads pending', () => {
    const pr = { ...makeTask('AF-9', 'PR review', 'in_review'), kind: 'pr-review' as const, reviewBrief: af146Brief({ links: true, superseded: true }) };
    render(<BoardView tasks={[pr]} onSelect={vi.fn()} />);
    expect(screen.getByText('Review pending')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /^Criteria:/ })).toBeNull();
  });

  it('renders a column for every status in lifecycle order', () => {
    render(<BoardView tasks={tasks} onSelect={vi.fn()} />);

    // All status badges appear (column headers), including the new Delivering column
    expect(screen.getAllByText('Backlog').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Queued').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('In Progress').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('In Review').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Delivering').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Blocked').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Done').length).toBeGreaterThanOrEqual(1);
  });

  it('has no Cancelled column and keeps cancelled tasks off the board', () => {
    render(<BoardView tasks={[...tasks, makeTask('AF-99', 'Dropped task', 'cancelled')]} onSelect={vi.fn()} />);
    expect(screen.queryByText('Cancelled')).not.toBeInTheDocument();
    expect(screen.queryByText('Dropped task')).not.toBeInTheDocument();
  });

  it('shows the delivery chip on a delivering card', () => {
    const delivering = {
      ...makeTask('AF-20', 'Shipping task', 'delivering'),
      delivery: {
        provider: 'github' as const, branch: 'feature/AF-20-x', prUrl: null, prId: '20',
        prState: 'open' as const, checksState: 'pending' as const, failing: [],
        checkedAt: null, stateChangedAt: '2024-01-01T00:00:00Z',
      },
    };
    render(<BoardView tasks={[delivering]} onSelect={vi.fn()} />);
    expect(screen.getByText('PR #20 · checks running')).toBeInTheDocument();
  });

  it('places each task in its status column', () => {
    render(<BoardView tasks={tasks} onSelect={vi.fn()} />);

    expect(screen.getByText('Backlog task')).toBeInTheDocument();
    expect(screen.getByText('Queued task')).toBeInTheDocument();
    expect(screen.getByText('Done task')).toBeInTheDocument();
  });

  it('shows when a task is waiting on unmet dependencies', () => {
    render(
      <BoardView
        tasks={[{ ...makeTask('AF-2', 'Waiting task', 'queued'), unmetDependencyCount: 2 }]}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText('Waiting on 2')).toBeInTheDocument();
  });

  it('does not call already-started work waiting when a prerequisite is reopened', () => {
    render(
      <BoardView
        tasks={[{ ...makeTask('AF-2', 'Active task', 'in_progress'), unmetDependencyCount: 1 }]}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.queryByText('Waiting on 1')).not.toBeInTheDocument();
  });

  it('shows an Archive all button on a populated Done column and fires the callback', async () => {
    const onArchiveAll = vi.fn();
    const user = userEvent.setup();
    render(<BoardView tasks={tasks} onSelect={vi.fn()} onArchiveAll={onArchiveAll} />);

    await user.click(screen.getByRole('button', { name: /archive all/i }));
    expect(onArchiveAll).toHaveBeenCalled();
  });

  it('hides the Archive all button when the Done column is empty', () => {
    const noDone = tasks.filter((t) => t.status !== 'done');
    render(<BoardView tasks={noDone} onSelect={vi.fn()} onArchiveAll={vi.fn()} />);

    expect(screen.queryByRole('button', { name: /archive all/i })).not.toBeInTheDocument();
  });

  describe('canDropTask (drag map)', () => {
    it('never allows dragging an in-review task to Done — approve is the drawer action', () => {
      // core allows human in_review → done, but a drag would bypass reviewApprove's
      // delivering routing and the override audit trail
      expect(canDropTask(makeTask('AF-1', 'T', 'in_review'), 'done')).toBe(false);
    });

    it('still allows sending an in-review task back to the queue', () => {
      expect(canDropTask(makeTask('AF-1', 'T', 'in_review'), 'queued')).toBe(true);
    });

    it('keeps the delivering overrides draggable (force-complete / pull-back)', () => {
      expect(canDropTask(makeTask('AF-1', 'T', 'delivering'), 'done')).toBe(true);
      expect(canDropTask(makeTask('AF-1', 'T', 'delivering'), 'queued')).toBe(true);
    });

    it('lets a pr-review task be dragged straight into review (park/rescue/reopen)', () => {
      for (const from of ['backlog', 'queued', 'done'] as const) {
        expect(canDropTask({ ...makeTask('AF-1', 'T', from), kind: 'pr-review' }, 'in_review')).toBe(true);
      }
    });

    it('never lets a code task skip into review or a pr-review task enter the queue', () => {
      expect(canDropTask(makeTask('AF-1', 'T', 'queued'), 'in_review')).toBe(false);
      expect(canDropTask(makeTask('AF-1', 'T', 'done'), 'in_review')).toBe(false);
      expect(canDropTask({ ...makeTask('AF-1', 'T', 'backlog'), kind: 'pr-review' }, 'queued')).toBe(false);
    });

    it('lets a queued task move back to backlog unless it has an open delivery', () => {
      const delivery = (prState: 'open' | 'not_found' | 'unknown' | 'closed' | 'merged') => ({
        provider: 'github' as const, branch: 'feature/AF-1', prUrl: 'https://github.com/o/r/pull/1', prId: '#1',
        prState, checksState: 'failing' as const, failing: [], checkedAt: null, stateChangedAt: '2024-01-01T00:00:00Z',
      });
      expect(canDropTask(makeTask('AF-1', 'T', 'queued'), 'backlog')).toBe(true);
      expect(canDropTask({ ...makeTask('AF-1', 'T', 'queued'), delivery: delivery('closed') }, 'backlog')).toBe(true);
      expect(canDropTask({ ...makeTask('AF-1', 'T', 'queued'), delivery: delivery('merged') }, 'backlog')).toBe(true);
      expect(canDropTask({ ...makeTask('AF-1', 'T', 'queued'), delivery: delivery('open') }, 'backlog')).toBe(false);
      expect(canDropTask({ ...makeTask('AF-1', 'T', 'queued'), delivery: delivery('not_found') }, 'backlog')).toBe(false);
      expect(canDropTask({ ...makeTask('AF-1', 'T', 'queued'), delivery: delivery('unknown') }, 'backlog')).toBe(false);
      expect(canDropTask(makeTask('AF-1', 'T', 'in_progress'), 'backlog')).toBe(false);
    });
  });

  it('calls onSelect with the task key on click', async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<BoardView tasks={tasks} onSelect={onSelect} />);

    await user.click(screen.getByText('Backlog task'));
    expect(onSelect).toHaveBeenCalledWith('AF-1');
  });
});
