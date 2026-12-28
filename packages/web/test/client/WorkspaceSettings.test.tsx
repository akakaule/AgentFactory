import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WorkspaceSettings } from '../../client/src/components/WorkspaceSettings.js';
import type { CredentialHealthView, IntakeSettings, Workspace } from '../../client/src/types.js';

const intake = (over: Partial<IntakeSettings> = {}): IntakeSettings => ({
  mode: 'advisory', workspaces: ['other'], sendWorkspacePolicy: false, settleSeconds: 0, maxPerTick: 5, maxAttempts: 3,
  readinessNeedsAttention: true, readinessThreshold: 0.6, architecturalNeedsAttention: true, riskAttentionLevel: 'high',
  maxHoldMinutes: 10, skipSpec: false, skipSpecMaxComplexity: 'small', skipSpecMaxRisk: 'low', skipSpecMinReadiness: 0.8,
  queueGate: 'block', queueRequiresAssessment: false, autoApproveWorkspaces: [], autoApproveMaxRisk: 'medium',
  autoApproveMaxComplexity: 'medium', ...over,
});

vi.mock('../../client/src/api.js', () => ({
  api: {
    updateWorkspace: vi.fn().mockResolvedValue({}),
    getAgentModels: vi.fn().mockResolvedValue({ settings: { global: {}, workspaces: {} }, defaults: {}, catalog: [] }),
    setAgentModels: vi.fn(),
    getIntakeSettings: vi.fn(),
    setIntakeSettings: vi.fn(),
    diagnoseWorkspace: vi.fn(),
  },
}));
import { api } from '../../client/src/api.js';

const ws = (over: Partial<Workspace> = {}): Workspace => ({
  id: 1, name: 'repo-a', repoPath: '/a', createdAt: '2026-01-01T00:00:00.000Z',
  policy: null, verifyCommand: null, hasPat: false, promptOverrides: {}, ...over,
});
const noop = () => {};
const renderSettings = (w: Workspace, props: Partial<Parameters<typeof WorkspaceSettings>[0]> = {}) =>
  render(<WorkspaceSettings workspace={w} workspaces={[w]} taskCount={0} credential={undefined}
    onCheck={vi.fn().mockResolvedValue(undefined)} onSaved={noop} {...props} />);
const save = () => userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getIntakeSettings).mockResolvedValue(intake());
  vi.mocked(api.setIntakeSettings).mockImplementation(async (s) => s);
});

describe('WorkspaceSettings — saving', () => {
  it('saves { pat } when a token is entered, and keeps the field masked', async () => {
    const user = userEvent.setup();
    renderSettings(ws());
    expect(screen.getByText('not set')).toBeTruthy();
    const input = screen.getByPlaceholderText('Paste a personal access token') as HTMLInputElement;
    expect(input.type).toBe('password');

    await user.type(input, 'my-secret-pat');
    await save();
    expect(api.updateWorkspace).toHaveBeenCalledWith('repo-a', expect.objectContaining({ pat: 'my-secret-pat' }));
  });

  it('shows "set ✓" + a Clear button when a PAT exists, and Clear sends { pat: null }', async () => {
    const user = userEvent.setup();
    renderSettings(ws({ hasPat: true }));
    expect(screen.getByText('set ✓')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(api.updateWorkspace).toHaveBeenCalledWith('repo-a', { pat: null });
  });

  it('saves an edited repo path', async () => {
    const user = userEvent.setup();
    renderSettings(ws({ repoPath: '/old' }));
    const input = screen.getByLabelText('Repo path');
    await user.clear(input);
    await user.type(input, '/new/path');
    await save();
    expect(api.updateWorkspace).toHaveBeenCalledWith('repo-a', expect.objectContaining({ repoPath: '/new/path' }));
  });

  it('sends promptOverrides when a per-workspace agent-prompt override is entered', async () => {
    const user = userEvent.setup();
    renderSettings(ws());
    await user.type(screen.getByLabelText('override Reviewer'), 'workspace-specific review focus');
    await save();
    expect(api.updateWorkspace).toHaveBeenCalledWith('repo-a', expect.objectContaining({ promptOverrides: { reviewer: 'workspace-specific review focus' } }));
  });

  it('does not touch the PAT when only policy changed (no accidental clear)', async () => {
    const user = userEvent.setup();
    renderSettings(ws({ hasPat: true }));
    await user.type(screen.getByPlaceholderText(/All new code is TDD/), ' extra');
    await save();
    expect(vi.mocked(api.updateWorkspace).mock.calls[0]![1]).not.toHaveProperty('pat');
  });

  it('saves the install command for the base run, and only when it changed', async () => {
    const user = userEvent.setup();
    renderSettings(ws({ verifyCommand: 'npm test' }));
    await user.type(screen.getByLabelText('Install command for the base run'), 'npm ci');
    await save();
    expect(api.updateWorkspace).toHaveBeenLastCalledWith('repo-a', expect.objectContaining({ baseInstallCommand: 'npm ci' }));
    await user.type(screen.getByLabelText('Verify command'), 'x');
    await save();
    expect(vi.mocked(api.updateWorkspace).mock.lastCall![1]).not.toHaveProperty('baseInstallCommand');
  });

  it('keeps the verify command on one line: Enter does not add a newline', async () => {
    const user = userEvent.setup();
    renderSettings(ws());
    await user.type(screen.getByLabelText('Verify command'), 'npm test{Enter} && npm run build');
    await save();
    expect(api.updateWorkspace).toHaveBeenCalledWith('repo-a', expect.objectContaining({ verifyCommand: 'npm test && npm run build' }));
  });
});

describe('WorkspaceSettings — save bar', () => {
  it('appears only with unsaved changes and names each changed field', async () => {
    const user = userEvent.setup();
    renderSettings(ws());
    expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull();

    await user.type(screen.getByLabelText('Verify command'), 'npm test');
    await user.click(within(screen.getByRole('group', { name: 'CI mode' })).getByRole('button', { name: 'Only required checks' }));

    const bar = screen.getByRole('region', { name: 'Unsaved changes' });
    expect(bar.textContent).toMatch(/2 unsaved changes/);
    expect(bar.textContent).toMatch(/Verify command/);
    expect(bar.textContent).toMatch(/CI mode/);
  });

  it('Discard puts every field back and hides the bar', async () => {
    const user = userEvent.setup();
    renderSettings(ws({ verifyCommand: 'npm test' }));
    const verify = screen.getByLabelText('Verify command');
    await user.clear(verify);
    await user.type(verify, 'make');
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect((screen.getByLabelText('Verify command') as HTMLTextAreaElement).value).toBe('npm test');
    expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull();
    expect(api.updateWorkspace).not.toHaveBeenCalled();
  });

  it('reports its dirty state to the page', async () => {
    const onDirtyChange = vi.fn();
    const user = userEvent.setup();
    renderSettings(ws(), { onDirtyChange });
    await user.type(screen.getByPlaceholderText(/All new code is TDD/), 'x');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('says why a switch was refused while there are unsaved changes', async () => {
    const user = userEvent.setup();
    const { rerender } = renderSettings(ws());
    await user.type(screen.getByPlaceholderText(/All new code is TDD/), 'x');
    rerender(<WorkspaceSettings workspace={ws()} workspaces={[ws()]} taskCount={0} credential={undefined}
      onCheck={vi.fn()} onSaved={noop} switchBlocked />);
    expect(screen.getByRole('region', { name: 'Unsaved changes' }).textContent).toMatch(/Save or discard/);
  });
});

describe('WorkspaceSettings — where values come from', () => {
  it('badges set, inherited and default values', () => {
    renderSettings(ws({ verifyCommand: 'npm test', createPullRequests: null, publishVerificationStatus: null }));
    expect(screen.getByTestId('source-verifyCommand').textContent).toBe('Set here');
    expect(screen.getByTestId('source-createPullRequests').textContent).toBe('Inherited');
    expect(screen.getByTestId('source-publishVerificationStatus').textContent).toBe('Default');
    expect(screen.getByText(/on GitHub it merges once the PR is ready \(not a draft\) and checks pass on the approved head\./)).toBeInTheDocument();
  });

  it('the Access card warns about a rejected PAT', () => {
    const credential: CredentialHealthView = {
      workspace: 'repo-a', state: 'failing', status: 'failing', checkedAt: '2026-10-30T13:50:00.000Z',
      failingSince: '2026-10-30T13:50:00.000Z', error: 'fatal', expiresAt: null, expiresInDays: null,
    };
    renderSettings(ws({ hasPat: true }), { credential });
    expect(screen.getByRole('link', { name: /Access.*PAT rejected/ })).toBeTruthy();
  });
});

describe('WorkspaceSettings — Azure DevOps work-item import', () => {
  const ado = { provider: 'azdo' as const, organization: 'kl', project: 'DIS' };

  it('offers the import only for an Azure DevOps origin', () => {
    renderSettings(ws({ remote: { provider: 'github' } }));
    expect(screen.queryByLabelText('Import work items from Azure DevOps')).toBeNull();
    expect(screen.getByText(/Work-item import needs an Azure DevOps origin/)).toBeTruthy();
  });

  it('saves the settings (lists split on commas) when the section is edited', async () => {
    const user = userEvent.setup();
    renderSettings(ws({ remote: ado }));
    expect(screen.getAllByText(/kl \/ DIS/).length).toBeGreaterThan(0);

    await user.click(screen.getByLabelText('Import work items from Azure DevOps'));
    const types = screen.getByLabelText('Work item types');
    await user.clear(types);
    // Pasted: one change, where typing renders the whole form once per letter. The list is typed
    // across its comma, because a field that tidied the list at each change would lose the comma.
    await user.click(types);
    await user.paste('User Story');
    await user.type(types, ', Bug');
    await user.click(screen.getByLabelText('Area path'));
    await user.paste('DIS/Integration');
    await user.click(screen.getByLabelText('Required tag'));
    await user.paste('ai-agent');
    await user.selectOptions(screen.getByLabelText('Start stage'), 'implementation');
    await save();

    expect(api.updateWorkspace).toHaveBeenCalledWith('repo-a', expect.objectContaining({
      adoSync: expect.objectContaining({
        enabled: true, workItemTypes: ['User Story', 'Bug'], states: ['New'], areaPath: 'DIS/Integration',
        requiredTag: 'ai-agent', stage: 'implementation', closeState: 'Closed', maxImportsPerTick: 10,
      }),
    }));
  });

  it('acceptance test: one state for a merged task, and the Done state is not offered', async () => {
    const user = userEvent.setup();
    renderSettings(ws({ remote: ado }));
    await user.click(screen.getByLabelText('Import work items from Azure DevOps'));
    expect(screen.getByLabelText('In review')).toBeTruthy();
    expect(screen.getByLabelText('Done (PR merged)')).toBeTruthy();

    await user.click(screen.getByLabelText('A tester accepts the work after deployment'));
    expect(screen.queryByLabelText('In review')).toBeNull();
    expect(screen.queryByLabelText('Done (PR merged)')).toBeNull();
    expect((screen.getByLabelText('Merged, pipeline started') as HTMLInputElement).value).toBe('Resolved');
    await save();

    expect(api.updateWorkspace).toHaveBeenCalledWith('repo-a', expect.objectContaining({
      adoSync: expect.objectContaining({ enabled: true, acceptanceTest: true, reviewState: 'Resolved', closeState: 'Closed' }),
    }));
  });

  it('leaves adoSync out of the save when the section was not touched, and shows the saved query', async () => {
    const user = userEvent.setup();
    const saved = {
      enabled: true, workItemTypes: ['User Story'], states: ['New'], areaPath: '', iterationPath: '', requiredTag: '', orderBy: '',
      assignTo: '', claimState: 'Active', reviewState: 'Resolved', closeState: 'Closed', markerTag: 'agentfactory',
      stage: 'description' as const, autoQueue: true, maxDescriptionChars: 8000, maxImportsPerTick: 10, acceptanceTest: false,
    };
    renderSettings(ws({ remote: ado, adoSync: saved, adoSyncWiql: 'SELECT [System.Id] FROM WorkItems WHERE x' }));
    expect(screen.getByText('SELECT [System.Id] FROM WorkItems WHERE x')).toBeTruthy();
    expect((screen.getByLabelText('Import work items from Azure DevOps') as HTMLInputElement).checked).toBe(true);

    await user.type(screen.getByPlaceholderText('Paste a personal access token'), 'tok');
    await save();
    expect(vi.mocked(api.updateWorkspace).mock.calls[0]![1]).not.toHaveProperty('adoSync');
  });

  it('after a save the saved settings are the baseline: toggling back sends a new patch', async () => {
    const user = userEvent.setup();
    renderSettings(ws({ remote: ado }));
    const checkbox = screen.getByLabelText('Import work items from Azure DevOps');
    await user.click(checkbox);
    await save();
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull());

    await user.click(checkbox);
    await save();
    expect(api.updateWorkspace).toHaveBeenLastCalledWith('repo-a', expect.objectContaining({
      adoSync: expect.objectContaining({ enabled: false }),
    }));
  });
});

describe('WorkspaceSettings — credential health', () => {
  const health = (over: Partial<CredentialHealthView>): CredentialHealthView => ({
    workspace: 'repo-a', state: 'ok', status: 'ok', checkedAt: new Date(Date.now() - 180_000).toISOString(), failingSince: null,
    error: null, expiresAt: null, expiresInDays: null, ...over,
  });

  it.each([
    [health({}), /works · checked 3m ago/],
    [health({ state: 'expiring', expiresAt: '2026-11-04T12:00:00.000Z', expiresInDays: 5 }), /works · expires in 5d/],
    [health({ state: 'failing', status: 'failing', failingSince: '2026-10-30T13:50:00.000Z', error: 'fatal: Authentication failed' }), /rejected since/],
    [health({ state: 'unreachable', status: 'unreachable', error: 'timed out' }), /couldn't check/],
  ])('badges the PAT with its last check (%#)', (credential, text) => {
    renderSettings(ws({ hasPat: true }), { credential });
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('checks the credential on demand and right after a new PAT is saved', async () => {
    const onCheck = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderSettings(ws({ hasPat: true }), { onCheck });

    await user.click(screen.getByRole('button', { name: 'Check now' }));
    expect(onCheck).toHaveBeenLastCalledWith('repo-a');

    await user.type(screen.getByPlaceholderText('Enter a new PAT to replace the stored one'), 'fresh-pat');
    await save();
    await vi.waitFor(() => expect(onCheck).toHaveBeenCalledTimes(2));
  });

  it('lists the token scopes this workspace needs', async () => {
    const user = userEvent.setup();
    renderSettings(ws({ remote: { provider: 'azdo', organization: 'kl', project: 'DIS' } }));
    const scopes = screen.getByRole('list', { name: 'Token scopes' });
    expect(scopes.textContent).toMatch(/Code \(Read & write\)/);
    expect(within(scopes).getByText(/Work Items/).closest('li')!.getAttribute('data-needed')).toBe('false');
    await user.click(screen.getByLabelText('Import work items from Azure DevOps'));
    expect(within(scopes).getByText(/Work Items/).closest('li')!.getAttribute('data-needed')).toBe('true');
  });
});

describe('WorkspaceSettings — automation', () => {
  it('turning on assessment re-reads the settings and adds only this workspace', async () => {
    const user = userEvent.setup();
    renderSettings(ws());
    const assess = await screen.findByRole('switch', { name: 'Assess tasks here' });
    expect(assess.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('switch', { name: 'Auto-approve clean implementations' })).toBeDisabled();

    await user.click(assess);
    expect(screen.getByRole('region', { name: 'Unsaved changes' }).textContent).toMatch(/Automation/);
    // meanwhile someone opted another workspace in
    vi.mocked(api.getIntakeSettings).mockResolvedValue(intake({ workspaces: ['other', 'third'] }));
    await save();

    await vi.waitFor(() => expect(api.setIntakeSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.setIntakeSettings).mock.calls[0]![0]).toEqual(intake({ workspaces: ['other', 'third', 'repo-a'] }));
  });

  it('turning off assessment also drops auto-approve', async () => {
    vi.mocked(api.getIntakeSettings).mockResolvedValue(intake({ workspaces: ['repo-a'], autoApproveWorkspaces: ['repo-a'] }));
    const user = userEvent.setup();
    renderSettings(ws());
    await user.click(await screen.findByRole('switch', { name: 'Assess tasks here' }));
    expect(screen.getByRole('switch', { name: 'Auto-approve clean implementations' }).getAttribute('aria-checked')).toBe('false');
    await save();
    await vi.waitFor(() => expect(api.setIntakeSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.setIntakeSettings).mock.calls[0]![0]).toMatchObject({ workspaces: [], autoApproveWorkspaces: [] });
  });

  it('leaves the intake settings alone when the section was not touched', async () => {
    const user = userEvent.setup();
    renderSettings(ws());
    await screen.findByRole('switch', { name: 'Assess tasks here' });
    await user.type(screen.getByPlaceholderText(/All new code is TDD/), 'x');
    await save();
    await vi.waitFor(() => expect(api.updateWorkspace).toHaveBeenCalled());
    expect(api.setIntakeSettings).not.toHaveBeenCalled();
  });
});
