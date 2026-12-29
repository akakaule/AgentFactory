import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LocalUsageMonth, LocalUsageSettings } from '../../client/src/api.js';
import { setDisplayCurrencyState, USD_DISPLAY } from '../../client/src/currency.js';
import { formatDayRanges, LocalUsagePanel } from '../../client/src/views/analytics/LocalUsagePanel.js';
import { SpendTab } from '../../client/src/views/analytics/SpendTab.js';

vi.mock('../../client/src/api.js', () => ({
  api: {
    getSpend: vi.fn(),
    getLocalUsageSettings: vi.fn(),
    setLocalUsageSettings: vi.fn(),
    getLocalUsage: vi.fn(),
  },
  eventsUrl: () => '/events',
}));

async function getApiMock() {
  const mod = await import('../../client/src/api.js');
  return mod.api as unknown as {
    getSpend: ReturnType<typeof vi.fn>;
    getLocalUsageSettings: ReturnType<typeof vi.fn>;
    setLocalUsageSettings: ReturnType<typeof vi.fn>;
    getLocalUsage: ReturnType<typeof vi.fn>;
  };
}

const money = (usd: number) => `$${usd.toFixed(2)}`;

function makeMonth(over: Partial<LocalUsageMonth> = {}): LocalUsageMonth {
  return {
    month: '2026-12',
    days: [{ version: 1, day: '2026-12-10', readAt: '2026-12-11T02:00:00.000Z', rows: [], incompleteSources: 0, unknownProjectResponses: 0, boardRunsUncertain: 0 }],
    missingDays: [],
    hasAnyFiles: true,
    summary: {
      priceAsOf: '2026-12-29',
      readUpTo: '2026-12-10',
      onBoard: { usd: 40, tokens: 2_000_000, unpricedTokens: 0 },
      outside: { usd: 60, tokens: 3_000_000, unpricedTokens: 0 },
      totalUsd: 100,
      totalTokens: 5_000_000,
      projects: [
        { project: 'Harbour', onBoard: { usd: 40, tokens: 2_000_000, unpricedTokens: 0 }, outside: { usd: 20, tokens: 1_000_000, unpricedTokens: 0 }, totalUsd: 60, totalTokens: 3_000_000, unpricedTokens: 0, costShare: 0.6 },
        { project: 'Lantern', onBoard: { usd: null, tokens: 0, unpricedTokens: 0 }, outside: { usd: 40, tokens: 2_000_000, unpricedTokens: 0 }, totalUsd: 40, totalTokens: 2_000_000, unpricedTokens: 0, costShare: 0.4 },
      ],
      unpricedModels: [],
      boardRunsUncertain: 0,
      incompleteSources: 0,
    },
    ...over,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  setDisplayCurrencyState(USD_DISPLAY);
  globalThis.EventSource = vi.fn().mockImplementation(() => ({
    addEventListener: vi.fn(), removeEventListener: vi.fn(), close: vi.fn(),
    get onerror() { return null; }, set onerror(_fn: unknown) {},
  })) as unknown as typeof EventSource;
});

describe('formatDayRanges', () => {
  it('joins consecutive UTC days into compact ranges', () => {
    expect(formatDayRanges([])).toBe('');
    expect(formatDayRanges(['2026-12-01', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-19'])).toBe('1 Dec, 3–5 Dec, 19 Dec');
    expect(formatDayRanges(['2026-12-07', '2026-12-08'])).toBe('7–8 Dec');
  });
});

describe('LocalUsagePanel', () => {
  it('shows off state with plain explanation and switches on while preserving hidden setting fields', async () => {
    const mocked = await getApiMock();
    const initial = { enabled: false, since: null, nameRules: [], boardFolders: [], extraFutureFlag: 'keep-me' } as LocalUsageSettings & { extraFutureFlag: string };
    mocked.getLocalUsageSettings.mockResolvedValue(initial);
    mocked.setLocalUsageSettings.mockResolvedValue({ ...initial, enabled: true, since: '2026-12-01' });
    mocked.getLocalUsage.mockResolvedValue(makeMonth({ days: [], hasAnyFiles: false }));

    const user = userEvent.setup();
    render(<LocalUsagePanel month="2026-12" money={money} />);

    const panel = await screen.findByRole('region', { name: 'On and outside the board' });
    expect(panel.textContent).toContain('Claude Code, Codex and Antigravity');
    expect(panel.textContent).toContain('nothing leaves this computer');
    expect(panel.textContent).toContain('only numbers per project');
    expect(panel.textContent).toContain('empty = from yesterday');

    const dateInput = screen.getByLabelText('Start day') as HTMLInputElement;
    expect(dateInput.type).toBe('date');
    await user.type(dateInput, '2026-12-01');
    await user.click(screen.getByRole('button', { name: 'Switch on' }));

    await waitFor(() => expect(mocked.setLocalUsageSettings).toHaveBeenCalledWith({
      enabled: true, since: '2026-12-01', nameRules: [], boardFolders: [], extraFutureFlag: 'keep-me',
    }));
    // On without any data read yet -> plain half-hour note, no zeros or table
    expect(await screen.findByText('The first day is read within half an hour, when no agent is working.')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('shows empty-month message without zeros when other months have data but this month does not', async () => {
    const mocked = await getApiMock();
    mocked.getLocalUsageSettings.mockResolvedValue({ enabled: true, since: '2026-11-01', nameRules: [], boardFolders: [] });
    mocked.getLocalUsage.mockResolvedValue(makeMonth({
      month: '2026-11',
      days: [],
      missingDays: ['2026-11-01', '2026-11-02', '2026-11-03'],
      hasAnyFiles: true,
    }));

    render(<LocalUsagePanel month="2026-11" money={money} />);
    await screen.findByText(/No days read for Nov 2026/);
    const panel = screen.getByRole('region', { name: 'On and outside the board' });
    expect(panel.textContent).toContain('1–3 Nov');
    expect(panel.textContent).not.toContain('$0.00');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('renders totals, top 10 + always-last Project not known + show all, partial "+", unpriced "no price", and conditional sentences', async () => {
    const mocked = await getApiMock();
    mocked.getLocalUsageSettings.mockResolvedValue({ enabled: true, since: '2026-12-01', nameRules: [], boardFolders: [] });
    const namedProjects = Array.from({ length: 11 }, (_, i) => ({
      project: `Project-${String(i + 1).padStart(2, '0')}`,
      onBoard: { usd: i === 0 ? 20 : 0, tokens: i === 0 ? 1_000_000 : 0, unpricedTokens: i === 0 ? 200_000 : 0 },
      outside: { usd: 11 - i, tokens: 500_000, unpricedTokens: 0 },
      totalUsd: (i === 0 ? 20 : 0) + (11 - i),
      totalTokens: (i === 0 ? 1_000_000 : 0) + 500_000,
      unpricedTokens: i === 0 ? 200_000 : 0,
      costShare: 0.08,
    }));
    const unpricedProj = {
      project: 'Quarry',
      onBoard: { usd: null, tokens: 0, unpricedTokens: 0 },
      outside: { usd: null, tokens: 900_000, unpricedTokens: 900_000 },
      totalUsd: null,
      totalTokens: 900_000,
      unpricedTokens: 900_000,
      costShare: null,
    };
    const unknownProj = {
      project: 'unknown project',
      onBoard: { usd: null, tokens: 0, unpricedTokens: 0 },
      outside: { usd: 5, tokens: 250_000, unpricedTokens: 0 },
      totalUsd: 5,
      totalTokens: 250_000,
      unpricedTokens: 0,
      costShare: 0.05,
    };
    mocked.getLocalUsage.mockResolvedValue(makeMonth({
      missingDays: ['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-19'],
      summary: {
        priceAsOf: '2026-12-29',
        readUpTo: '2026-12-20',
        onBoard: { usd: 20, tokens: 1_000_000, unpricedTokens: 200_000 },
        outside: { usd: 71, tokens: 6_650_000, unpricedTokens: 900_000 },
        totalUsd: 91,
        totalTokens: 7_650_000,
        projects: [...namedProjects, unpricedProj, unknownProj],
        unpricedModels: ['mystery-1'],
        boardRunsUncertain: 3,
        incompleteSources: 2,
      },
    }));

    const user = userEvent.setup();
    render(<LocalUsagePanel ws="Harbour" month="2026-12" money={money} />);

    await screen.findByText(/This is not a bill:/);
    const panel = screen.getByRole('region', { name: 'On and outside the board' });
    // Workspace filter scope note + required sentences
    expect(panel.textContent).toContain('all projects, not only Harbour');
    expect(panel.textContent).toContain('This is not a bill: it is what these tokens would cost at public list prices of 29 December 2026.');
    expect(panel.textContent).toContain('Read up to 20 December 2026. Only this computer: work done on other computers is missing.');
    expect(panel.textContent).toContain('Missing days: 3–5 Dec, 19 Dec.');
    expect(panel.textContent).toContain("3 runs of the board could not be recognised for certain. Their use may be counted under 'Everything else'.");
    expect(panel.textContent).toContain('Some local files could not be read, so these numbers may be too low.');
    expect(panel.textContent).not.toContain('could not be read (');
    expect(panel.textContent).toContain('No price for mystery-1. Its tokens are counted; a + marks a cost that is missing them.');
    expect(panel.textContent).toContain("counted from the programs' own files");

    // Column header says Share of cost
    expect(within(panel).getByRole('columnheader', { name: 'Share of cost' })).toBeTruthy();
    // Partially unpriced total/cell shows '+'
    expect(panel.textContent).toContain('$20.00+');

    // Collapsed: 10 named rows + always-last "Project not known" = 11 body rows; Project-11 and Quarry hidden behind Show all
    const bodyRows = () => within(panel).getAllByRole('row').slice(1);
    expect(bodyRows()).toHaveLength(11);
    expect(bodyRows().at(-1)!.textContent).toContain('Project not known');
    expect(within(panel).queryByText('Project-11')).toBeNull();
    expect(within(panel).queryByText('Quarry')).toBeNull();

    // Expand Show all -> all 13 rows, Quarry shows 'no price', Project not known still last
    await user.click(screen.getByRole('button', { name: /Show all 12/ }));
    expect(bodyRows()).toHaveLength(13);
    const quarryRow = bodyRows().find((r) => r.textContent?.includes('Quarry'))!;
    expect(quarryRow.textContent).toContain('no price');
    expect(bodyRows().at(-1)!.textContent).toContain('Project not known');
  });

  it('omits conditional notes when there are no missing days, uncertain runs, incomplete sources, or unpriced models', async () => {
    const mocked = await getApiMock();
    mocked.getLocalUsageSettings.mockResolvedValue({ enabled: true, since: null, nameRules: [], boardFolders: [] });
    mocked.getLocalUsage.mockResolvedValue(makeMonth());

    render(<LocalUsagePanel ws="all" month="2026-12" money={money} />);
    await screen.findByText(/This is not a bill:/);
    const panel = screen.getByRole('region', { name: 'On and outside the board' });
    expect(panel.textContent).toContain('This is not a bill: it is what these tokens would cost at public list prices of 29 December 2026.');
    expect(panel.textContent).not.toContain('all projects, not only');
    expect(panel.textContent).not.toContain('Missing days');
    expect(panel.textContent).not.toContain('could not be recognised for certain');
    expect(panel.textContent).not.toContain('Some local files could not be read');
    expect(panel.textContent).not.toContain('No price for');
  });

  it('edits settings (name rules with plain hint, board folders, switch off) and preserves unknown fields on save', async () => {
    const mocked = await getApiMock();
    const initial = {
      enabled: true, since: '2026-12-01',
      nameRules: [{ pattern: '*harbour*', project: 'Harbour' }],
      boardFolders: ['/srv/board'],
      preservedKey: 42,
    } as LocalUsageSettings & { preservedKey: number };
    mocked.getLocalUsageSettings.mockResolvedValue(initial);
    mocked.getLocalUsage.mockResolvedValue(makeMonth());
    mocked.setLocalUsageSettings.mockImplementation(async (s) => s);

    const user = userEvent.setup();
    render(<LocalUsagePanel month="2026-12" money={money} />);

    await screen.findByRole('region', { name: 'On and outside the board' });
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByText(/folder or address contains a pattern, \* stands for anything/i)).toBeTruthy();
    expect(screen.getByText(/Work in these folders counts as work of the board, for example the folder of the board's own workers\./)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Add rule' }));
    const patterns = screen.getAllByPlaceholderText('Pattern (e.g. *harbour*)');
    const projects = screen.getAllByPlaceholderText('Project name');
    await user.type(patterns[1]!, '*lantern*');
    await user.type(projects[1]!, 'Lantern');
    await user.click(screen.getByRole('button', { name: 'Add folder' }));
    const folders = screen.getAllByPlaceholderText('Absolute folder path');
    await user.type(folders[1]!, '/srv/old-rev');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(mocked.setLocalUsageSettings).toHaveBeenCalledWith({
      enabled: true,
      since: '2026-12-01',
      nameRules: [
        { pattern: '*harbour*', project: 'Harbour' },
        { pattern: '*lantern*', project: 'Lantern' },
      ],
      boardFolders: ['/srv/board', '/srv/old-rev'],
      preservedKey: 42,
    }));

    // Switch off keeps files
    await user.click(screen.getByRole('button', { name: 'Switch off' }));
    await waitFor(() => expect(mocked.setLocalUsageSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      enabled: false,
      preservedKey: 42,
    })));
  });

  it('hides panel silently on 401 and 403, and leaves SpendPanel intact when local usage errors', async () => {
    const mocked = await getApiMock();
    for (const status of [401, 403]) {
      mocked.getLocalUsageSettings.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status }));
      const { container, unmount } = render(<LocalUsagePanel month="2026-12" money={money} />);
      await waitFor(() => expect(mocked.getLocalUsageSettings).toHaveBeenCalled());
      expect(container.textContent).toBe('');
      unmount();
    }

    // API error (500) on local usage leaves the rest of SpendTab (SpendPanel) working
    mocked.getSpend.mockResolvedValue({
      month: '2026-12', dataUpTo: '2026-12-05T10:00:00.000Z',
      rows: [{ date: '2026-12-05', workspace: 'alpha', model: 'claude-opus-5-6', costUsd: 12.5, tokens: 1000, unpricedTokens: 0 }],
    });
    mocked.getLocalUsageSettings.mockRejectedValue(Object.assign(new Error('server down'), { status: 500 }));
    render(<SpendTab ws="all" month="2026-12" workspaces={[]} a={null} status={<div>loading</div>} money={money} />);
    expect((await screen.findAllByText('$12.50')).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole('region', { name: 'On and outside the board' })).toBeNull();
  });
});
