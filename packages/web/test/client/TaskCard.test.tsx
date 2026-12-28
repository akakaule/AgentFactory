import { describe, expect, it, vi } from 'vitest';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { TaskCard } from '../../client/src/components/TaskCard.js';
import type { Task } from '../../client/src/types.js';

const task: Task = {
  id: 1,
  key: 'AF-10',
  title: 'Fix keyboard handling',
  status: 'delivering',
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
  unmetDependencyCount: 0,
  delivery: {
    provider: 'github',
    branch: 'feature/AF-10',
    prUrl: 'https://github.com/org/repo/pull/10',
    prId: '10',
    prState: 'open',
    checksState: 'pending',
    failing: [],
    checkedAt: '2026-01-01T00:00:00Z',
    stateChangedAt: '2026-01-01T00:00:00Z',
  },
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

describe('TaskCard base mark', () => {
  const card = (kind: NonNullable<Task['baseMark']>['kind']) =>
    render(<TaskCard task={{ ...task, status: 'in_review', delivery: null, baseMark: { kind, text: `text ${kind}`, reason: null } }} onOpen={() => {}} />);
  it.each(['fails', 'claimed', 'claimed_passes'] as const)('%s has a chip', (kind) => {
    card(kind);
    expect(screen.getByText(`text ${kind}`)).toBeTruthy();
  });
  it.each(['passes', 'not_run', 'not_checked'] as const)('%s has none', (kind) => {
    card(kind);
    expect(screen.queryByText(`text ${kind}`)).toBeNull();
  });
});

describe('TaskCard worker host', () => {
  it('names the host its workers run on, and where that comes from', () => {
    const { rerender } = render(<TaskCard task={{ ...task, status: 'queued', delivery: null, targetHost: 'CTX-WS1', workerHost: 'CTX-WS1' }} onOpen={vi.fn()} />);
    expect(screen.getByTitle('Workers for this task run only on CTX-WS1')).toHaveTextContent('CTX-WS1');
    rerender(<TaskCard task={{ ...task, status: 'queued', delivery: null, targetHost: null, workerHost: 'agentvm01' }} onOpen={vi.fn()} />);
    expect(screen.getByTitle('Workers for this task run only on agentvm01 (the workspace default)')).toBeInTheDocument();
    rerender(<TaskCard task={{ ...task, status: 'queued', delivery: null }} onOpen={vi.fn()} />);
    expect(screen.queryByTitle(/run only on/)).toBeNull();
  });
});

describe('TaskCard keyboard handling', () => {
  it('opens on Enter and Space on the card itself and prevents default scroll on Space', () => {
    const onOpen = vi.fn();
    render(<TaskCard task={task} onOpen={onOpen} />);
    const card = screen.getByRole('button', { name: /Fix keyboard handling/ });

    const enterEv = createEvent.keyDown(card, { key: 'Enter', cancelable: true });
    fireEvent(card, enterEv);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith('AF-10');

    const spaceEv = createEvent.keyDown(card, { key: ' ', cancelable: true });
    fireEvent(card, spaceEv);
    expect(spaceEv.defaultPrevented).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('ignores Enter and Space pressed on a nested link inside the card', () => {
    const onOpen = vi.fn();
    render(<TaskCard task={task} onOpen={onOpen} />);
    const prLink = screen.getByRole('link', { name: /PR #10/ });

    fireEvent.keyDown(prLink, { key: 'Enter' });
    fireEvent.keyDown(prLink, { key: ' ' });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('shows live phase and stale state directly on an in_progress card', () => {
    const inProgress: Task = {
      ...task,
      status: 'in_progress',
      claimedBy: 'agentfactory#AF-10-a1',
      claimedAt: new Date(Date.now() - 120_000).toISOString(),
      delivery: null,
    };
    const now = Date.now();
    const { rerender } = render(
      <TaskCard
        task={inProgress}
        onOpen={vi.fn()}
        liveAgent={{
          agentSessionId: 1,
          key: 'AF-10',
          title: inProgress.title,
          status: 'in_progress',
          workspace: 'default',
          stage: 'implementation',
          label: 'agentfactory#AF-10-a1',
          host: 'agentvm01',
          phase: 'Running verify tests',
          phaseAt: new Date(now - 5_000).toISOString(),
          startedAt: new Date(now - 90_000).toISOString(),
          heartbeatAt: new Date(now - 5_000).toISOString(),
          tokensIn: null,
          tokensOut: null,
          recent: [],
        }}
      />,
    );
    expect(screen.getByText('Running verify tests')).toBeInTheDocument();

    rerender(
      <TaskCard
        task={inProgress}
        onOpen={vi.fn()}
        liveAgent={{
          agentSessionId: 1,
          key: 'AF-10',
          title: inProgress.title,
          status: 'in_progress',
          workspace: 'default',
          stage: 'implementation',
          label: 'agentfactory#AF-10-a1',
          host: 'agentvm01',
          phase: 'Waiting on server',
          phaseAt: new Date(now - 600_000).toISOString(),
          startedAt: new Date(now - 900_000).toISOString(),
          heartbeatAt: new Date(now - 600_000).toISOString(),
          tokensIn: null,
          tokensOut: null,
          recent: [],
        }}
      />,
    );
    expect(screen.getByText('Waiting on server')).toBeInTheDocument();
    expect(screen.getByText(/stale ·/)).toBeInTheDocument();
  });
});
