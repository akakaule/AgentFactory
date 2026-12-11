import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { TaskMetrics } from '../../client/src/components/TaskMetrics.js';
import type { TaskMetricsView } from '../../client/src/types.js';

const base: TaskMetricsView = {
  queueMin: 12, workMin: 38, reviewMin: 66, blockedMin: 0, deliveringMin: 0,
  rounds: 0, reopened: false, claimCount: 1, doneAt: '2026-06-11T10:00:00.000Z',
  model: null, tokensIn: null, tokensOut: null, costUsd: null,
};

describe('TaskMetrics', () => {
  it('splits the cost per model next to the total', () => {
    render(<TaskMetrics metrics={{ ...base, tokensIn: 8_000_000, tokensOut: 56_000, costUsd: 5.21, model: 'gpt-6.1-sol', costEstimated: true, costByModel: [
      { model: 'claude-opus-5-5', costUsd: 4.75, estimated: false },
      { model: 'gpt-6.1-sol', costUsd: 0.39, estimated: false },
      { model: 'gpt-6-sol', costUsd: 0.07, estimated: true },
    ] }} />);
    const costs = screen.getByRole('group', { name: 'Cost by model' });
    expect(within(costs).getByText('≈$5.21')).toBeInTheDocument();
    expect(within(costs).getByText('claude-opus-5-5').parentElement!.textContent).toBe('claude-opus-5-5 $4.75');
    expect(within(costs).getByText('gpt-6.1-sol').parentElement!.textContent).toBe('gpt-6.1-sol $0.39');
    const estimated = within(costs).getByText('gpt-6-sol').parentElement!;
    expect(estimated.textContent).toBe('gpt-6-sol ≈$0.07');
    expect(estimated.getAttribute('title')).toMatch(/estimated/i);
  });

  it('splits the cost per activity (worker, review, visualization) next to the total', () => {
    render(<TaskMetrics metrics={{ ...base, tokensIn: 100, tokensOut: 10, costUsd: 4.45, costByRole: [
      { role: 'worker', costUsd: 3, estimated: false },
      { role: 'review', costUsd: 1.25, estimated: true },
      { role: null, costUsd: 0.2, estimated: false },
    ] }} />);
    const costs = screen.getByRole('group', { name: 'Cost by activity' });
    expect(within(costs).getByText('Worker').parentElement!.textContent).toBe('Worker $3.00');
    expect(within(costs).getByText('Review').parentElement!.textContent).toBe('Review ≈$1.25');
    expect(within(costs).getByText('Unattributed').parentElement!.textContent).toBe('Unattributed $0.20');
  });

  it('shows no activity split when all cost is one activity', () => {
    render(<TaskMetrics metrics={{ ...base, tokensIn: 100, tokensOut: 10, costUsd: 3, costByRole: [{ role: 'worker', costUsd: 3, estimated: false }] }} />);
    expect(screen.queryByRole('group', { name: 'Cost by activity' })).not.toBeInTheDocument();
  });

  it('marks estimated cost in the token breakdown', () => {
    render(<TaskMetrics metrics={{ ...base, tokensIn: 100, tokensOut: 10, tokenBreakdown: [
      { stage: 'implementation', role: 'review', agent: 'codex', model: 'gpt-6-sol', tokensIn: 100, tokensOut: 10, costUsd: 1.88, costEstimated: true },
    ] }} />);
    fireEvent.click(screen.getByText('Token breakdown'));
    expect(screen.getByRole('row', { name: 'Implementation Review Codex gpt-6-sol 100 10 110 ≈$1.88' })).toBeInTheDocument();
  });

  it('expands usage by stage, agent and model with exact counts and reconciled totals', () => {
    render(<TaskMetrics metrics={{ ...base, tokensIn: 1200, tokensOut: 30, tokenBreakdown: [
      { stage: 'plan', role: 'worker', agent: 'claude', model: 'claude-test', tokensIn: 200, tokensOut: 10, costUsd: 0.5, costEstimated: false },
      { stage: 'implementation', role: 'visualization', agent: 'codex', model: 'gpt-test', tokensIn: 1000, tokensOut: 20, costUsd: null, costEstimated: false },
    ] }} />);
    fireEvent.click(screen.getByText('Token breakdown'));
    const table = screen.getByRole('table', { name: 'Token usage by stage, activity, agent and model' });
    expect(within(table).getByRole('row', { name: 'Plan Worker Claude claude-test 200 10 210 $0.50' })).toBeInTheDocument();
    expect(within(table).getByRole('row', { name: 'Implementation Visualization Codex gpt-test 1,000 20 1,020 n/a' })).toBeInTheDocument();
    expect(within(table).getByRole('row', { name: 'All stages 1,200 30 1,230 $0.50' })).toBeInTheDocument();
    expect(screen.getByText(/Stages are inferred/)).toBeInTheDocument();
  });

  it('shows unknown attribution and output-only usage even when never claimed', () => {
    render(<TaskMetrics metrics={{ ...base, claimCount: 0, tokensOut: 0, tokenBreakdown: [
      { stage: null, role: null, agent: null, model: null, tokensIn: null, tokensOut: 0, costUsd: null, costEstimated: false },
    ] }} />);
    fireEvent.click(screen.getByText('Token breakdown'));
    expect(screen.getByRole('row', { name: 'Unknown Unknown Unknown Unknown n/a 0 0 n/a' })).toBeInTheDocument();
    expect(screen.queryByText(/hasn't been worked/)).not.toBeInTheDocument();
  });

  it('explains missing breakdowns from older servers without inventing rows', () => {
    render(<TaskMetrics metrics={{ ...base, tokensIn: 15 }} />);
    expect(screen.getByText('Token breakdown unavailable for these reports.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows the no-metrics line for a never-claimed task', () => {
    render(<TaskMetrics metrics={{ ...base, claimCount: 0, queueMin: 0, workMin: 0, reviewMin: 0 }} />);
    expect(screen.getByText(/hasn't been worked/)).toBeInTheDocument();
  });

  it('renders the stage legend and reported token/cost chips', () => {
    render(<TaskMetrics metrics={{ ...base, model: 'claude-fable-5', tokensIn: 41000, tokensOut: 9000, costUsd: 0.92 }} />);
    expect(screen.getByText('queued')).toBeInTheDocument();
    expect(screen.getByText('38m')).toBeInTheDocument();
    expect(screen.getByText('first-pass')).toBeInTheDocument();
    expect(screen.getByText('41k')).toBeInTheDocument();
    expect(screen.getByText('claude-fable-5')).toBeInTheDocument();
    expect(screen.getByText(/\$0\.92/)).toBeInTheDocument();
  });

  it('totals the time across every stage in the legend', () => {
    render(<TaskMetrics metrics={{ ...base, blockedMin: 4, deliveringMin: 60 }} />);
    expect(screen.getByText('total').textContent).toBe('total 3h');
  });

  it('labels the total cost, with one model or several', () => {
    const { unmount } = render(<TaskMetrics metrics={{ ...base, model: 'claude-fable-5', tokensIn: 41000, tokensOut: 9000, costUsd: 0.92 }} />);
    expect(screen.getByText('Total').parentElement!.textContent).toBe('Total $0.92 · claude-fable-5');
    unmount();
    render(<TaskMetrics metrics={{ ...base, tokensIn: 100, tokensOut: 10, costUsd: 5.14, costByModel: [
      { model: 'claude-opus-5-5', costUsd: 4.75, estimated: false },
      { model: 'gpt-6.1-sol', costUsd: 0.39, estimated: false },
    ] }} />);
    expect(screen.getByText('Total').parentElement!.textContent).toBe('Total $5.14');
  });

  it('renders dashed n/a chips when nothing was reported', () => {
    render(<TaskMetrics metrics={base} />);
    expect(screen.getByText('tokens n/a')).toBeInTheDocument();
    expect(screen.getByText('cost n/a · not reported')).toBeInTheDocument();
  });

  it('renders the delivering segment when the task waited on PR merge + CI', () => {
    render(<TaskMetrics metrics={{ ...base, deliveringMin: 120 }} />);
    expect(screen.getByText('delivering')).toBeInTheDocument();
    expect(screen.getByText('2h')).toBeInTheDocument();
  });

  it('counts review rounds in the quality chip', () => {
    render(<TaskMetrics metrics={{ ...base, rounds: 2 }} />);
    expect(screen.getByText('2 review rounds')).toBeInTheDocument();
  });
});
