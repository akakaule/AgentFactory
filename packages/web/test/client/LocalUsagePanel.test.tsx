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

function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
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
  it('allows opening/saving Settings while OFF, caps start day at yesterday, and Switch on saves everything entered', async () => {
    const mocked = await getApiMock();
    const initial = { enabled: false, since: null, nameRules: [], boardFolders: [], extraFutureFlag: 'keep-me' } as LocalUsageSettings & { extraFutureFlag: string };
    mocked.getLocalUsageSettings.mockResolvedValue(initial);
    mocked.setLocalUsageSettings.mockImplementation(async (s) => s);
    mocked.getLocalUsage.mockResolvedValue(makeMonth({ days: [], hasAnyFiles: false }));

    const user = userEvent.setup();
    render(<LocalUsagePanel month="2026-12" money={money} />);

    const panel = await screen.findByRole('region', { name: 'On and outside the board' });
    expect(panel.textContent).toContain('Claude Code, Codex and Antigravity');
    expect(panel.textContent).toContain('nothing is sent to any service; only this board shows it, and only numbers per project are kept');
    expect(panel.textContent).not.toContain('nothing leaves this computer');
    expect(panel.textContent).not.toContain('chart above');
    expect(panel.textContent).toContain('empty = from the last finished day; if days were read before, missing days since the first of them are read too');

    const lastFinished = new Date(Date.parse(`${new Date(Date.now() - 3_600_000).toISOString().slice(0, 10)}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10);
    const dateInput = screen.getByLabelText('Start day') as HTMLInputElement;
    expect(dateInput.type).toBe('date');
    expect(dateInput.max).toBe(lastFinished);

    // Open Settings while OFF, enter start day + rule + folder, close & re-open Settings -> nothing lost
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(panel.textContent).toContain('empty = from the last finished day; if days were read before, missing days since the first of them are read too');
    expect(panel.textContent).toContain('The pattern has to match the whole folder or address; * stands for anything, for example *harbour*.');
    expect(panel.textContent).toContain('Applies to days read from now on.');
    await user.click(screen.getByRole('button', { name: 'Add rule' }));
    await user.type(screen.getByPlaceholderText('Pattern (e.g. *harbour*)'), '*harbour*');
    await user.type(screen.getByPlaceholderText('Project name'), 'Harbour');
    await user.click(screen.getByRole('button', { name: 'Add folder' }));
    await user.type(screen.getByPlaceholderText('Absolute folder path'), '/srv/board');
    await user.click(screen.getByRole('button', { name: 'Settings' })); // close
    await user.click(screen.getByRole('button', { name: 'Settings' })); // reopen
    expect((screen.getByPlaceholderText('Pattern (e.g. *harbour*)') as HTMLInputElement).value).toBe('*harbour*');

    // Save settings while OFF keeps enabled=false
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocked.setLocalUsageSettings).toHaveBeenCalledWith({
      enabled: false, since: null, nameRules: [{ pattern: '*harbour*', project: 'Harbour' }], boardFolders: ['/srv/board'], extraFutureFlag: 'keep-me',
    }));

    // Switch on saves everything entered (including start day + rules + folders)
    await user.type(screen.getByLabelText('Start day'), '2026-12-01');
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    await waitFor(() => expect(mocked.setLocalUsageSettings).toHaveBeenLastCalledWith({
      enabled: true, since: '2026-12-01', nameRules: [{ pattern: '*harbour*', project: 'Harbour' }], boardFolders: ['/srv/board'], extraFutureFlag: 'keep-me',
    }));
    expect(await screen.findByText('The first finished day is read soon, when no agent is working.')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('uses the 1-hour UTC grace window for Start day max and opens Settings when Switch on hits a half-filled rule while closed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(new Date('2026-12-20T00:05:00.000Z'));
      const mocked = await getApiMock();
      mocked.getLocalUsageSettings.mockResolvedValue({ enabled: false, since: null, nameRules: [], boardFolders: [] });
      const user = userEvent.setup();
      render(<LocalUsagePanel month="2026-12" money={money} />);

      const dateInput = (await screen.findByLabelText('Start day')) as HTMLInputElement;
      expect(dateInput.max).toBe('2026-12-18');

      // Add half-filled rule, close Settings, click Switch on -> opens Settings so error at rule is visible
      await user.click(screen.getByRole('button', { name: 'Settings' }));
      await user.click(screen.getByRole('button', { name: 'Add rule' }));
      await user.type(screen.getByPlaceholderText('Pattern (e.g. *harbour*)'), '*quarry*');
      await user.click(screen.getByRole('button', { name: 'Settings' }));
      expect(screen.queryByPlaceholderText('Pattern (e.g. *harbour*)')).toBeNull();

      await user.click(screen.getByRole('button', { name: 'Switch on' }));
      expect(mocked.setLocalUsageSettings).not.toHaveBeenCalled();
      expect(screen.getByText('Fill in both pattern and project name, or remove this rule.')).toBeTruthy();
      expect(screen.getByPlaceholderText('Pattern (e.g. *harbour*)')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows empty-month message without zeros, and shows "No use counted" when days were read with zero rows', async () => {
    const mocked = await getApiMock();
    mocked.getLocalUsageSettings.mockResolvedValue({ enabled: true, since: '2026-11-01', nameRules: [], boardFolders: [] });
    mocked.getLocalUsage.mockResolvedValueOnce(makeMonth({
      month: '2026-11', days: [], missingDays: ['2026-11-01', '2026-11-02', '2026-11-03'], hasAnyFiles: true,
    }));

    const { rerender } = render(<LocalUsagePanel month="2026-11" money={money} />);
    await screen.findByText(/No days read for Nov 2026/);
    let panel = screen.getByRole('region', { name: 'On and outside the board' });
    expect(panel.textContent).toContain('1–3 Nov');
    expect(panel.textContent).not.toContain('$0.00');
    expect(panel.textContent).not.toContain('chart above');
    expect(screen.queryByRole('table')).toBeNull();

    // Day file read with rows: [] and incompleteSources: 1 -> "No use counted", no "0 tokens" tiles, keeps unreadable note
    mocked.getLocalUsage.mockResolvedValueOnce(makeMonth({
      month: '2026-12',
      summary: {
        priceAsOf: '2026-12-29', readUpTo: '2026-12-10',
        onBoard: { usd: null, tokens: 0, unpricedTokens: 0 }, outside: { usd: null, tokens: 0, unpricedTokens: 0 },
        totalUsd: null, totalTokens: 0, projects: [], unpricedModels: [], boardRunsUncertain: 0, incompleteSources: 1,
      },
    }));
    rerender(<LocalUsagePanel month="2026-12" money={money} />);
    await screen.findByText(/No use counted/);
    panel = screen.getByRole('region', { name: 'On and outside the board' });
    expect(panel.textContent).not.toContain('0 tokens');
    expect(panel.textContent).toContain('Some local files could not be read, so these numbers may be too low.');
    expect(panel.textContent).not.toContain('chart above');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('never shows stale month totals after a failed load or a save while changing months, and offers Try again', async () => {
    const mocked = await getApiMock();
    mocked.getLocalUsageSettings.mockResolvedValue({ enabled: true, since: '2026-11-01', nameRules: [], boardFolders: [] });
    mocked.getLocalUsage.mockResolvedValueOnce(makeMonth({ month: '2026-12' }));

    const user = userEvent.setup();
    const { rerender } = render(<LocalUsagePanel month="2026-12" money={money} />);
    await screen.findByText('$60.00');

    // Switch to November and fail -> must NOT retain December's $60.00, must show error + Try again
    mocked.getLocalUsage.mockRejectedValueOnce(new Error('network error'));
    rerender(<LocalUsagePanel month="2026-11" money={money} />);
    await screen.findByText('Could not load this month.');
    expect(screen.queryByText('$60.00')).toBeNull();

    // Clicking Try again loads November cleanly
    const novData = makeMonth({
      month: '2026-11',
      summary: { ...makeMonth().summary, onBoard: { usd: 16, tokens: 800_000, unpricedTokens: 0 }, outside: { usd: 0, tokens: 0, unpricedTokens: 0 }, totalUsd: 16, totalTokens: 800_000 },
    });
    mocked.getLocalUsage.mockResolvedValueOnce(novData);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('$16.00');

    // Save in December, switch to November BEFORE save finishes -> save completion fetches November, never overwrites with December
    mocked.getLocalUsage.mockResolvedValueOnce(makeMonth({ month: '2026-12' }));
    rerender(<LocalUsagePanel month="2026-12" money={money} />);
    await screen.findByText('$60.00');
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const saveDef = deferred<LocalUsageSettings>();
    mocked.setLocalUsageSettings.mockReturnValueOnce(saveDef.promise);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    // Inputs are locked while saving (fieldset disabled blocks edits)
    expect(screen.getByLabelText('Start day').matches(':disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Save settings' }).matches(':disabled')).toBe(true);

    // Switch to November while save is in flight
    mocked.getLocalUsage.mockResolvedValueOnce(novData);
    rerender(<LocalUsagePanel month="2026-11" money={money} />);
    await screen.findByText('$16.00');

    // Resolve the save -> must fetch 2026-11 (current month), never 2026-12
    mocked.getLocalUsage.mockResolvedValueOnce(novData);
    saveDef.resolve({ enabled: true, since: '2026-11-01', nameRules: [], boardFolders: [] });
    await waitFor(() => expect(mocked.getLocalUsage).toHaveBeenLastCalledWith('2026-11'));
    expect(screen.getByText('$16.00')).toBeTruthy();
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
    expect(panel.textContent).toContain('all projects, not only Harbour');
    expect(panel.textContent).toContain('This is not a bill: it is what these tokens would cost at public list prices of 29 December 2026.');
    expect(panel.textContent).toContain('Read up to 20 December 2026. Only this computer: work done on other computers is missing.');
    expect(panel.textContent).toContain('Missing days: 3–5 Dec, 19 Dec.');
    expect(panel.textContent).toContain("Up to 3 runs of the board could not be recognised for certain. Their use may be counted under 'Everything else'.");
    expect(panel.textContent).toContain('Some local files could not be read, so these numbers may be too low.');
    expect(panel.textContent).not.toContain('could not be read (');
    expect(panel.textContent).toContain('Some tokens of mystery-1 have no price. They are counted; a + marks a cost that is missing them.');
    expect(panel.textContent).toContain("These figures can differ a lot from the chart above: the chart also counts the board's work on other computers, and these figures are counted from the programs' own files.");
    expect(panel.textContent).not.toContain('differ a little');

    expect(within(panel).getByRole('columnheader', { name: 'Share of cost' })).toBeTruthy();
    expect(panel.textContent).toContain('$20.00+');

    const bodyRows = () => within(panel).getAllByRole('row').slice(1);
    expect(bodyRows()).toHaveLength(11);
    expect(bodyRows().at(-1)!.textContent).toContain('Project not known');
    expect(within(panel).queryByText('Project-11')).toBeNull();
    expect(within(panel).queryByText('Quarry')).toBeNull();

    await user.click(screen.getByRole('button', { name: /Show all 12/ }));
    expect(bodyRows()).toHaveLength(13);
    const quarryRow = bodyRows().find((r) => r.textContent?.includes('Quarry'))!;
    expect(quarryRow.textContent).toContain('no price');
    expect(bodyRows().at(-1)!.textContent).toContain('Project not known');
  });

  it('omits conditional notes when none apply', async () => {
    const mocked = await getApiMock();
    mocked.getLocalUsageSettings.mockResolvedValue({ enabled: true, since: null, nameRules: [], boardFolders: [] });
    mocked.getLocalUsage.mockResolvedValue(makeMonth());

    render(<LocalUsagePanel ws="all" month="2026-12" money={money} />);
    await screen.findByText(/This is not a bill:/);
    const panel = screen.getByRole('region', { name: 'On and outside the board' });
    expect(panel.textContent).not.toContain('all projects, not only');
    expect(panel.textContent).not.toContain('Missing days');
    expect(panel.textContent).not.toContain('could not be recognised for certain');
    expect(panel.textContent).not.toContain('Some local files could not be read');
    expect(panel.textContent).not.toContain('have no price.');
    expect(panel.textContent).toContain("These figures can differ a lot from the chart above: the chart also counts the board's work on other computers, and these figures are counted from the programs' own files.");
  });

  it('refuses half-completed rules at the rule, keeps edits when switching off, and preserves unknown fields on save', async () => {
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
    expect(screen.getByText(/Work in these folders counts as work of the board, for example the folder of the board's own workers\./)).toBeTruthy();

    // Half-completed rule is refused with a sentence at the rule (NOT silently dropped)
    await user.click(screen.getByRole('button', { name: 'Add rule' }));
    const patterns = screen.getAllByPlaceholderText('Pattern (e.g. *harbour*)');
    await user.type(patterns[1]!, '*lantern*');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(mocked.setLocalUsageSettings).not.toHaveBeenCalled();
    expect(screen.getByText('Fill in both pattern and project name, or remove this rule.')).toBeTruthy();

    // Completing the rule lets Save succeed
    const projects = screen.getAllByPlaceholderText('Project name');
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

    // Unsaved typing is kept when switching off
    await user.click(screen.getByRole('button', { name: 'Add folder' }));
    const folders2 = screen.getAllByPlaceholderText('Absolute folder path');
    await user.type(folders2[2]!, '/srv/unsaved');
    await user.click(screen.getByRole('button', { name: 'Switch off' }));
    await waitFor(() => expect(mocked.setLocalUsageSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      enabled: false,
      preservedKey: 42,
    })));
    expect((screen.getAllByPlaceholderText('Absolute folder path')[2] as HTMLInputElement).value).toBe('/srv/unsaved');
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

    mocked.getSpend.mockResolvedValue({
      month: '2026-12', dataUpTo: '2026-12-05T10:00:00.000Z',
      rows: [{ date: '2026-12-05', workspace: 'alpha', model: 'claude-opus-5-6', costUsd: 12.5, tokens: 1000, unpricedTokens: 0 }],
    });
    mocked.getLocalUsageSettings.mockRejectedValue(Object.assign(new Error('server down'), { status: 500 }));
    render(<SpendTab ws="all" month="2026-12" workspaces={[]} a={null} status={<div>loading</div>} money={money} />);
    expect((await screen.findAllByText('$12.50')).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole('region', { name: 'On and outside the board' })).toBeNull();
  });

  it('shows the exact-split note when the month starts before exactSplitFrom, omits it on/after, and handles no kept run yet while keeping the uncertain-runs note', async () => {
    const mocked = await getApiMock();
    mocked.getLocalUsageSettings.mockResolvedValue({ enabled: true, since: '2026-12-01', nameRules: [], boardFolders: [] });

    // 1. Shown month starts before exactSplitFrom -> shows dated sentence + keeps uncertain-runs note
    mocked.getLocalUsage.mockResolvedValueOnce(makeMonth({
      month: '2026-12',
      exactSplitFrom: '2026-12-16',
      summary: { ...makeMonth().summary, boardRunsUncertain: 2 },
    }));
    const { rerender } = render(<LocalUsagePanel month="2026-12" money={money} />);
    await screen.findByText(/This is not a bill:/);
    const panel = screen.getByRole('region', { name: 'On and outside the board' });
    expect(panel.textContent).toContain("The split is exact from 16 December 2026; on earlier days, some of the board's work may be counted under 'Everything else'.");
    expect(panel.textContent).toContain("Up to 2 runs of the board could not be recognised for certain. Their use may be counted under 'Everything else'.");

    // 2. Shown month starts on exactSplitFrom -> sentence omitted
    mocked.getLocalUsage.mockResolvedValueOnce(makeMonth({ month: '2027-01', exactSplitFrom: '2027-01-01' }));
    rerender(<LocalUsagePanel month="2027-01" money={money} />);
    await waitFor(() => expect(panel.textContent).toContain('Jan 2027'));
    await screen.findByText(/This is not a bill:/);
    expect(panel.textContent).not.toContain('The split is exact from');
    expect(panel.textContent).not.toContain("Some of the board's work may be counted under 'Everything else'.");

    // 3. No run kept yet (exactSplitFrom: null) -> shows shorter sentence + keeps uncertain-runs note
    mocked.getLocalUsage.mockResolvedValueOnce(makeMonth({
      month: '2026-11',
      exactSplitFrom: null,
      summary: { ...makeMonth().summary, boardRunsUncertain: 1 },
    }));
    rerender(<LocalUsagePanel month="2026-11" money={money} />);
    await waitFor(() => expect(panel.textContent).toContain('Nov 2026'));
    await waitFor(() => expect(panel.textContent).toContain("Some of the board's work may be counted under 'Everything else'."));
    expect(panel.textContent).not.toContain('The split is exact from');
    expect(panel.textContent).toContain("Up to 1 runs of the board could not be recognised for certain. Their use may be counted under 'Everything else'.");
  });
});
