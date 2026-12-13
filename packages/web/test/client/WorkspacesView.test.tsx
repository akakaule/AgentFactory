import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WorkspacesView } from '../../client/src/views/WorkspacesView.js';
import type { CredentialHealthView, Workspace } from '../../client/src/types.js';

vi.mock('../../client/src/api.js', () => ({
  api: {
    createWorkspace: vi.fn().mockResolvedValue({}),
    updateWorkspace: vi.fn().mockResolvedValue({}),
    getAgentModels: vi.fn().mockResolvedValue({ settings: { global: {}, workspaces: {} }, defaults: {}, catalog: [] }),
    getIntakeSettings: vi.fn().mockRejectedValue(new Error('not needed here')),
  },
}));
import { api } from '../../client/src/api.js';

const ws = (id: number, name: string, over: Partial<Workspace> = {}): Workspace => ({
  id, name, repoPath: `/git/${name}`, createdAt: '2026-01-01T00:00:00.000Z',
  policy: null, verifyCommand: null, hasPat: false, promptOverrides: {}, ...over,
});
const list = [
  ws(1, 'default'),
  ws(2, 'nimbus', { remote: { provider: 'azdo', organization: 'org', project: 'NimBus' } }),
  ws(3, 'agentfactory', { remote: { provider: 'github' } }),
  ws(4, 'kl-dis', { remote: { provider: 'azdo', organization: 'org', project: 'DIS' } }),
];
const expiring: CredentialHealthView = {
  workspace: 'kl-dis', state: 'expiring', status: 'ok', checkedAt: '2026-10-30T13:50:00.000Z',
  failingSince: null, error: null, expiresAt: '2026-11-04T12:00:00.000Z', expiresInDays: 6,
};

let rerenderView: ((ui: React.ReactElement) => void) | null = null;
const cleanupAndRerender = (props: Parameters<typeof WorkspacesView>[0]) => rerenderView!(<WorkspacesView {...props} />);
const setup = (over: Partial<Parameters<typeof WorkspacesView>[0]> = {}) => {
  const props = {
    workspaces: list, counts: { nimbus: 23 }, credentials: [expiring], onCredentialCheck: vi.fn().mockResolvedValue(undefined),
    selected: 'nimbus', section: null, creating: false, switchBlocked: false,
    onSelect: vi.fn(), onCreate: vi.fn(), onCancelCreate: vi.fn(), onWorkspacesChanged: vi.fn().mockResolvedValue(undefined), onDirtyChange: vi.fn(), onBack: vi.fn(),
    ...over,
  };
  rerenderView = render(<WorkspacesView {...props} />).rerender;
  return props;
};
const nav = () => within(screen.getByRole('navigation', { name: 'Workspaces' }));
const names = () => nav().getAllByRole('button').map((b) => b.getAttribute('aria-label')).filter(Boolean);

beforeEach(() => vi.clearAllMocks());

describe('WorkspacesView', () => {
  it('shows the selected workspace’s settings next to the list', () => {
    setup();
    expect(screen.getByRole('heading', { level: 2, name: 'nimbus' })).toBeTruthy();
    expect(nav().getByRole('button', { name: 'nimbus' }).getAttribute('aria-current')).toBe('page');
  });

  it('opens another workspace at the top, not at the previous one’s scroll position', () => {
    const props = { ...setup(), selected: 'agentfactory' };
    const main = document.querySelector('.af-wsp-main') as HTMLElement;
    main.scrollTop = 600;
    cleanupAndRerender(props);
    expect((document.querySelector('.af-wsp-main') as HTMLElement).scrollTop).toBe(0);
  });

  it('filters the list by text and by chip', async () => {
    const user = userEvent.setup();
    setup();
    await user.type(nav().getByPlaceholderText(/Filter/), 'ni');
    expect(names()).toEqual(['nimbus']);
    await user.clear(nav().getByPlaceholderText(/Filter/));
    await user.click(nav().getByRole('button', { name: /^Azure DevOps/ }));
    expect(names()).toEqual(['kl-dis', 'nimbus']);
    await user.click(nav().getByRole('button', { name: /^GitHub/ }));
    expect(names()).toEqual(['agentfactory']);
    await user.click(nav().getByRole('button', { name: /^Attention/ }));
    expect(names()).toEqual(['kl-dis']);
    expect(nav().getByRole('button', { name: 'kl-dis' }).textContent).toMatch(/PAT 6d/);
  });

  it('asks the page to select a clicked workspace', async () => {
    const user = userEvent.setup();
    const props = setup();
    await user.click(nav().getByRole('button', { name: 'agentfactory' }));
    expect(props.onSelect).toHaveBeenCalledWith('agentfactory');
  });

  it('creates a workspace and selects it', async () => {
    const user = userEvent.setup();
    const props = setup({ creating: true });
    await user.type(screen.getByPlaceholderText('workspace-slug'), 'repo-new');
    await user.type(screen.getByPlaceholderText('Absolute repo path'), 'C:/Git/RepoNew');
    await user.click(screen.getByRole('button', { name: 'Create workspace' }));
    expect(api.createWorkspace).toHaveBeenCalledWith({ name: 'repo-new', repoPath: 'C:/Git/RepoNew' });
    await vi.waitFor(() => expect(props.onSelect).toHaveBeenCalledWith('repo-new'));
    expect(props.onWorkspacesChanged).toHaveBeenCalled();
  });

  it('shows a create error and keeps the form', async () => {
    vi.mocked(api.createWorkspace).mockRejectedValueOnce(new Error('name taken'));
    const user = userEvent.setup();
    setup({ creating: true });
    await user.type(screen.getByPlaceholderText('workspace-slug'), 'nimbus');
    await user.type(screen.getByPlaceholderText('Absolute repo path'), '/x');
    await user.click(screen.getByRole('button', { name: 'Create workspace' }));
    expect(await screen.findByText(/name taken/)).toBeTruthy();
    expect(screen.getByPlaceholderText('workspace-slug')).toBeTruthy();
  });
});
