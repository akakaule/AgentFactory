import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AgentPromptsModal } from '../../client/src/components/AgentPromptsModal.js';

vi.mock('../../client/src/api.js', () => ({
  api: {
    getAgentPrompts: vi.fn().mockResolvedValue({ reviewer: 'existing reviewer prompt' }),
    setAgentPrompts: vi.fn().mockResolvedValue({}),
    getQuota: vi.fn().mockResolvedValue({ engines: [], alertAt: [80, 95], entries: [] }),
    getEngineSettings: vi.fn().mockResolvedValue({ claude: { enabled: true }, codex: { enabled: false } }),
    setEngineSettings: vi.fn().mockResolvedValue({ claude: { enabled: true }, codex: { enabled: true } }),
    getAgentModels: vi.fn().mockResolvedValue({ settings: { global: {}, workspaces: {} }, defaults: {}, catalog: [] }),
    setAgentModels: vi.fn(),
  },
}));
import { api } from '../../client/src/api.js';

describe('AgentPromptsModal — global agent system prompts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('closes on Escape, like the ✕', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<AgentPromptsModal onClose={onClose} />);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('loads the current global prompts and saves the edited values', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<AgentPromptsModal onClose={onClose} />);
    await user.click(screen.getByRole('tab', { name: 'System prompts' }));

    // pre-filled from getAgentPrompts, editable
    const reviewer = await screen.findByDisplayValue('existing reviewer prompt');
    await user.type(reviewer, ' — be extra critical');
    // a field with no stored value renders blank
    await user.type(screen.getByLabelText('Worker · Implementation'), 'write tests first');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.setAgentPrompts).toHaveBeenCalled());
    const sent = (api.setAgentPrompts as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0] as Record<string, string>;
    expect(sent.reviewer).toBe('existing reviewer prompt — be extra critical');
    expect(sent['worker.implementation']).toBe('write tests first');
    expect(onClose).toHaveBeenCalled();
  });

  it('shows the board engine toggles and applies a change immediately', async () => {
    const user = userEvent.setup();
    render(<AgentPromptsModal onClose={() => {}} />);
    const codex = await screen.findByRole('checkbox', { name: 'Codex enabled' });
    await waitFor(() => expect(codex).not.toBeChecked());
    expect(screen.getByRole('checkbox', { name: 'Claude enabled' })).toBeChecked();
    // a board that never stored the Antigravity key shows it off (opt-in engine)
    expect(screen.getByRole('checkbox', { name: 'Antigravity enabled' })).not.toBeChecked();

    await user.click(codex);
    await waitFor(() => expect(api.setEngineSettings).toHaveBeenCalledWith({ codex: { enabled: true } }));
    // the server's answer is what the UI reflects
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Codex enabled' })).toBeChecked());
    expect(api.setAgentPrompts).not.toHaveBeenCalled();
  });

  it('"Insert example" fills a field with the sample and Save sends it', async () => {
    const user = userEvent.setup();
    render(<AgentPromptsModal onClose={() => {}} />);
    await user.click(screen.getByRole('tab', { name: 'System prompts' }));
    await screen.findByDisplayValue('existing reviewer prompt'); // loaded

    // the Worker · Implementation field starts blank; its Insert-example button fills it
    const implField = screen.getByLabelText('Worker · Implementation') as HTMLTextAreaElement;
    expect(implField.value).toBe('');
    const buttons = screen.getAllByRole('button', { name: 'Insert example' });
    await user.click(buttons[2]!); // order: description, plan, implementation, reviewer, evaluator
    expect(implField.value).toContain('simplest change');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.setAgentPrompts).toHaveBeenCalled());
    const sent = (api.setAgentPrompts as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0] as Record<string, string>;
    expect(sent['worker.implementation']).toContain('simplest change');
  });
});
