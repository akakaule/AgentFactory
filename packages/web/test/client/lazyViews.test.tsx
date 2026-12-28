import { it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../client/src/App.js';

// the file behind this view is gone, as after a rebuild while the tab was open
vi.mock('../../client/src/views/AnalyticsView.js', () => { throw new Error('Failed to fetch dynamically imported module'); });

it('shows a notice with a reload action for a view that cannot be loaded, and leaves the rest of the board working', async () => {
  globalThis.EventSource = vi.fn().mockImplementation(() => ({ addEventListener: vi.fn(), close: vi.fn() })) as unknown as typeof EventSource;
  globalThis.fetch = vi.fn(async (url: string) => new Response(url === '/api/quota' ? '{"engines":[],"alertAt":[80,95],"entries":[]}' : '[]', { status: 200 })) as unknown as typeof fetch;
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
