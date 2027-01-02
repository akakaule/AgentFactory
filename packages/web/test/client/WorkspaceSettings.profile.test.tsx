import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WorkspaceSettings } from '../../client/src/components/WorkspaceSettings.js';
import type { Workspace, WorkspaceDiagnosis } from '../../client/src/types.js';

vi.mock('../../client/src/api.js', () => ({
  api: {
    updateWorkspace: vi.fn().mockResolvedValue({}),
    getAgentModels: vi.fn().mockResolvedValue({ settings: { global: {}, workspaces: {} }, defaults: {}, catalog: [] }),
    setAgentModels: vi.fn(),
    getIntakeSettings: vi.fn().mockRejectedValue(new Error('not needed here')),
    setIntakeSettings: vi.fn(),
    diagnoseWorkspace: vi.fn(),
  },
}));
import { api } from '../../client/src/api.js';

const ws = (over: Partial<Workspace> = {}): Workspace => ({
  id: 1, name: 'repo-a', repoPath: '/a', createdAt: '2026-01-01T00:00:00.000Z',
  policy: null, verifyCommand: null, hasPat: false, promptOverrides: {},
  baseBranch: null, requiredChecks: null, ciMode: null,
  profile: {
    baseBranch: { value: 'main', source: 'detected' },
    requiredChecks: { value: [], source: 'default' },
    ciMode: { value: 'legacy', source: 'default' },
  },
  ...over,
});
const renderSettings = (w: Workspace) =>
  render(<WorkspaceSettings workspace={w} workspaces={[w]} taskCount={0} credential={undefined} onCheck={vi.fn()} onSaved={() => {}} />);
const save = () => userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
const pick = (group: string, option: string) => userEvent.click(within(screen.getByRole('group', { name: group })).getByRole('button', { name: option }));

describe('WorkspaceSettings — repository profile', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows each effective value and where it comes from', () => {
    renderSettings(ws());
    expect(screen.getByTestId('effective-baseBranch').textContent).toMatch(/main.*Detected/);
    expect(screen.getByTestId('effective-requiredChecks').textContent).toMatch(/none.*Default/);
    expect(screen.getByTestId('effective-ciMode').textContent).toMatch(/legacy.*Default/);
  });

  it('labels configured values as set here and an undetectable branch as unresolved', () => {
    const { unmount } = renderSettings(ws({
      baseBranch: 'develop', requiredChecks: ['build'], ciMode: 'required',
      profile: { baseBranch: { value: 'develop', source: 'configured' }, requiredChecks: { value: ['build'], source: 'configured' }, ciMode: { value: 'required', source: 'configured' } },
    }));
    expect(screen.getByTestId('effective-baseBranch').textContent).toMatch(/develop.*Set here/);
    expect(screen.getByTestId('effective-requiredChecks').textContent).toMatch(/build.*Set here/);
    expect(screen.getByTestId('effective-ciMode').textContent).toMatch(/required.*Set here/);
    expect(screen.getByText(/only they send the task back, and on GitHub the watcher by default merges once the PR is ready \(not a draft\) and they pass/)).toBeInTheDocument();
    unmount();
    renderSettings(ws({ profile: { ...ws().profile!, baseBranch: { value: null, source: 'unresolved' } } }));
    expect(screen.getByTestId('effective-baseBranch').textContent).toMatch(/could not detect/);
  });

  it('saves the profile fields it edited, and only those', async () => {
    const user = userEvent.setup();
    renderSettings(ws());
    await user.type(screen.getByLabelText('Base branch'), 'develop');
    await user.type(screen.getByLabelText('Required checks'), 'build, test');
    await pick('CI mode', 'Only required checks');
    await save();
    expect(api.updateWorkspace).toHaveBeenCalledWith('repo-a', expect.objectContaining({ baseBranch: 'develop', requiredChecks: ['build', 'test'], ciMode: 'required' }));
  });

  it('does not send untouched profile fields', async () => {
    const user = userEvent.setup();
    renderSettings(ws());
    await user.type(screen.getByLabelText('Verify command'), 'npm test');
    await save();
    const body = vi.mocked(api.updateWorkspace).mock.calls[0]![1];
    expect(body).not.toHaveProperty('baseBranch');
    expect(body).not.toHaveProperty('requiredChecks');
    expect(body).not.toHaveProperty('ciMode');
  });

  it('clearing a configured value sends null (back to detected / default)', async () => {
    const user = userEvent.setup();
    renderSettings(ws({ baseBranch: 'develop', ciMode: 'none' }));
    await user.clear(screen.getByLabelText('Base branch'));
    await pick('CI mode', 'Default');
    await save();
    expect(api.updateWorkspace).toHaveBeenCalledWith('repo-a', expect.objectContaining({ baseBranch: null, ciMode: null }));
  });

  it('after a save, the saved values become the baseline: clearing them again sends null', async () => {
    const user = userEvent.setup();
    renderSettings(ws());
    await user.type(screen.getByLabelText('Base branch'), ' develop ');
    await user.type(screen.getByLabelText('Required checks'), 'build,  test');
    await pick('CI mode', 'Only required checks');
    await save();
    expect(api.updateWorkspace).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Base branch').value).toBe('develop'));
    await user.clear(screen.getByLabelText('Base branch'));
    await user.clear(screen.getByLabelText('Required checks'));
    await pick('CI mode', 'Default');
    await save();
    expect(api.updateWorkspace).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.updateWorkspace).mock.calls[1]![1]).toMatchObject({ baseBranch: null, requiredChecks: null, ciMode: null });
  });

  it('the PR creation choice sends false for Never, true for Always and null for Watcher config', async () => {
    renderSettings(ws());
    for (const option of ['Never', 'Always', 'Watcher config']) {
      await pick('Watcher opens PRs', option);
      await save();
      await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull());
    }
    const bodies = vi.mocked(api.updateWorkspace).mock.calls.map((c) => c[1]);
    expect(bodies).toEqual([
      expect.objectContaining({ createPullRequests: false }),
      expect.objectContaining({ createPullRequests: true }),
      expect.objectContaining({ createPullRequests: null }),
    ]);
  });

  it('the default worker host sends the chosen host, then null for any host', async () => {
    const user = userEvent.setup();
    render(<WorkspaceSettings workspace={ws()} workspaces={[ws()]} taskCount={0} credential={undefined} onCheck={vi.fn()} onSaved={() => {}} hosts={['CTX-WS1', 'agentvm01']} />);
    const select = screen.getByRole('combobox', { name: 'Default worker host' });
    expect(select).toHaveValue('');
    await user.selectOptions(select, 'CTX-WS1');
    await save();
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull());
    await user.selectOptions(select, '');
    await save();
    await vi.waitFor(() => expect(vi.mocked(api.updateWorkspace)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.updateWorkspace).mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({ targetHost: 'CTX-WS1' }),
      expect.objectContaining({ targetHost: null }),
    ]);
  });

  it('the Publish local CI status switch sends true, then false', async () => {
    const user = userEvent.setup();
    renderSettings(ws());
    const toggle = screen.getByRole('switch', { name: 'Publish local CI status' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await user.click(toggle);
    await save();
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull());
    await user.click(toggle);
    await save();
    const bodies = vi.mocked(api.updateWorkspace).mock.calls.map((c) => c[1]);
    expect(bodies).toEqual([
      expect.objectContaining({ publishVerificationStatus: true }),
      expect.objectContaining({ publishVerificationStatus: false }),
    ]);
  });

  it('the early draft switch sends true, says who marks it ready, and exists on GitHub only', async () => {
    const user = userEvent.setup();
    const name = { name: 'Open a draft at review' };
    const { unmount } = renderSettings(ws({ remote: { provider: 'github' } }));
    const toggle = screen.getByRole('switch', name);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/After your approval the watcher marks it ready for exactly the approved commit\. It merges only when the watcher is set to merge\./)).toBeInTheDocument();
    await user.click(toggle);
    await save();
    expect(vi.mocked(api.updateWorkspace).mock.calls[0]![1]).toMatchObject({ draftAtReview: true });
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull());
    await pick('Watcher opens PRs', 'Never');
    expect(screen.getByRole('switch', name)).toBeDisabled();
    unmount();
    renderSettings(ws({ remote: { provider: 'azdo', organization: 'o', project: 'p' } }));
    expect(screen.queryByRole('switch', name)).toBeNull();
  });

  it('offers the merge commit check on GitHub once a required check is named, and sends it', async () => {
    const user = userEvent.setup();
    const name = { name: 'Check the merge commit' };
    const { unmount } = renderSettings(ws({ remote: { provider: 'github' } }));
    expect(screen.getByRole('switch', name)).toBeDisabled();
    expect(screen.getByText(/Not configured: name at least one required check/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Required checks'), 'gate');
    await user.click(screen.getByRole('switch', name));
    await save();
    expect(vi.mocked(api.updateWorkspace).mock.calls[0]![1]).toMatchObject({ requiredChecks: ['gate'], verifyMerge: true });
    unmount();
    renderSettings(ws({ remote: { provider: 'azdo', organization: 'o', project: 'p' }, requiredChecks: ['gate'] }));
    expect(screen.getByRole('switch', name)).toBeDisabled();
    expect(screen.getByText(/Not configured: this works only with a GitHub origin/)).toBeInTheDocument();
  });

  it('Run diagnose lists every result with its status and reason', async () => {
    const diagnosis: WorkspaceDiagnosis = {
      workspace: 'repo-a', repoPath: '/a',
      checks: [
        { id: 'repo_path', label: 'Repository path', status: 'ok', reason: 'exists with the exact on-disk case', detail: '/a' },
        { id: 'pat', label: 'Git PAT configured', status: 'not_applicable', reason: 'no workspace PAT stored' },
        { id: 'host_checks', label: 'Host check access', status: 'failed', reason: 'GitHub answered 401' },
      ],
    };
    vi.mocked(api.diagnoseWorkspace).mockResolvedValue(diagnosis);
    const user = userEvent.setup();
    renderSettings(ws());
    await user.click(screen.getByRole('button', { name: 'Run diagnose' }));
    expect(api.diagnoseWorkspace).toHaveBeenCalledWith('repo-a');
    const rows = await screen.findAllByTestId('diagnostic-row');
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toMatch(/Repository path.*exists/);
    expect(rows[1]!.getAttribute('data-status')).toBe('not_applicable');
    expect(rows[2]!.getAttribute('data-status')).toBe('failed');
    expect(rows[2]!.textContent).toMatch(/401/);
  });

  it('shows a diagnose error instead of results', async () => {
    vi.mocked(api.diagnoseWorkspace).mockRejectedValue(new Error('boom'));
    const user = userEvent.setup();
    renderSettings(ws());
    await user.click(screen.getByRole('button', { name: 'Run diagnose' }));
    expect(await screen.findByText(/boom/)).toBeTruthy();
  });
});
