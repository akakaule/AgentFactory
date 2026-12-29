import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WorkspaceSwitcher } from '../../client/src/components/WorkspaceSwitcher.js';
import type { CredentialHealthView, Workspace } from '../../client/src/types.js';

const ws = (id: number, name: string, over: Partial<Workspace> = {}): Workspace => ({
  id, name, repoPath: `/git/${name}`, createdAt: '2026-01-01T00:00:00.000Z',
  policy: null, verifyCommand: null, hasPat: false, promptOverrides: {}, ...over,
});
const failing: CredentialHealthView = {
  workspace: 'kl-dis', state: 'failing', status: 'failing', checkedAt: '2026-10-30T13:50:00.000Z',
  failingSince: '2026-10-30T13:50:00.000Z', error: 'fatal', expiresAt: null, expiresInDays: null,
};
const list = [
  ws(1, 'default'),
  ws(2, 'nimbus', { remote: { provider: 'azdo', organization: 'org', project: 'NimBus' }, profile: {
    baseBranch: { value: 'master', source: 'detected' }, requiredChecks: { value: [], source: 'default' }, ciMode: { value: 'legacy', source: 'default' },
  } }),
  ws(3, 'nimbus-integrations'),
  ws(4, 'kl-dis'),
];

const setup = (over: Partial<Parameters<typeof WorkspaceSwitcher>[0]> = {}) => {
  const props = {
    workspaces: list, value: 'all', counts: { all: 9, nimbus: 4 }, credentials: [failing],
    onChange: vi.fn(), onOpenSettings: vi.fn(), onNewWorkspace: vi.fn(), ...over,
  };
  render(<WorkspaceSwitcher {...props} />);
  return props;
};
const open = () => userEvent.click(screen.getByLabelText('Workspace filter'));
const menu = () => within(screen.getByRole('menu'));

// Node's own (file-less) localStorage global shadows jsdom's, so give each test an in-memory one
const memoryStorage = (): Storage => {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; }, clear: () => m.clear(), key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); },
  };
};
beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()));
afterEach(() => vi.unstubAllGlobals());

describe('WorkspaceSwitcher', () => {
  it('shows the origin and base branch instead of the local path', async () => {
    setup();
    await open();
    expect(menu().getByRole('button', { name: 'nimbus' }).textContent).toMatch(/azdo · NimBus · master/);
  });

  it('filters by name, path or origin as you type', async () => {
    const user = userEvent.setup();
    setup();
    await open();
    await user.type(menu().getByPlaceholderText(/Find a workspace/), 'nim');
    expect(menu().getByRole('button', { name: 'nimbus' })).toBeTruthy();
    expect(menu().getByRole('button', { name: 'nimbus-integrations' })).toBeTruthy();
    expect(menu().queryByRole('button', { name: 'default' })).toBeNull();
    await user.clear(menu().getByPlaceholderText(/Find a workspace/));
    await user.type(menu().getByPlaceholderText(/Find a workspace/), 'azdo');
    expect(menu().getByRole('button', { name: 'nimbus' })).toBeTruthy(); // matched on its origin
    expect(menu().queryByRole('button', { name: 'nimbus-integrations' })).toBeNull();
  });

  it('lists a workspace with a rejected PAT under Needs attention', async () => {
    setup();
    await open();
    const group = within(screen.getByRole('group', { name: 'Needs attention' }));
    expect(group.getByRole('button', { name: 'kl-dis' }).textContent).toMatch(/PAT rejected/);
  });

  it('pins a workspace to the top and remembers it', async () => {
    const user = userEvent.setup();
    setup();
    await open();
    await user.click(menu().getByRole('button', { name: 'Pin nimbus' }));
    expect(within(screen.getByRole('group', { name: 'Pinned' })).getByRole('button', { name: 'nimbus' })).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('af.ws.pinned')!)).toEqual(['nimbus']);
    await user.click(menu().getByRole('button', { name: 'Unpin nimbus' }));
    expect(screen.queryByRole('group', { name: 'Pinned' })).toBeNull();
  });

  it('selects a workspace and closes', async () => {
    const user = userEvent.setup();
    const props = setup();
    await open();
    await user.click(menu().getByRole('button', { name: 'nimbus' }));
    expect(props.onChange).toHaveBeenCalledWith('nimbus');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens settings for one workspace, the settings page, or a new workspace', async () => {
    const user = userEvent.setup();
    const props = setup();
    await open();
    await user.click(menu().getByRole('button', { name: 'Settings for nimbus' }));
    expect(props.onOpenSettings).toHaveBeenLastCalledWith('nimbus');
    await open();
    await user.click(menu().getByRole('button', { name: 'Manage workspaces' }));
    expect(props.onOpenSettings).toHaveBeenLastCalledWith(null);
    await open();
    await user.click(menu().getByRole('button', { name: /New workspace/ }));
    expect(props.onNewWorkspace).toHaveBeenCalled();
  });

  it('shows the active workspace name even when the workspaces list has not loaded', () => {
    setup({ workspaces: [], value: 'beta', counts: {} });
    const btn = screen.getByLabelText('Workspace filter');
    expect(btn).toHaveTextContent('beta');
    expect(btn).not.toHaveTextContent('All workspaces');
  });
});
