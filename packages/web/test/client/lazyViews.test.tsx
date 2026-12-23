import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../client/src/App.js';
import { api } from '../../client/src/api.js';
import { reloadOnceForNewBuild } from '../../client/src/chunkReload.js';
import type { Task } from '../../client/src/types.js';

// the file behind this view is gone, as after a rebuild while the tab was open
vi.mock('../../client/src/views/AnalyticsView.js', () => { throw new Error('Failed to fetch dynamically imported module'); });

const task = (spec: string) => ({
  id: 1, key: 'AF-1', title: 'Import', status: 'backlog', stage: 'implementation', kind: 'code', spec, workspace: 'default',
  acceptanceCriteria: '', unmetDependencyCount: 0, updatedAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z',
}) as unknown as Task;
const long = `${'x'.repeat(400)} needle`;

beforeEach(() => {
  sessionStorage.clear();
  globalThis.EventSource = vi.fn().mockImplementation(() => ({ addEventListener: vi.fn(), close: vi.fn() })) as unknown as typeof EventSource;
  globalThis.fetch = vi.fn(async () => new Response('[]', { status: 200 })) as unknown as typeof fetch;
  vi.spyOn(api, 'getDisplayCurrency').mockResolvedValue({ currency: 'USD', usdToDkk: null } as Awaited<ReturnType<typeof api.getDisplayCurrency>>);
  vi.spyOn(api, 'getBuild').mockResolvedValue({ version: '1.0.0' });
});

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

  it('reloads the page by itself once, not in a loop', () => {
    const reload = vi.fn();
    const failure = () => new Event('vite:preloadError', { cancelable: true });
    const first = failure();
    reloadOnceForNewBuild(first, reload);
    expect(first.defaultPrevented).toBe(true);
    const second = failure();
    reloadOnceForNewBuild(second, reload);
    expect(second.defaultPrevented).toBe(false); // left to the notice
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('searching the task texts', () => {
  it('says so when the full texts could not be loaded, and finds the match once they are', async () => {
    let fail = true;
    vi.spyOn(api, 'listTasks').mockImplementation(async (opts = {}) => {
      if (opts.summary) return [task(`${long.slice(0, 300)}…`)];
      if (fail) throw new Error('board unreachable');
      return [task(long)];
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('Import');
    await user.type(screen.getByPlaceholderText('Search tasks…'), 'needle');
    expect(await screen.findByRole('alert')).toHaveTextContent('board unreachable');
    expect(screen.queryByText('Import')).toBeNull();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Import')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});
