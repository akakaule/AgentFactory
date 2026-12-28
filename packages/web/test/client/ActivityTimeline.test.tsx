import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ActivityItem, ActivityList } from '../../client/src/components/detail/ActivityTimeline.js';
import type { Activity } from '../../client/src/types.js';

function base(overrides: Partial<Activity> = {}): Activity {
  return {
    id: 1,
    taskId: 1,
    type: 'comment',
    actor: 'agent',
    fromStatus: null,
    toStatus: null,
    body: 'hello',
    createdAt: '2026-12-11T10:30:00.000Z',
    actorUserId: null,
    actorName: null,
    actorDelegate: null,
    ...overrides,
  };
}

describe('ActivityTimeline', () => {
  it('displays agent engine, model, stage, and role for attributed worker and review entries', () => {
    const entries: Activity[] = [
      base({
        id: 1,
        type: 'result',
        stage: 'description',
        role: 'worker',
        agent: 'claude',
        model: 'claude-fable-5-2',
        body: 'Spec ready',
      }),
      base({
        id: 2,
        type: 'comment',
        stage: 'implementation',
        role: 'review',
        agent: 'antigravity',
        model: 'gemini-4-neon',
        body: 'ai-review/v1 - clean (antigravity)',
      }),
    ];
    const { container } = render(<ActivityList entries={entries} />);
    const lines = [...container.querySelectorAll('.af-tl-line')];
    expect(lines).toHaveLength(2);
    // ActivityList renders newest first
    expect(lines[0]!.querySelector('.who')?.textContent).toBe('Antigravity');
    expect(lines[0]!.querySelector('.af-tl-model')?.textContent).toBe('gemini-4-neon');
    expect(lines[0]!.querySelector('.af-tl-stage')?.textContent).toBe('Implement');
    expect(lines[0]!.querySelector('.af-tl-role')?.textContent).toBe('Review');

    expect(lines[1]!.querySelector('.who')?.textContent).toBe('Claude');
    expect(lines[1]!.querySelector('.af-tl-model')?.textContent).toBe('claude-fable-5-2');
    expect(lines[1]!.querySelector('.af-tl-stage')?.textContent).toBe('Spec');
    expect(lines[1]!.querySelector('.af-tl-role')?.textContent).toBe('Worker');
  });

  it('renders Watcher, Dispatcher (including system-reap), and Consensus reviews without duplicate role text', () => {
    const { container } = render(
      <ActivityList
        entries={[
          base({
            id: 1,
            type: 'status_change',
            actor: 'human',
            fromStatus: 'in_progress',
            toStatus: 'queued',
            body: 'system-reap: released a stranded claim',
            stage: 'implementation',
            role: 'dispatcher',
            agent: null,
            model: null,
          }),
          base({
            id: 2,
            type: 'comment',
            stage: 'description',
            role: 'review',
            agent: null,
            model: 'codex/gpt-6.1-sol (high) + claude/claude-opus-5-5 (high)',
            body: 'ai-review/v2 - clean: 0 confirmed findings',
          }),
          base({
            id: 3,
            type: 'status_change',
            fromStatus: 'delivering',
            toStatus: 'done',
            body: 'PR #12 merged',
            stage: 'implementation',
            role: 'watcher',
            agent: null,
            model: null,
          }),
        ]}
      />,
    );
    const lines = [...container.querySelectorAll('.af-tl-line')];
    // Watcher: who is Watcher, no duplicate role pill
    expect(lines[0]!.querySelector('.who')?.textContent).toBe('Watcher');
    expect(lines[0]!.querySelector('.af-tl-role')).toBeNull();
    expect(lines[0]!.querySelector('.af-tl-stage')?.textContent).toBe('Implement');

    // Consensus: who is Consensus, model lists participants, role pill says Review
    expect(lines[1]!.querySelector('.who')?.textContent).toBe('Consensus');
    expect(lines[1]!.querySelector('.af-tl-model')?.textContent).toBe('codex/gpt-6.1-sol (high) + claude/claude-opus-5-5 (high)');
    expect(lines[1]!.querySelector('.af-tl-role')?.textContent).toBe('Review');

    // System-reap: who is Dispatcher (bot icon), no duplicate role pill
    expect(lines[2]!.querySelector('.who')?.textContent).toBe('Dispatcher');
    expect(lines[2]!.querySelector('.af-tl-role')).toBeNull();
  });

  it('keeps human actor name + delegate and falls back gracefully when attribution is absent', () => {
    const { container } = render(
      <>
        <ActivityItem
          entry={base({
            id: 1,
            actor: 'human',
            actorUserId: 2,
            actorName: 'Alvin',
            actorDelegate: 'Claude Code',
            stage: 'implementation',
            role: null,
            agent: null,
            model: null,
          })}
        />
        <ActivityItem entry={base({ id: 2, actor: 'agent', body: 'legacy row' })} />
      </>,
    );
    const lines = [...container.querySelectorAll('.af-tl-line')];
    expect(lines[0]!.querySelector('.who')?.textContent).toBe('Alvin (via Claude Code)');
    expect(lines[0]!.querySelector('.af-tl-stage')?.textContent).toBe('Implement');
    expect(lines[0]!.querySelector('.af-tl-role')).toBeNull();

    expect(lines[1]!.querySelector('.who')?.textContent).toBe('agent');
    expect(lines[1]!.querySelector('.af-tl-stage')).toBeNull();
    expect(lines[1]!.querySelector('.af-tl-model')).toBeNull();
    expect(screen.getByText('legacy row')).toBeInTheDocument();
  });

  it('hides the supervisor change-text/v1 line before review-revision/v1 in desktop ai-review comments', () => {
    const rev = `review-revision/v1 submission=#3 head=${'a'.repeat(40)}`;
    const v1 = `ai-review/v1 - clean (codex)\nLooks good.\n\nchange-text/v1 {"before":"Hidden before","after":"Hidden after"}\n${rev}`;
    const v2 = `ai-review/v2 - clean: 0 confirmed findings\n\nchange-text/v1 null\n${rev}`;
    const { container } = render(
      <>
        <ActivityItem entry={base({ id: 1, body: v1 })} />
        <ActivityItem entry={base({ id: 2, body: v2 })} />
      </>,
    );
    expect(container.textContent).not.toContain('change-text/v1');
    expect(container.textContent).not.toContain('Hidden before');
    expect(container.textContent).toContain('Looks good.');
  });
});
