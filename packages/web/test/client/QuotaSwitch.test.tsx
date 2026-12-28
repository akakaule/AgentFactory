import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskCard } from '../../client/src/components/TaskCard.js';
import { WorkspaceSettings } from '../../client/src/components/WorkspaceSettings.js';
import { BoardView } from '../../client/src/views/BoardView.js';
import type { AgentSessionView, QuotaWait, Task, Workspace } from '../../client/src/types.js';

vi.mock('../../client/src/api.js', () => ({
  api: {
    listAgents: vi.fn().mockResolvedValue([]),
    updateWorkspace: vi.fn().mockResolvedValue({}),
    getAgentModels: vi.fn().mockResolvedValue({
      settings: { global: {}, workspaces: {} }, defaults: {},
      catalog: [
        { engine: 'claude', id: 'claude-opus-5-6', label: 'Opus 5.6' },
        { engine: 'codex', id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
        { engine: 'antigravity', id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
      ],
    }),
    setAgentModels: vi.fn(),
    getQuota: vi.fn().mockResolvedValue({ engines: ['claude', 'codex'], alertAt: [80, 95], entries: [], fallbacks: {}, waits: [] }),
    setQuotaFallbacks: vi.fn().mockResolvedValue({ fallbacks: {} }),
    getIntakeSettings: vi.fn().mockResolvedValue({
      mode: 'off', workspaces: [], sendWorkspacePolicy: false, settleSeconds: 0, maxPerTick: 5, maxAttempts: 3,
      readinessNeedsAttention: true, readinessThreshold: 0.6, architecturalNeedsAttention: true, riskAttentionLevel: 'high',
      maxHoldMinutes: 10, skipSpec: false, skipSpecMaxComplexity: 'small', skipSpecMaxRisk: 'low', skipSpecMinReadiness: 0.8,
      queueGate: 'block', queueRequiresAssessment: false, autoApproveWorkspaces: [], autoApproveMaxRisk: 'medium', autoApproveMaxComplexity: 'medium',
    }),
    setIntakeSettings: vi.fn(),
    diagnoseWorkspace: vi.fn(),
  },
}));
import { api } from '../../client/src/api.js';

const task = (over: Partial<Task> = {}): Task => ({
  id: 1, key: 'AF-10', title: 'Quota card', spec: 'Spec text', acceptanceCriteria: 'AC',
  status: 'queued', stage: 'implementation', kind: 'code', resultSummary: null, stakeholderSummary: null,
  seq: 1, workspace: 'demo', unmetDependencyCount: 0, claimedBy: null, claimedAt: null, archivedAt: null,
  aiReview: null, reviewBrief: null, failure: null, failureTriage: null, delivery: null, intake: null,
  createdAt: '2026-12-28T08:00:00Z', updatedAt: '2026-12-28T08:00:00Z', ...over,
});

const ws: Workspace = {
  id: 1, name: 'demo', repoPath: '/repo/demo', createdAt: '2026-12-28T08:00:00Z',
  policy: null, verifyCommand: null, hasPat: false, promptOverrides: {},
};

describe('TaskCard quota chips', () => {
  it('shows the waits chip for queued worker and due review waits', () => {
    const wait: QuotaWait = {
      host: 'pc1', taskKey: 'AF-10', role: 'worker', engine: 'antigravity',
      pool: 'Gemini Models', resetsAt: '2026-12-28T10:39:00Z', freshUntil: '2099-01-01T00:00:00Z',
    };
    const { rerender } = render(<TaskCard task={task()} onOpen={() => {}} quotaWait={wait} />);
    const waitChip = screen.getByText(/Waits for Antigravity quota/);
    expect(waitChip.textContent).not.toContain('now');
    expect(waitChip.textContent).toMatch(/· .*\d{2}[:.]\d{2}/);

    rerender(<TaskCard task={task({ status: 'in_review' })} onOpen={() => {}} quotaWait={{ ...wait, role: 'review', engine: 'codex' }} />);
    expect(screen.getByText(/Review waits for Codex quota/)).toBeInTheDocument();
  });

  it('shows the instead-of chip for switched worker runs and keeps it visible on cards in review', () => {
    const sw = {
      engine: 'claude' as const, model: 'claude-opus-5-6',
      fromEngine: 'antigravity' as const, fromModel: 'gemini-4-neon',
      role: 'worker' as const, resetsAt: '2026-12-28T10:39:00Z',
    };
    const { rerender } = render(<TaskCard task={task({ status: 'in_progress', quotaSwitch: sw })} onOpen={() => {}} />);
    expect(screen.getByText('Opus 5.6 instead of Gemini 4 Neon')).toBeInTheDocument();

    rerender(<TaskCard task={task({ status: 'in_review', quotaSwitch: sw })} onOpen={() => {}} />);
    expect(screen.getByText('Opus 5.6 instead of Gemini 4 Neon')).toBeInTheDocument();
  });

  it('names non-quota waits honestly without claiming no other model exists', () => {
    const sameModelWait: QuotaWait = {
      host: 'pc1', taskKey: 'AF-10', role: 'review', engine: 'codex',
      pool: 'same_model', resetsAt: null, freshUntil: '2099-01-01T00:00:00Z',
    };
    const workerWait: QuotaWait = {
      host: 'pc1', taskKey: 'AF-10', role: 'worker', engine: 'codex',
      pool: 'codex', resetsAt: '2026-12-28T10:39:00Z', freshUntil: '2099-01-01T00:00:00Z',
    };
    const live = { key: 'AF-10', startedAt: '2026-12-28T09:00:00Z', heartbeatAt: '2026-12-28T09:01:00Z', phase: 'working', stale: false } as unknown as AgentSessionView;

    const { rerender } = render(<TaskCard task={task({ status: 'in_review' })} onOpen={() => {}} quotaWait={sameModelWait} />);
    const chip = screen.getByText('Review waits: no usable model left');
    expect(chip.textContent).not.toMatch(/no other model/i);
    expect(chip.getAttribute('title')).not.toMatch(/no other model/i);
    expect(chip.getAttribute('title')).toMatch(/activity/i);

    // Cached worker wait must not show on an in_progress card (e.g. alongside "working")
    rerender(<TaskCard task={task({ status: 'in_progress' })} onOpen={() => {}} quotaWait={workerWait} liveAgent={live} />);
    expect(screen.queryByText(/Waits for/i)).toBeNull();
  });

  it('hides cached review waits through BoardView when a review session is live', async () => {
    const reviewWait: QuotaWait = {
      host: 'pc1', taskKey: 'AF-10', role: 'review', engine: 'codex',
      pool: 'codex', resetsAt: '2026-12-28T10:39:00Z', freshUntil: '2099-01-01T00:00:00Z',
    };
    const live = { key: 'AF-10', startedAt: '2026-12-28T09:00:00Z', heartbeatAt: '2026-12-28T09:01:00Z', phase: 'reviewing', stale: false } as unknown as AgentSessionView;
    vi.mocked(api.listAgents).mockResolvedValueOnce([live]);
    render(<BoardView tasks={[task({ status: 'in_review' })]} quotaWaits={[reviewWait]} onSelect={() => {}} />);
    await waitFor(() => expect(api.listAgents).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText(/Review waits/i)).toBeNull());
  });
});

describe('WorkspaceSettings — When quota runs out editor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getQuota).mockResolvedValue({ engines: ['claude', 'codex'], alertAt: [80, 95], entries: [], fallbacks: {}, waits: [] });
    vi.mocked(api.setQuotaFallbacks).mockImplementation(async (workspace, fallbacks) => ({ fallbacks: { [workspace]: fallbacks } }));
  });

  it('adds, reorders, validates duplicates, and saves workspace quota fallbacks', async () => {
    const user = userEvent.setup();
    render(<WorkspaceSettings workspace={ws} workspaces={[ws]} taskCount={1} credential={undefined} onCheck={async () => {}} onSaved={() => {}} />);

    const add = await screen.findByRole('button', { name: '+ Add fallback' });
    await user.click(add);
    await user.selectOptions(screen.getByLabelText('Quota fallback 1 model'), 'gpt-6.3-astra');
    await user.click(add);
    // switch fallback 2 to Claude Opus 5.6 and move it up to #1
    await user.click(screen.getAllByRole('button', { name: 'Claude' }).at(-1)!);
    await user.selectOptions(screen.getByLabelText('Quota fallback 2 model'), 'claude-opus-5-6');
    await user.click(screen.getByRole('button', { name: 'Move fallback 2 up' }));

    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.setQuotaFallbacks).toHaveBeenCalledWith('demo', [
      { engine: 'claude', model: 'claude-opus-5-6' },
      { engine: 'codex', model: 'gpt-6.3-astra' },
    ]));
  });

  it('blocks saving duplicate or invalid fallback entries', async () => {
    const user = userEvent.setup();
    render(<WorkspaceSettings workspace={ws} workspaces={[ws]} taskCount={1} credential={undefined} onCheck={async () => {}} onSaved={() => {}} />);

    const add = await screen.findByRole('button', { name: '+ Add fallback' });
    await user.click(add); // codex default
    await user.click(add); // antigravity default
    await user.click(screen.getAllByRole('button', { name: 'Codex' }).at(-1)!); // duplicate codex default
    expect(screen.getByRole('alert')).toHaveTextContent('Two fallbacks use the same engine and model.');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('keeps the fallback list uneditable until loaded, offers retry on load error, and never saves an unread list', async () => {
    const user = userEvent.setup();
    let resolveQuota!: (v: Awaited<ReturnType<typeof api.getQuota>>) => void;
    vi.mocked(api.getQuota).mockReturnValueOnce(new Promise((r) => { resolveQuota = r; }));
    const { unmount } = render(<WorkspaceSettings workspace={ws} workspaces={[ws]} taskCount={1} credential={undefined} onCheck={async () => {}} onSaved={() => {}} />);
    await screen.findByText(/Agent models/);
    expect(screen.queryByRole('button', { name: '+ Add fallback' })).toBeNull();
    expect(screen.getByText(/Loading quota fallbacks/i)).toBeInTheDocument();
    // Changing another workspace setting while quota is unread must NOT send setQuotaFallbacks
    await user.type(screen.getByLabelText('Engineering policy'), 'strict');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.updateWorkspace).toHaveBeenCalled());
    expect(api.setQuotaFallbacks).not.toHaveBeenCalled();
    resolveQuota({ engines: ['claude', 'codex'], alertAt: [80, 95], entries: [], fallbacks: { demo: [{ engine: 'codex' }] }, waits: [] });
    unmount();

    // Failed load says so and offers retry; retrying loads the list
    vi.clearAllMocks();
    vi.mocked(api.getQuota)
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ engines: ['claude', 'codex'], alertAt: [80, 95], entries: [], fallbacks: { demo: [{ engine: 'codex' }] }, waits: [] });
    render(<WorkspaceSettings workspace={ws} workspaces={[ws]} taskCount={1} credential={undefined} onCheck={async () => {}} onSaved={() => {}} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/network down/i);
    expect(screen.queryByRole('button', { name: '+ Add fallback' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: '+ Add fallback' })).toBeInTheDocument();
    expect(screen.getByText('Fallback 1')).toBeInTheDocument();
  });

  it('locks fallback editing during a save and sends only setQuotaFallbacks when only fallbacks changed', async () => {
    const user = userEvent.setup();
    let resolveSave!: (v: { fallbacks: Record<string, { engine: 'claude' | 'codex' | 'antigravity'; model?: string }[]> }) => void;
    vi.mocked(api.setQuotaFallbacks).mockReturnValueOnce(new Promise((r) => { resolveSave = r; }));
    render(<WorkspaceSettings workspace={ws} workspaces={[ws]} taskCount={1} credential={undefined} onCheck={async () => {}} onSaved={() => {}} />);

    const add = await screen.findByRole('button', { name: '+ Add fallback' });
    await user.click(add);
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    // While save is in flight, fallback controls are disabled
    expect(screen.getByRole('button', { name: '+ Add fallback' })).toBeDisabled();
    expect(screen.getByLabelText('Quota fallback 1 model')).toBeDisabled();
    resolveSave({ fallbacks: { demo: [{ engine: 'codex' }] } });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull());

    // Only setQuotaFallbacks was called — updateWorkspace was NOT called alongside it
    expect(api.setQuotaFallbacks).toHaveBeenCalledTimes(1);
    expect(api.updateWorkspace).not.toHaveBeenCalled();
  });
});
