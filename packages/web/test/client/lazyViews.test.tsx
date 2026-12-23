import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../client/src/App.js';
import { api } from '../../client/src/api.js';
import type { Task } from '../../client/src/types.js';

// the file behind this view is gone, as after a rebuild while the tab was open
vi.mock('../../client/src/views/AnalyticsView.js', () => { throw new Error('Failed to fetch dynamically imported module'); });

const task = (spec: string, id = 1, title = 'Import') => ({
  id, key: `AF-${id}`, title, status: 'backlog', stage: 'implementation', kind: 'code', spec, workspace: 'default',
  acceptanceCriteria: '', unmetDependencyCount: 0, updatedAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z',
}) as unknown as Task;
const long = `${'x'.repeat(400)} needle`;
const cut = `${long.slice(0, 300)}…`;
const SEARCH = 'Search tasks…';

beforeEach(() => {
  globalThis.EventSource = vi.fn().mockImplementation(() => ({ addEventListener: vi.fn(), close: vi.fn() })) as unknown as typeof EventSource;
  globalThis.fetch = vi.fn(async () => new Response('[]', { status: 200 })) as unknown as typeof fetch;
  vi.spyOn(api, 'getDisplayCurrency').mockResolvedValue({ currency: 'USD', usdToDkk: null } as Awaited<ReturnType<typeof api.getDisplayCurrency>>);
  vi.spyOn(api, 'getBuild').mockResolvedValue({ version: '1.0.0' });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('a view whose file cannot be loaded', () => {
  it('shows a notice with a reload action and leaves the rest of the board working', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getAllByRole('button', { name: 'Analytics' })[0]!);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Board' })[0]!);
    expect(await screen.findByPlaceholderText('Search tasks…')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

/** The task lists as the board asks for them: `trimmed` and `full` answer the two kinds. */
const lists = (trimmed: () => Promise<Task[]>, full: () => Promise<Task[]>) =>
  vi.spyOn(api, 'listTasks').mockImplementation((opts = {}) => (opts.archived ? Promise.resolve([]) : opts.summary ? trimmed() : full()));

describe('searching the task texts', () => {
  it('shows no rows until the full texts are here, and no trimmed match in their place', async () => {
    let land!: (rows: Task[]) => void;
    lists(async () => [task(cut), task('short', 2, 'needle in the title')], () => new Promise((r) => { land = r; }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('Import');
    await user.type(screen.getByPlaceholderText(SEARCH), 'needle');
    expect(screen.getByRole('status')).toHaveTextContent('Searching');
    expect(screen.queryByText('needle in the title')).toBeNull();
    await act(async () => land([task(long), task('short', 2, 'needle in the title')]));
    expect(screen.getByText('Import')).toBeInTheDocument();
    expect(screen.getByText('needle in the title')).toBeInTheDocument();
    expect(screen.queryByText(/Searching/)).toBeNull();
  });

  it('says so when they cannot be loaded, also when the search began before any list was here', async () => {
    let first!: (rows: Task[]) => void;
    let fail = true;
    lists(() => new Promise((r) => { first = r; }), async () => { if (fail) throw new Error('board unreachable'); return [task(long)]; });
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByPlaceholderText(SEARCH), 'needle');
    expect(await screen.findByRole('alert')).toHaveTextContent('board unreachable');
    await act(async () => first([task(cut), task('short', 2, 'Other')]));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await user.clear(screen.getByPlaceholderText(SEARCH));
    expect(await screen.findByText('Other')).toBeInTheDocument(); // typing did not throw the first list away
    expect(screen.queryByRole('alert')).toBeNull();
    fail = false;
    await user.type(screen.getByPlaceholderText(SEARCH), 'needle');
    expect(await screen.findByText('Import')).toBeInTheDocument();
  });

  it('tries again on request', async () => {
    let fail = true;
    lists(async () => [task(cut)], async () => { if (fail) throw new Error('board unreachable'); return [task(long)]; });
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByPlaceholderText(SEARCH), 'needle');
    await screen.findByRole('alert');
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Import')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('keeps the selected rows that match once the full texts are here', async () => {
    let land!: (rows: Task[]) => void;
    lists(async () => [task(cut), task('needle', 2, 'Short')], () => new Promise((r) => { land = r; }));
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getAllByRole('button', { name: 'List' })[0]!);
    await user.click(await screen.findByLabelText('Select AF-1', {}, { timeout: 10_000 }));
    await user.click(screen.getByLabelText('Select AF-2'));
    await user.type(screen.getByPlaceholderText(SEARCH), 'needle');
    await act(async () => land([task(long), task('needle', 2, 'Short')]));
    expect(await screen.findByText('2 selected')).toBeInTheDocument();
  }, 20_000);

  it('leaves the active tasks alone while the archive is searched', async () => {
    const listTasks = lists(async () => [], async () => []);
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getAllByRole('button', { name: 'Archive' })[0]!);
    await user.type(await screen.findByPlaceholderText(SEARCH), 'needle');
    expect(listTasks.mock.calls.filter(([o]) => !o?.summary && !o?.archived)).toEqual([]);
  });

  it('keeps the matches when a change made before the search finishes during it', async () => {
    lists(async () => [{ ...task(cut), status: 'done' } as Task], async () => [{ ...task(long), status: 'done' } as Task]);
    let finish!: () => void;
    vi.spyOn(api, 'archiveDone').mockReturnValue(new Promise((r) => { finish = () => r({ archived: 1 } as never); }) as never);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('Import');
    await user.click(screen.getByRole('button', { name: 'Archive all' }));
    await user.type(screen.getByPlaceholderText(SEARCH), 'needle');
    await screen.findByText('Import');
    await act(async () => finish());
    expect(screen.getByText('Import')).toBeInTheDocument();
  });
});
