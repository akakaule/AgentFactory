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
});
