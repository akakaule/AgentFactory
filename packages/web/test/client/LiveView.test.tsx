import { describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LiveView } from '../../client/src/views/LiveView.js';

vi.mock('../../client/src/api.js', () => ({
  api: { listAgents: vi.fn(), listSupervisors: vi.fn().mockResolvedValue([]), addComment: vi.fn().mockResolvedValue({}), reassign: vi.fn().mockResolvedValue({}) },
}));

async function getApiMock() {
  const mod = await import('../../client/src/api.js');
  return mod.api as unknown as {
    listAgents: ReturnType<typeof vi.fn>;
    addComment: ReturnType<typeof vi.fn>;
    reassign: ReturnType<typeof vi.fn>;
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const agent = (over: Record<string, any> = {}) => ({
  agentSessionId: 7, key: 'AF-12', title: 'Build the thing', status: 'in_progress', workspace: 'repo-a', stage: 'implementation',
  label: 'worker-1', phase: 'running build', phaseAt: new Date().toISOString(),
  recent: [{ msg: 'running build', at: new Date().toISOString() }],
  tokensIn: 4100, tokensOut: 900, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(),
  ...over,
});

describe('LiveView', () => {
  it('renders a row per running agent with its current phase', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);

    render(<LiveView onOpen={vi.fn()} />);

    expect(await screen.findByText('Build the thing')).toBeInTheDocument();
    expect(screen.getByText('AF-12')).toBeInTheDocument();
    expect(screen.getByText(/running build/)).toBeInTheDocument();
  });

  it('shows the host each agent runs on, and no host badge when it was not reported', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent({ host: 'agentvm01' }), agent({ key: 'AF-13', title: 'Other', host: null })]);

    render(<LiveView onOpen={vi.fn()} />);

    expect(await screen.findByText('Other')).toBeInTheDocument();
    const badge = screen.getByText('agentvm01');
    expect(badge).toHaveClass('af-hostbadge');
    expect(badge.getAttribute('title')).toBe('Runs on agentvm01');
    expect(document.querySelectorAll('.af-hostbadge')).toHaveLength(1);
  });

  it('shows an empty state when nothing is running', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([]);

    render(<LiveView onOpen={vi.fn()} />);

    expect(await screen.findByText('No agents running')).toBeInTheDocument();
  });

  it('leaves a steering note via addComment', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);
    const user = userEvent.setup();

    render(<LiveView onOpen={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: 'Note' }));
    await user.type(screen.getByPlaceholderText(/Note for the next agent/), 'try the other API');
    await user.click(screen.getByRole('button', { name: 'Send note' }));

    expect(mocked.addComment).toHaveBeenCalledWith('AF-12', 'try the other API');
  });

  it('reassign re-queues the task, but only after a confirm click', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);
    const user = userEvent.setup();

    render(<LiveView onOpen={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: 'Reassign' }));
    expect(mocked.reassign).not.toHaveBeenCalled(); // armed, not fired

    await user.click(screen.getByRole('button', { name: 'Confirm reassign?' }));
    expect(mocked.reassign).toHaveBeenCalledWith('AF-12', 7);
  });

  it('shows why the board refused a reassign, and needs two clicks again', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);
    mocked.reassign.mockReset().mockRejectedValueOnce(new Error('AF-12 was not reassigned: it is no longer in progress (now in_review).'));
    const user = userEvent.setup();

    render(<LiveView onOpen={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: 'Reassign' }));
    await user.click(screen.getByRole('button', { name: 'Confirm reassign?' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('AF-12 was not reassigned: it is no longer in progress (now in_review).');
    expect(screen.getByRole('button', { name: 'Reassign' })).toBeVisible();
    expect(mocked.reassign).toHaveBeenCalledTimes(1);
  });

  it('offers no reassign for a row whose session it cannot name, or whose task is not in progress', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([
      agent({ agentSessionId: undefined, key: 'AF-1' }), // from a board that does not send it
      agent({ agentSessionId: undefined, key: 'AF-2' }),
      agent({ agentSessionId: 9, key: 'AF-3', status: 'blocked' }),
    ]);
    mocked.reassign.mockReset();
    const user = userEvent.setup();

    render(<LiveView onOpen={vi.fn()} />);
    await screen.findByText('AF-3');
    for (const button of screen.getAllByRole('button', { name: 'Reassign' })) {
      expect(button).toBeDisabled();
      await user.click(button);
      await user.click(button);
    }
    expect(screen.getAllByRole('button', { name: 'Reassign' })).toHaveLength(3); // none is armed
    expect(mocked.reassign).not.toHaveBeenCalled();
  });

  it('does not confirm for the next worker on the task what was armed for the one before', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);
    mocked.reassign.mockReset().mockResolvedValue({});
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(await screen.findByRole('button', { name: 'Reassign' }));
      mocked.listAgents.mockResolvedValue([agent({ agentSessionId: 8, label: 'worker-2' })]);
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      await user.click(screen.getByRole('button', { name: /reassign/i }));
      expect(mocked.reassign).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Confirm reassign?' }));
      expect(mocked.reassign).toHaveBeenCalledWith('AF-12', 8);
    } finally { vi.useRealTimers(); }
  });

  it('preserves steering note text and shows an inline error when addComment rejects', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);
    mocked.addComment.mockRejectedValueOnce(new Error('Network down'));
    const user = userEvent.setup();

    render(<LiveView onOpen={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: 'Note' }));
    const box = screen.getByPlaceholderText(/Note for the next agent/) as HTMLTextAreaElement;
    await user.type(box, 'keep this draft');
    await user.click(screen.getByRole('button', { name: 'Send note' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Network down');
    expect(box.value).toBe('keep this draft');
  });
});
