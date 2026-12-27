import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MODEL_CATALOG } from '@agentfactory/core';
import { AgentModelsPanel } from '../../client/src/components/AgentModelsPanel.js';
import { WorkspaceSettings } from '../../client/src/components/WorkspaceSettings.js';
import type { AgentModelsView, Workspace } from '../../client/src/types.js';

const CATALOG = [
  { engine: 'claude' as const, id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { engine: 'claude' as const, id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { engine: 'codex' as const, id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
];

const view = (over: Partial<AgentModelsView> = {}): AgentModelsView => ({
  settings: {
    global: {
      stages: { description: { engine: 'claude', model: 'claude-opus-5-5', effort: 'high' } },
      reviewers: [{ engine: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, { engine: 'claude', model: 'claude-opus-5-5', effort: 'high' }],
    },
    workspaces: { 'kl-dis': { feedbackEval: { engine: 'codex' } } },
  },
  defaults: {
    dispatcher: { kind: 'dispatcher', at: '2026-10-23T08:00:00.000Z', roles: { stages: { implementation: { engine: 'claude', model: 'claude-sonnet-5-5', extraArgs: ['--verbose'] } } } },
  },
  catalog: CATALOG,
  ...over,
});

vi.mock('../../client/src/api.js', () => ({
  api: {
    getAgentModels: vi.fn(),
    setAgentModels: vi.fn(),
    updateWorkspace: vi.fn().mockResolvedValue({}),
    createWorkspace: vi.fn().mockResolvedValue({}),
    getIntakeSettings: vi.fn().mockRejectedValue(new Error('not needed here')),
  },
}));
import { api } from '../../client/src/api.js';
const mocked = api as unknown as Record<'getAgentModels' | 'setAgentModels' | 'updateWorkspace', ReturnType<typeof vi.fn>>;
const sentDoc = () => mocked.setAgentModels.mock.calls[0]![0];

const ENGINES_ON = { claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } };

describe('Agents › Models tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.getAgentModels.mockResolvedValue(view());
    mocked.setAgentModels.mockImplementation(async (doc) => view({ settings: doc }));
  });

  it('renders board settings, file defaults with their supervisor, and the command preview', async () => {
    render(<AgentModelsPanel engines={ENGINES_ON} onClose={() => {}} />);
    const spec = await screen.findByRole('region', { name: 'Spec' });
    expect(within(spec).getByText('set on board')).toBeTruthy();
    expect(within(spec).getByText('claude -p --model claude-opus-5-5 --effort high')).toBeTruthy();
    expect(within(spec).getByRole('button', { name: 'Use config file' })).toBeTruthy();

    const impl = screen.getByRole('region', { name: 'Implementation' });
    expect(within(impl).getByText('from dispatcher.config.json · dispatcher')).toBeTruthy();
    expect(within(impl).getByText('claude -p --model claude-sonnet-5-5')).toBeTruthy();
    expect(within(impl).getByText('--verbose')).toBeTruthy(); // the stage args a board setting would drop
    expect(within(impl).queryByRole('button', { name: 'Use config file' })).toBeNull();

    const review = screen.getByRole('region', { name: 'Review' });
    expect(within(review).getByText('codex exec -m gpt-6.1-sol -c model_reasoning_effort="high"')).toBeTruthy();
    // no reviewer supervisor has reported: the source says so
    expect(screen.getByRole('region', { name: 'Change visualization' }).textContent).toContain('no supervisor has reported yet');
  });

  it('shows what happens when an engine is switched off', async () => {
    render(<AgentModelsPanel engines={{ claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } }} onClose={() => {}} />);
    const review = await screen.findByRole('region', { name: 'Review' });
    expect(within(review).getByRole('note').textContent).toContain('Codex is switched off: this reviewer is skipped and Claude · Opus 5.5 · high reviews alone');
    const user = userEvent.setup();
    const impl = screen.getByRole('region', { name: 'Implementation' });
    await user.click(within(impl).getByRole('button', { name: 'Codex' }));
    expect(within(impl).getByRole('note').textContent).toContain('runs on Claude at its default model');
  });

  it('suppresses the reviewer off warning when showing the placeholder (no report or varying files)', async () => {
    const codexOff = { claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } };
    mocked.getAgentModels.mockResolvedValueOnce(view({
      settings: { global: {}, workspaces: {} },
      defaults: {
        r1: { kind: 'reviewer', at: '2026-10-23T08:00:00.000Z', roles: { reviewers: [{ engine: 'claude', model: 'claude-opus-5-5' }] } },
        r2: { kind: 'reviewer', at: '2026-10-23T08:00:00.000Z', roles: { reviewers: [{ engine: 'claude', model: 'claude-sonnet-5-5' }] } },
      },
    }));
    const { unmount } = render(<AgentModelsPanel engines={codexOff} onClose={() => {}} />);
    const review = await screen.findByRole('region', { name: 'Review' });
    expect(within(review).queryByRole('note')).toBeNull();
    unmount();

    mocked.getAgentModels.mockResolvedValueOnce(view({
      settings: { global: {}, workspaces: {} },
      defaults: { r1: { kind: 'reviewer', at: '2026-10-23T08:00:00.000Z', roles: { reviewers: [{ engine: 'codex' }] } } },
    }));
    render(<AgentModelsPanel engines={codexOff} onClose={() => {}} />);
    const reviewKnown = await screen.findByRole('region', { name: 'Review' });
    expect(within(reviewKnown).getByRole('note').textContent)
      .toBe('Codex is switched off: the config file decides whether another engine takes over or reviews wait.');
  });

  it('Save sends the whole document, with the workspace overrides as loaded', async () => {
    const user = userEvent.setup();
    render(<AgentModelsPanel engines={ENGINES_ON} onClose={() => {}} />);
    const impl = await screen.findByRole('region', { name: 'Implementation' });
    await user.click(within(impl).getByRole('button', { name: 'medium' }));
    expect(screen.getByText('1 unsaved change')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(mocked.setAgentModels).toHaveBeenCalledTimes(1));
    expect(sentDoc()).toEqual({
      global: {
        stages: {
          description: { engine: 'claude', model: 'claude-opus-5-5', effort: 'high' },
          implementation: { engine: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' },
        },
        reviewers: view().settings.global.reviewers,
      },
      workspaces: { 'kl-dis': { feedbackEval: { engine: 'codex' } } },
    });
    expect(await screen.findByText('Saved')).toBeTruthy();
  });

  it('shows a previously custom model id as its catalog entry and saves it unaltered', async () => {
    const savedDoc = {
      global: {
        stages: { description: { engine: 'claude' as const, model: 'claude-opus-5-6', effort: 'high' as const } },
        reviewers: [{ engine: 'codex' as const, model: 'gpt-6.3-astra', effort: 'high' as const }],
      },
      workspaces: { 'kl-dis': { feedbackEval: { engine: 'codex' as const } } },
    };
    const panelView = view({ settings: savedDoc, catalog: [...MODEL_CATALOG] });
    mocked.getAgentModels.mockResolvedValue(panelView);
    mocked.setAgentModels.mockImplementation(async (doc) => view({ settings: doc, catalog: [...MODEL_CATALOG] }));

    const user = userEvent.setup();
    render(<AgentModelsPanel engines={ENGINES_ON} onClose={() => {}} />);
    await screen.findByRole('region', { name: 'Spec' });

    const specSelect = screen.getByLabelText('Spec model') as HTMLSelectElement;
    expect(specSelect.value).toBe('claude-opus-5-6');
    expect(specSelect.selectedOptions[0]?.textContent).toBe('Opus 5.6 (claude-opus-5-6)');
    expect(screen.queryByLabelText('Spec custom model id')).toBeNull();

    const reviewerSelect = screen.getByLabelText('Reviewer 1 model') as HTMLSelectElement;
    expect(reviewerSelect.value).toBe('gpt-6.3-astra');
    expect(reviewerSelect.selectedOptions[0]?.textContent).toBe('GPT-6.3 Astra (gpt-6.3-astra)');
    expect(screen.queryByLabelText('Reviewer 1 custom model id')).toBeNull();

    expect(screen.getByText('No unsaved changes')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);

    // Saving an unrelated change keeps the previously custom profiles intact
    const impl = screen.getByRole('region', { name: 'Implementation' });
    await user.click(within(impl).getByRole('button', { name: 'medium' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocked.setAgentModels).toHaveBeenCalledTimes(1));
    expect(sentDoc().global.stages.description).toEqual({ engine: 'claude', model: 'claude-opus-5-6', effort: 'high' });
    expect(sentDoc().global.reviewers).toEqual([{ engine: 'codex', model: 'gpt-6.3-astra', effort: 'high' }]);
  });

  it('blocks Save on an unsafe custom model id', async () => {
    const user = userEvent.setup();
    render(<AgentModelsPanel engines={ENGINES_ON} onClose={() => {}} />);
    await screen.findByRole('region', { name: 'Spec' });
    await user.selectOptions(screen.getByLabelText('Spec model'), 'Custom model id…');
    const input = screen.getByLabelText('Spec custom model id');
    await user.clear(input);
    await user.type(input, 'bad id&x');
    expect(screen.getByRole('alert').textContent).toContain('letters, digits');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('Reset to config files clears the global layer after an in-page confirm', async () => {
    const user = userEvent.setup();
    render(<AgentModelsPanel engines={ENGINES_ON} onClose={() => {}} />);
    await user.click(await screen.findByRole('button', { name: 'Reset to config files' }));
    expect(mocked.setAgentModels).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(mocked.setAgentModels).toHaveBeenCalledTimes(1));
    expect(sentDoc()).toEqual({ global: {}, workspaces: { 'kl-dis': { feedbackEval: { engine: 'codex' } } } });
  });

  it('Save re-reads the document and replaces only the global layer (a concurrent workspace save survives)', async () => {
    const user = userEvent.setup();
    render(<AgentModelsPanel engines={ENGINES_ON} onClose={() => {}} />);
    const impl = await screen.findByRole('region', { name: 'Implementation' });
    // meanwhile another editor saved a workspace override
    const newer = view();
    newer.settings.workspaces = { 'kl-dis': { feedbackEval: { engine: 'codex' } }, other: { visualization: { engine: 'claude' } } };
    mocked.getAgentModels.mockResolvedValue(newer);
    await user.click(within(impl).getByRole('button', { name: 'medium' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocked.setAgentModels).toHaveBeenCalledTimes(1));
    expect(sentDoc().workspaces).toEqual(newer.settings.workspaces);
    expect(sentDoc().global.stages.implementation).toEqual({ engine: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' });
  });

  it('blocks Save on more than 4 reviewers (e.g. a 5-entry list inherited from the file)', async () => {
    const five = ['a', 'b', 'c', 'd', 'e'].map((m) => ({ engine: 'claude' as const, model: `m-${m}` }));
    mocked.getAgentModels.mockResolvedValue(view({
      settings: { global: {}, workspaces: {} },
      defaults: { reviewer: { kind: 'reviewer', at: '2026-10-23T08:00:00.000Z', roles: { reviewers: five } } },
    }));
    const user = userEvent.setup();
    render(<AgentModelsPanel engines={ENGINES_ON} onClose={() => {}} />);
    const review = await screen.findByRole('region', { name: 'Review' });
    await user.click(within(review).getAllByRole('button', { name: 'high' })[0]!);
    expect(within(review).getByRole('alert').textContent).toContain('At most 4 reviewers');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('adds and removes reviewers (at most 4)', async () => {
    const user = userEvent.setup();
    render(<AgentModelsPanel engines={ENGINES_ON} onClose={() => {}} />);
    const review = await screen.findByRole('region', { name: 'Review' });
    const add = within(review).getByRole('button', { name: '+ Add reviewer' });
    await user.click(add);
    await user.click(within(review).getAllByRole('button', { name: 'Remove' })[0]!);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocked.setAgentModels).toHaveBeenCalled());
    expect(sentDoc().global.reviewers).toEqual([{ engine: 'claude', model: 'claude-opus-5-5', effort: 'high' }, { engine: 'codex' }]);
  });

  it('shows the actual Plan stage profile instead of "same as Spec" when Plan differs', async () => {
    const planText = async (v: AgentModelsView) => {
      mocked.getAgentModels.mockResolvedValueOnce(v);
      const { unmount } = render(<AgentModelsPanel engines={ENGINES_ON} onClose={() => {}} />);
      await screen.findByRole('region', { name: 'Spec' });
      const text = screen.getByText(/^Plan stage \(legacy\):/).textContent;
      unmount();
      return text;
    };

    // stored board plan differs from Spec
    expect(await planText(view({
      settings: {
        global: { stages: { description: { engine: 'claude', model: 'claude-opus-5-5' }, plan: { engine: 'codex', model: 'gpt-6.1-sol', effort: 'medium' } } },
        workspaces: {},
      },
    }))).toBe('Plan stage (legacy): Codex · GPT-6.1 Sol · medium (set on board).');

    // neither set on board; config file sets a different Plan stage
    expect(await planText(view({
      settings: { global: {}, workspaces: {} },
      defaults: {
        dispatcher: {
          kind: 'dispatcher', at: '2026-10-23T08:00:00.000Z',
          roles: {
            stages: {
              description: { engine: 'claude', model: 'claude-opus-5-5' },
              plan: { engine: 'codex', model: 'gpt-6.1-sol' },
            },
          },
        },
      },
    }))).toBe('Plan stage (legacy): Codex · GPT-6.1 Sol (from dispatcher.config.json · dispatcher).');

    // board Spec set, Plan unset -> inherits Spec
    expect(await planText(view())).toBe('Plan stage (legacy): same as Spec.');

    // neither set on board; config file uses identical Spec and Plan
    expect(await planText(view({
      settings: { global: {}, workspaces: {} },
      defaults: {
        dispatcher: {
          kind: 'dispatcher', at: '2026-10-23T08:00:00.000Z',
          roles: {
            stages: {
              description: { engine: 'claude', model: 'claude-sonnet-5-5' },
              plan: { engine: 'claude', model: 'claude-sonnet-5-5' },
            },
          },
        },
      },
    }))).toBe('Plan stage (legacy): same as Spec.');

    // neither set on board and no dispatcher reported -> does not claim same as Spec
    expect(await planText(view({ settings: { global: {}, workspaces: {} }, defaults: {} })))
      .toBe('Plan stage (legacy): Uses the config file (no supervisor has reported yet).');
  });
});

describe('Workspaces › Agent models', () => {
  const ws = (name: string): Workspace => ({ id: name === 'kl-dis' ? 1 : 2, name, repoPath: `/${name}`, createdAt: '2026-01-01T00:00:00.000Z', policy: null, verifyCommand: null, hasPat: false, promptOverrides: {} });
  const renderSettings = (list: Workspace[]) =>
    render(<WorkspaceSettings workspace={list[0]!} workspaces={list} taskCount={0} credential={undefined} onCheck={vi.fn()} onSaved={() => {}} />);

  beforeEach(() => {
    vi.clearAllMocks();
    mocked.getAgentModels.mockResolvedValue(view());
    mocked.setAgentModels.mockImplementation(async (doc) => view({ settings: doc }));
  });

  it('ticking an override copies the global setting; Save replaces only this workspace\'s entry', async () => {
    const user = userEvent.setup();
    renderSettings([ws('kl-dis'), ws('other')]);
    expect(await screen.findByText('Agent models — 1 of 5 steps overridden')).toBeTruthy();
    expect(screen.getByText('Uses global: Claude · Opus 5.5 · high')).toBeTruthy();

    await user.click(screen.getByLabelText('Override Review for this workspace'));
    // the whole global reviewer list is copied in, editable as a list
    expect(screen.getByText('codex exec -m gpt-6.1-sol -c model_reasoning_effort="high"')).toBeTruthy();
    await user.click(screen.getAllByRole('button', { name: 'Remove' })[0]!);
    await user.click(screen.getByLabelText('Override Implementation for this workspace'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(mocked.setAgentModels).toHaveBeenCalledTimes(1));
    expect(sentDoc()).toEqual({
      global: view().settings.global,
      workspaces: {
        'kl-dis': {
          feedbackEval: { engine: 'codex' },
          reviewers: [{ engine: 'claude', model: 'claude-opus-5-5', effort: 'high' }],
          stages: { implementation: { engine: 'claude', model: 'claude-sonnet-5-5' } }, // copied from the file default
        },
      },
    });
    await waitFor(() => expect(mocked.updateWorkspace).toHaveBeenCalled());
  });

  it('a workspace save re-reads the document and replaces only its own entry', async () => {
    const user = userEvent.setup();
    renderSettings([ws('kl-dis'), ws('other')]);
    await screen.findByText('Agent models — 1 of 5 steps overridden');
    // meanwhile someone saved the global layer and another workspace
    const newer = view();
    newer.settings.global = { consensus: true };
    newer.settings.workspaces = { 'kl-dis': { feedbackEval: { engine: 'codex' } }, other: { visualization: { engine: 'claude' } } };
    mocked.getAgentModels.mockResolvedValue(newer);
    await user.click(screen.getByLabelText('Override Implementation for this workspace'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mocked.setAgentModels).toHaveBeenCalledTimes(1));
    expect(sentDoc().global).toEqual({ consensus: true });
    expect(sentDoc().workspaces.other).toEqual({ visualization: { engine: 'claude' } });
    expect(sentDoc().workspaces['kl-dis'].stages.implementation).toEqual({ engine: 'claude', model: 'claude-sonnet-5-5' });
  });

  it('leaves the model settings alone when the section was not touched', async () => {
    const user = userEvent.setup();
    renderSettings([ws('kl-dis')]);
    await screen.findByText('Agent models — 1 of 5 steps overridden');
    await user.type(screen.getByPlaceholderText(/All new code is TDD/), 'x');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mocked.updateWorkspace).toHaveBeenCalled());
    expect(mocked.setAgentModels).not.toHaveBeenCalled();
  });
});
