import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../client/src/App.js';

const SLOW = { timeout: 10_000 }; // the first use of a view waits for vitest to compile it

const task = (over: object = {}) => ({
  id: 1, key: 'AF-1', title: 'Import', status: 'backlog', stage: 'implementation', kind: 'code', spec: 'needle', workspace: 'default',
  acceptanceCriteria: '', unmetDependencyCount: 0, updatedAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', ...over,
});
/** What the server holds; a test changes it between two requests. */
let server: { tasks: unknown[] };
const answers: Record<string, () => unknown> = {
  '/api/tasks': () => server.tasks,
  '/api/workspaces': () => [{ id: 1, name: 'default', repoPath: '/a', policy: null, verifyCommand: null, hasPat: false, promptOverrides: {}, createdAt: '2026-01-01T00:00:00Z' }],
  '/api/display-currency': () => ({ currency: 'DKK', usdToDkk: 6 }),
  '/api/build': () => ({ version: '1.0.0' }),
  '/api/quota': () => ({ engines: [], alertAt: [80, 95], entries: [] }),
};
const respond = (url: string) => new Response(JSON.stringify(answers[url.split('?')[0]!]?.() ?? []), { status: 200 });

let handshake: () => void;
let fetchMock: ReturnType<typeof vi.fn>;
const requested = () => fetchMock.mock.calls.map(([url]) => url as string);
beforeEach(() => {
  server = { tasks: [task()] };
  const listeners: Array<() => void> = [];
  handshake = () => act(() => { for (const fn of listeners) fn(); });
  globalThis.EventSource = vi.fn().mockImplementation(() => ({
    addEventListener: (type: string, fn: () => void) => { if (type === 'version') listeners.push(fn); },
    close: vi.fn(),
  })) as unknown as typeof EventSource;
  fetchMock = vi.fn(async (url: string) => respond(url));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => { vi.restoreAllMocks(); });

it('asks for the task list before the workspaces, whose first answer is slow on a fresh server', async () => {
  render(<App />);
  await screen.findByText('Import');
  const lists = requested().filter((url) => ['/api/tasks', '/api/workspaces'].includes(url));
  expect(lists).toEqual(['/api/tasks', '/api/workspaces']);
});

describe('searching', () => {
  const column = (name: string) => within(screen.getByRole('region', { name }));

  it('leaves the newest tasks on the board when it is cleared', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('Import');
    await user.type(screen.getByPlaceholderText('Search tasks…'), 'needle');
    server.tasks = [task({ status: 'queued' })];
    handshake();
    expect(await column('Queued').findByText('Import')).toBeInTheDocument();
    await user.clear(screen.getByPlaceholderText('Search tasks…'));
    expect(column('Queued').getByText('Import')).toBeInTheDocument();
  });

  it('asks before a flagged result is dragged to Queued', async () => {
    server.tasks = [task({ queueGate: { action: 'acknowledge', reasons: [] }, intake: { assessment: { sourceRevision: 'rev-1' } } })];
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<App />);
    await userEvent.type(screen.getByPlaceholderText('Search tasks…'), 'needle');
    const card = (await screen.findByText('Import')).closest('[draggable]')!;
    const dataTransfer = { setData: vi.fn(), getData: () => 'AF-1', effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.drop(screen.getByRole('region', { name: 'Queued' }), { dataTransfer });
    expect(confirm).toHaveBeenCalled();
    const sent = fetchMock.mock.calls.find(([url]) => url === '/api/tasks/AF-1/status')!;
    expect(String((sent[1] as RequestInit).body)).toContain('rev-1');
  });
});

describe('Escape right after a dialog was opened', () => {
  it.each([
    ['the task drawer', () => screen.getByText('Import')],
    ['New task', () => screen.getByRole('button', { name: 'New task' })],
  ])('closes %s and keeps the selection in the list', async (_name, opener) => {
    render(<App />);
    fireEvent.click(screen.getAllByRole('button', { name: 'List' })[0]!);
    fireEvent.click(await screen.findByLabelText('Select AF-1', {}, SLOW));
    fireEvent.click(opener());
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await act(async () => { await new Promise((r) => setTimeout(r, 500)); }); // a dialog that was on its way would be here
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  }, 20_000);
});
