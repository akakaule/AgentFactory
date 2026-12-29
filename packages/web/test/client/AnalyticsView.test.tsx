import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AnalyticsView } from '../../client/src/views/AnalyticsView.js';
import { monthLabel, recentMonths, type AnalyticsData, type AnalyticsTaskRow, type ResultKind, type SpendMonth } from '../../client/src/metrics.js';

vi.mock('../../client/src/api.js', () => ({
  api: {
    getAnalytics: vi.fn(),
    getSpend: vi.fn(),
    listWorkspaces: vi.fn().mockResolvedValue([]),
  },
  eventsUrl: () => '/events',
}));

async function getApiMock() {
  const mod = await import('../../client/src/api.js');
  return mod.api as unknown as {
    getAnalytics: ReturnType<typeof vi.fn>;
    getSpend: ReturnType<typeof vi.fn>;
    listWorkspaces: ReturnType<typeof vi.fn>;
  };
}

let versionBump: (() => void) | undefined;
beforeEach(async () => {
  vi.resetAllMocks();
  const mocked = await getApiMock();
  mocked.getSpend.mockResolvedValue(spend(0));
  mocked.listWorkspaces.mockResolvedValue([]);
  versionBump = undefined;
  globalThis.EventSource = vi.fn().mockImplementation(() => ({
    addEventListener: vi.fn((name: string, fn: () => void) => {
      if (name === 'version') versionBump = fn;
    }),
    removeEventListener: vi.fn(), close: vi.fn(),
    get onerror() { return null; }, set onerror(_fn: unknown) {},
  })) as unknown as typeof EventSource;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const H = 3600000;
const D = 24 * H;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MONTHS = recentMonths(Date.now(), 3);
/** One month of spend: an Anthropic row in alpha and (optionally) a partly unpriced OpenAI row in beta. */
function spend(anthropic: number, openai = 0, month = MONTHS[0]!): SpendMonth {
  return {
    month, dataUpTo: anthropic || openai ? `${month}-02T10:00:00.000Z` : null,
    rows: [
      ...(anthropic ? [{ date: `${month}-02`, workspace: 'alpha', model: 'claude-opus-5-5', costUsd: anthropic, tokens: 1000, unpricedTokens: 0 }] : []),
      ...(openai ? [{ date: `${month}-02`, workspace: 'beta', model: 'gpt-6.1-sol', costUsd: openai, tokens: 500, unpricedTokens: 200 }] : []),
    ],
  };
}
const headline = (panel: HTMLElement) => panel.querySelector('.an-spend-total')?.textContent;

const workspace = (id: number, name: string) => ({
  id, name, repoPath: `C:/Git/${name}`, policy: null, verifyCommand: null, hasPat: false,
  promptOverrides: {}, createdAt: '2026-08-01T00:00:00.000Z',
});

let seq = 0;
function doneRow(over: Partial<AnalyticsTaskRow> = {}): AnalyticsTaskRow {
  seq += 1;
  return {
    key: `AF-${seq}`, title: `Task ${seq}`, workspace: 'default', status: 'done', doneAt: ago(H),
    queueMin: 20, workMin: 40, reviewMin: 60, blockedMin: 0, deliveringMin: 0,
    rounds: 0, reopened: false, claimCount: 1, worker: 'worker-1', branch: `feature/AF-${seq}-t`,
    stageTokens: { implementation: 12000 },
    model: 'claude-fable-5', tokensIn: 10000, tokensOut: 2000, costUsd: 0.5,
    aiReviewFindings: null,
    ...over,
  };
}
const analytics = (tasks: AnalyticsTaskRow[], over: Partial<AnalyticsData> = {}): AnalyticsData => ({ tasks, stranded: [], failures: [], ...over });

/** The Spend tab's month is a calendar month; the task-level rows must complete inside it. */
const thisMonth = () => new Date().toISOString().slice(0, 7);
const inThisMonth = () => {
  const now = Date.now();
  const start = Date.parse(`${thisMonth()}-01T00:00:00.000Z`);
  return new Date(Math.max(start, now - H)).toISOString();
};

async function openTab(name: 'Overview' | 'Quality' | 'Spend') {
  const user = userEvent.setup();
  await user.click(within(screen.getByRole('navigation', { name: 'Analytics sections' })).getByRole('button', { name: new RegExp(`^${name}`) }));
  return user;
}

describe('AnalyticsView shell', () => {
  it('opens on Overview with 7d selected and shares the period selector with Quality but not Spend', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([doneRow()]));
    const onRange = vi.fn();
    const user = userEvent.setup();

    render(<AnalyticsView ws="all" rangeDays={7} onRange={onRange} />);

    const tabs = screen.getByRole('navigation', { name: 'Analytics sections' });
    expect(within(tabs).getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-pressed', 'true');
    const period = screen.getByRole('group', { name: 'Period' });
    expect(within(period).getByRole('button', { name: '7d' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(period).getByRole('button', { name: '24h' }));
    expect(onRange).toHaveBeenCalledWith(1);
    await user.click(within(period).getByRole('button', { name: '30d' }));
    expect(onRange).toHaveBeenCalledWith(30);
    await user.click(within(period).getByRole('button', { name: 'All' }));
    expect(onRange).toHaveBeenCalledWith(null);

    await openTab('Quality');
    expect(screen.getByRole('group', { name: 'Period' })).toBeInTheDocument();
    await openTab('Spend');
    expect(screen.queryByRole('group', { name: 'Period' })).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Month' })).toBeInTheDocument();
    expect(screen.getByText('Calendar month · UTC')).toBeInTheDocument();
  });

  it('surfaces a failed load with a working Retry instead of an endless loading state', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics
      .mockRejectedValueOnce(new Error('Request timed out — reload the page and try again.'))
      .mockResolvedValueOnce(analytics([doneRow()]));
    const user = userEvent.setup();

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);

    expect(await screen.findByText("Couldn't load analytics")).toBeInTheDocument();
    expect(screen.getByText(/timed out/i)).toBeInTheDocument();
    expect(screen.queryByText('Loading analytics…')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /^Tasks done/ })).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load analytics")).not.toBeInTheDocument();
  });

  it('shows a loading state until analytics arrive', async () => {
    const mocked = await getApiMock();
    const pending = deferred<AnalyticsData>();
    mocked.getAnalytics.mockReturnValue(pending.promise);

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    expect(screen.getByText('Loading analytics…')).toBeInTheDocument();
    await act(async () => { pending.resolve(analytics([doneRow()])); });
    expect(screen.queryByText('Loading analytics…')).not.toBeInTheDocument();
  });

  it('refetches analytics on a live version bump', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics
      .mockResolvedValueOnce(analytics([doneRow()]))
      .mockResolvedValueOnce(analytics([doneRow(), doneRow()]));

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    const done = await screen.findByRole('button', { name: /^Tasks done/ });
    expect(done).toHaveTextContent(/^Tasks done1/);
    await act(async () => { versionBump?.(); });
    await waitFor(() => expect(screen.getByRole('button', { name: /^Tasks done/ })).toHaveTextContent(/^Tasks done2/));
  });
});

describe('Overview', () => {
  it('shows the four measures for the workspace and compares them with the prior equal period', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([
      doneRow({ doneAt: ago(H), costUsd: 2, rounds: 0 }),
      doneRow({ doneAt: ago(2 * H), costUsd: null, rounds: 1 }),
      doneRow({ doneAt: ago(3 * H), workspace: 'other' }),
      doneRow({ doneAt: ago(8 * D), costUsd: 1 }), // prior 7 days
    ]));

    render(<AnalyticsView ws="default" rangeDays={7} onRange={vi.fn()} />);

    const done = await screen.findByRole('button', { name: /^Tasks done/ });
    expect(done).toHaveAttribute('aria-pressed', 'true');
    expect(done).toHaveTextContent('2');
    expect(done).toHaveTextContent('↑ 1 vs prior 7d');
    expect(screen.getByRole('button', { name: /^First-pass approval/ })).toHaveTextContent('50%');
    expect(screen.getByRole('button', { name: /^First-pass approval/ })).toHaveTextContent('1 of 2 on first pass');
    const cost = screen.getByRole('button', { name: /^Cost per task/ });
    expect(cost).toHaveTextContent('$2.00');
    expect(cost).toHaveTextContent('1 of 2 priced');
  });

  it('shows n/a, never $0, when no completed task in the period was priced', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([doneRow({ costUsd: null })]));

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    const cost = await screen.findByRole('button', { name: /^Cost per task/ });
    expect(cost).toHaveTextContent('n/a');
    expect(cost).toHaveTextContent('0 of 1 priced');
  });

  it('does not compare All with a prior period', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([doneRow({ doneAt: ago(90 * D) }), doneRow()]));

    render(<AnalyticsView ws="all" rangeDays={null} onRange={vi.fn()} />);
    const done = await screen.findByRole('button', { name: /^Tasks done/ });
    expect(done).toHaveTextContent('2');
    expect(done).not.toHaveTextContent('vs prior');
  });

  it('charts the selected measure in buckets that cover the period and updates the ranked tasks', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([
      doneRow({ key: 'AF-1', doneAt: ago(H), queueMin: 5, workMin: 10, reviewMin: 10 }),
      doneRow({ key: 'AF-2', doneAt: ago(5 * H), queueMin: 5, workMin: 10, reviewMin: 500 }),
    ]));
    const user = userEvent.setup();

    render(<AnalyticsView ws="all" rangeDays={1} onRange={vi.fn()} />);

    const chart = await screen.findByRole('region', { name: 'Throughput' });
    expect(within(chart).getAllByRole('img')).toHaveLength(6); // 4-hour buckets over 24h

    await user.click(screen.getByRole('button', { name: /^Median cycle/ }));
    expect(screen.getByRole('button', { name: /^Median cycle/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('region', { name: 'Median cycle time' })).toBeInTheDocument();
    const list = screen.getByRole('region', { name: 'Longest cycles' });
    const rows = within(list).getAllByRole('button', { expanded: false });
    expect(rows[0]).toHaveTextContent('AF-2');
  });

  it('ranks tasks by the longest median stage first, then by any stage picked', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([
      doneRow({ key: 'AF-1', queueMin: 300, workMin: 10, reviewMin: 60 }),
      doneRow({ key: 'AF-2', queueMin: 2, workMin: 50, reviewMin: 90 }),
      doneRow({ key: 'AF-3', queueMin: 1, workMin: 20, reviewMin: 80 }),
    ]));
    const user = userEvent.setup();

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);

    const stages = await screen.findByRole('region', { name: 'Time by stage' });
    const review = within(stages).getByRole('button', { name: /^Rank tasks by Review wait/ });
    expect(review).toHaveAttribute('aria-pressed', 'true');
    expect(review).toHaveAccessibleName('Rank tasks by Review wait, median 1.3h, P90 1.5h');
    let list = screen.getByRole('region', { name: 'Longest review waits' });
    expect(within(list).getAllByRole('button', { expanded: false })[0]).toHaveTextContent('AF-2');

    await user.click(within(stages).getByRole('button', { name: /^Rank tasks by Queue wait/ }));
    list = screen.getByRole('region', { name: 'Longest queue waits' });
    expect(within(list).getAllByRole('button', { expanded: false })[0]).toHaveTextContent('AF-1');
  });

  it('pages through ranked tasks and expands a row into its breakdown with a way to open the task', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics(Array.from({ length: 10 }, (_, i) => doneRow({
      key: `AF-${100 + i}`, title: `Task ${i}`, doneAt: ago((i + 1) * H), rounds: i === 9 ? 2 : 0,
      ...(i === 9 ? { tokensIn: null, tokensOut: null, costUsd: null, model: null } : {}),
    }))));
    const onOpen = vi.fn();
    const user = userEvent.setup();

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} onOpen={onOpen} />);
    await user.click(await screen.findByRole('button', { name: /^Tasks done/ }));

    const list = screen.getByRole('region', { name: 'Recently completed' });
    expect(within(list).getByText('1–8 of 10')).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Previous tasks' })).toBeDisabled();
    await user.click(within(list).getByRole('button', { name: 'Next tasks' }));
    expect(within(list).getByText('9–10 of 10')).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Next tasks' })).toBeDisabled();
    expect(within(list).getByRole('button', { name: 'Previous tasks' })).toHaveFocus();

    const row = within(list).getByRole('button', { name: /AF-109/ });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    await user.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    const detail = within(list).getByRole('group', { name: 'AF-109 details' });
    expect(detail).toHaveTextContent('2 feedback rounds');
    expect(detail).toHaveTextContent('No usage reported');
    expect(detail).toHaveTextContent('Review wait 1h');
    await user.click(within(detail).getByRole('button', { name: 'Open AF-109' }));
    expect(onOpen).toHaveBeenCalledWith('AF-109');
  });

  it('expands rows from the keyboard', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([doneRow({ key: 'AF-55' })]));
    const user = userEvent.setup();

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    const row = await screen.findByRole('button', { name: /AF-55/ });
    row.focus();
    await user.keyboard('{Enter}');
    expect(row).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard(' ');
    expect(row).toHaveAttribute('aria-expanded', 'false');
  });

  it('makes no fixed bottleneck or trend claims', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([doneRow()]));

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    await screen.findByRole('button', { name: /^Tasks done/ });
    expect(screen.queryByText(/bottleneck/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/cluster around/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/dominates/i)).not.toBeInTheDocument();
  });

  it('points to Quality when nothing completed but supervisors failed', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([], { failures: [{ reason: 'timeout', workspace: 'default', at: ago(H) }] }));
    const user = userEvent.setup();

    render(<AnalyticsView ws="default" rangeDays={7} onRange={vi.fn()} />);

    expect(await screen.findByText('No completed tasks')).toBeInTheDocument();
    expect(within(screen.getByRole('navigation', { name: 'Analytics sections' })).getByRole('button', { name: 'Quality (1)' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'View 1 supervisor failure in Quality' }));
    expect(within(screen.getByRole('navigation', { name: 'Analytics sections' })).getByRole('button', { name: /^Quality/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('region', { name: 'Supervisor failures' })).toHaveTextContent('Timed out');
  });

  it('follows the workspace from the app switcher', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([doneRow({ workspace: 'alpha' }), doneRow({ workspace: 'beta' }), doneRow({ workspace: 'beta' })]));

    const { rerender } = render(<AnalyticsView ws="alpha" rangeDays={7} onRange={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /^Tasks done/ })).toHaveTextContent(/^Tasks done1/);
    rerender(<AnalyticsView ws="beta" rangeDays={7} onRange={vi.fn()} />);
    expect(screen.getByRole('button', { name: /^Tasks done/ })).toHaveTextContent(/^Tasks done2/);
  });

  it('resets the ranking to the longest stage when the period changes', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([doneRow({ queueMin: 1, workMin: 2, reviewMin: 90 })]));
    const user = userEvent.setup();

    const { rerender } = render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /^Cost per task/ }));
    expect(screen.getByRole('region', { name: 'Highest cost tasks' })).toBeInTheDocument();
    rerender(<AnalyticsView ws="all" rangeDays={30} onRange={vi.fn()} />);
    expect(screen.getByRole('region', { name: 'Longest review waits' })).toBeInTheDocument();
  });
});

describe('Quality', () => {
  it('shows rates over the right denominators, rounds, failures and reworked tasks', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([
      doneRow({ key: 'AF-1', rounds: 0, aiReviewFindings: 0 }),
      doneRow({ key: 'AF-2', rounds: 2, reopened: true, aiReviewFindings: 3 }),
      doneRow({ key: 'AF-3', rounds: 1 }),
      doneRow({ key: 'AF-4', rounds: 0 }),
    ], { failures: [
      { reason: 'timeout', workspace: 'default', at: ago(H) },
      { reason: 'crashed', workspace: 'default', at: ago(H) },
      { reason: 'crashed', workspace: 'default', at: ago(40 * D) }, // outside 7d
    ] }));

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    await screen.findByRole('button', { name: /^Tasks done/ });
    await openTab('Quality');

    const cards = screen.getByRole('region', { name: 'Quality measures' });
    expect(within(cards).getByText('First-pass approval').parentElement).toHaveTextContent('50%2 of 4 completed tasks');
    expect(within(cards).getByText('Reopen rate').parentElement).toHaveTextContent('25%1 of 4 completed tasks');
    expect(within(cards).getByText('AI override rate').parentElement).toHaveTextContent('50%1 of 2 AI-reviewed tasks');
    expect(within(cards).getByText('Supervisor failures').parentElement).toHaveTextContent('2');

    expect(screen.getByRole('region', { name: 'Feedback rounds' })).toHaveTextContent('First pass2One round1Two or more1');
    const failures = screen.getByRole('region', { name: 'Supervisor failures' });
    expect(failures).toHaveTextContent('Timed out1');
    expect(failures).toHaveTextContent('Crashed1');

    const rework = screen.getByRole('region', { name: 'Tasks with rework' });
    const rows = within(rework).getAllByRole('button', { expanded: false });
    expect(rows.map((r) => r.textContent?.match(/AF-\d/)?.[0])).toEqual(['AF-2', 'AF-3']);
  });

  it('reads n/a with no completed tasks while still listing failures', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([], { failures: [{ reason: 'permission_denied', workspace: 'default', at: ago(H) }] }));

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    await screen.findByText('No completed tasks');
    await openTab('Quality');

    const cards = screen.getByRole('region', { name: 'Quality measures' });
    expect(within(cards).getByText('First-pass approval').parentElement).toHaveTextContent('n/a');
    expect(within(cards).getByText('AI override rate').parentElement).toHaveTextContent('No AI reviews');
    expect(screen.getByRole('region', { name: 'Supervisor failures' })).toHaveTextContent('Permission denied1');
  });

  it('keeps Task Intelligence collapsed and labels its global all-time scope', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([doneRow()], { intake: {
      assessments: 12, unavailable: 1, unavailableRate: 1 / 12, latencyP50: 800, latencyP95: 2400,
      failuresByKind: {}, coverage: { numerator: 9, denominator: 10 }, reassessments: 3, overrides: 2, authFailuresIncluded: false,
    } }));
    const user = userEvent.setup();

    render(<AnalyticsView ws="alpha" rangeDays={7} onRange={vi.fn()} />);
    await screen.findByText(/No completed tasks/);
    await openTab('Quality');

    const summary = screen.getByText('Task Intelligence').closest('summary')!;
    expect(summary).toHaveTextContent('All workspaces · all time');
    const details = summary.closest('details')!;
    expect(details).not.toHaveAttribute('open');
    await user.click(summary);
    expect(details).toHaveAttribute('open');
    expect(details).toHaveTextContent('12 assessments');
  });
});

describe('Spend', () => {
  it('fetches the selected UTC month for the app workspace, independent of the period', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([]));

    const { rerender } = render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} workspaces={[workspace(1, 'alpha'), workspace(2, 'all')]} />);
    expect(mocked.getSpend).not.toHaveBeenCalled(); // only the Spend tab loads monthly spend
    const user = await openTab('Spend');
    await waitFor(() => expect(mocked.getSpend).toHaveBeenLastCalledWith(MONTHS[0], undefined));

    await user.selectOptions(screen.getByRole('combobox', { name: 'Month' }), MONTHS[1]!);
    await waitFor(() => expect(mocked.getSpend).toHaveBeenLastCalledWith(MONTHS[1], undefined));

    rerender(<AnalyticsView ws="alpha" rangeDays={7} onRange={vi.fn()} workspaces={[workspace(1, 'alpha')]} />);
    await waitFor(() => expect(mocked.getSpend).toHaveBeenLastCalledWith(MONTHS[1], 'alpha'));
    const calls = mocked.getSpend.mock.calls.length;
    rerender(<AnalyticsView ws="alpha" rangeDays={30} onRange={vi.fn()} workspaces={[workspace(1, 'alpha')]} />);
    expect(mocked.getSpend).toHaveBeenCalledTimes(calls);
    expect(screen.getByRole('combobox', { name: 'Month' })).toHaveValue(MONTHS[1]);
  });

  it('draws the monthly chart with its provider split, coverage and unpriced usage', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([]));
    mocked.getSpend.mockResolvedValue(spend(2, 0.25));

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    await openTab('Spend');

    const panel = screen.getByRole('region', { name: 'Spend' });
    expect(within(panel).getByText(`Spend on board tasks, all workspaces, ${monthLabel(MONTHS[0]!)}`)).toBeInTheDocument();
    await waitFor(() => expect(headline(panel)).toBe('$2.25'));
    const legend = within(panel.querySelector<HTMLElement>('.an-spend-legend')!);
    expect(legend.getByText('Anthropic')).toBeInTheDocument();
    expect(legend.getByText('$0.25')).toBeInTheDocument();
    expect(within(panel).getByText(/200 tokens have no price/)).toBeInTheDocument();
    expect(within(panel).getByTitle(`${MONTHS[0]}-02 · Anthropic $2.00 · OpenAI $0.25`)).toBeInTheDocument();
    expect(within(panel).getByText(/Usage reported by UTC day/)).toBeInTheDocument();
    expect(within(panel).getByText(/Data up to/)).toBeInTheDocument();
    expect(within(panel).getByText(/Last fetched/)).toBeInTheDocument();
  });

  it('labels the spend card, note, loading text and chart for board tasks across cost, tokens and workspaces', async () => {
    const mocked = await getApiMock();
    const allPending = deferred<SpendMonth>();
    const wsPending = deferred<SpendMonth>();
    const mon = monthLabel(MONTHS[0]!);
    mocked.getAnalytics.mockResolvedValue(analytics([]));
    mocked.getSpend.mockReturnValueOnce(allPending.promise).mockReturnValueOnce(wsPending.promise);

    const { rerender } = render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    const user = await openTab('Spend');
    const panel = screen.getByRole('region', { name: 'Spend' });

    expect(within(panel).getByText(`Loading board spend for all workspaces, ${mon}…`)).toBeInTheDocument();
    await act(async () => { allPending.resolve(spend(2, 0.25)); });

    expect(within(panel).getByText(`Spend on board tasks, all workspaces, ${mon}`)).toBeInTheDocument();
    expect(within(panel).queryByText(/^Total (spend|tokens)/)).not.toBeInTheDocument();
    expect(within(panel).getByText('Work outside the board is not included.')).toBeInTheDocument();
    expect(within(panel).getByRole('img', { name: `Daily board spend for all workspaces, ${mon}` })).toBeInTheDocument();

    await user.click(within(panel).getByRole('button', { name: 'Tokens' }));
    expect(within(panel).getByText(`Tokens on board tasks, all workspaces, ${mon}`)).toBeInTheDocument();
    expect(within(panel).getByText('Work outside the board is not included.')).toBeInTheDocument();
    expect(within(panel).getByRole('img', { name: `Daily board tokens for all workspaces, ${mon}` })).toBeInTheDocument();

    rerender(<AnalyticsView ws="alpha" rangeDays={7} onRange={vi.fn()} />);
    expect(within(panel).getByText(`Loading board spend for alpha, ${mon}…`)).toBeInTheDocument();
    await act(async () => { wsPending.resolve(spend(0)); });

    expect(within(panel).getByText(`Tokens on board tasks, alpha, ${mon}`)).toBeInTheDocument();
    expect(within(panel).getByText('Work outside the board is not included.')).toBeInTheDocument();
    expect(within(panel).getByRole('img', { name: `Daily board tokens for alpha, ${mon}` })).toBeInTheDocument();

    await user.click(within(panel).getByRole('button', { name: 'Cost' }));
    expect(within(panel).getByText(`Spend on board tasks, alpha, ${mon}`)).toBeInTheDocument();
    expect(within(panel).getByText('Work outside the board is not included.')).toBeInTheDocument();
    expect(within(panel).getByRole('img', { name: `Daily board spend for alpha, ${mon}` })).toBeInTheDocument();
  });

  it('switches between cost and tokens and between provider and workspace splits without refetching', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([]));
    mocked.getSpend.mockResolvedValue(spend(2, 0.25));

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    const user = await openTab('Spend');
    const panel = screen.getByRole('region', { name: 'Spend' });
    await waitFor(() => expect(headline(panel)).toBe('$2.25'));

    await user.click(within(panel).getByRole('button', { name: 'Tokens' }));
    expect(headline(panel)).toBe('1.5k');
    await user.click(within(panel).getByRole('button', { name: 'By workspace' }));
    expect(within(panel).getAllByText('alpha').length).toBeGreaterThanOrEqual(1);
    expect(mocked.getSpend).toHaveBeenCalledTimes(1);
  });

  it('ignores stale results and stale rejections after the month changes', async () => {
    const mocked = await getApiMock();
    const first = deferred<SpendMonth>();
    mocked.getAnalytics.mockResolvedValue(analytics([]));
    mocked.getSpend
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(spend(2200, 0, MONTHS[1]));

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    const user = await openTab('Spend');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Month' }), MONTHS[1]!);
    const panel = screen.getByRole('region', { name: 'Spend' });
    await waitFor(() => expect(headline(panel)).toBe('$2,200.00'));

    await act(async () => { first.resolve(spend(100)); });
    expect(headline(panel)).toBe('$2,200.00');

    const staleFailure = deferred<SpendMonth>();
    mocked.getSpend
      .mockReturnValueOnce(staleFailure.promise)
      .mockResolvedValueOnce(spend(3300, 0, MONTHS[1]));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Month' }), MONTHS[0]!);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Month' }), MONTHS[1]!);
    await waitFor(() => expect(headline(panel)).toBe('$3,300.00'));

    await act(async () => { staleFailure.reject(new Error('stale selection failed')); });
    expect(within(panel).queryByText(/stale selection failed/i)).not.toBeInTheDocument();
    expect(headline(panel)).toBe('$3,300.00');
  });

  it('surfaces the current rejection with its selection and retries it', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([]));
    mocked.getSpend
      .mockRejectedValueOnce(new Error('spend unavailable'))
      .mockResolvedValueOnce(spend(900));

    render(<AnalyticsView ws="alpha" rangeDays={7} onRange={vi.fn()} />);
    const user = await openTab('Spend');
    const panel = screen.getByRole('region', { name: 'Spend' });

    expect(await within(panel).findByText(`Couldn't load board spend for alpha, ${monthLabel(MONTHS[0]!)}`)).toBeInTheDocument();
    expect(within(panel).getByText('spend unavailable')).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(headline(panel)).toBe('$900.00'));
  });

  it('coalesces repeated stream bumps into exactly one same-selection follow-up', async () => {
    const mocked = await getApiMock();
    const initial = deferred<SpendMonth>();
    const followUp = deferred<SpendMonth>();
    mocked.getAnalytics.mockResolvedValue(analytics([]));
    mocked.getSpend.mockReturnValueOnce(initial.promise).mockReturnValueOnce(followUp.promise);

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    await openTab('Spend');
    await waitFor(() => expect(mocked.getSpend).toHaveBeenCalledTimes(1));

    await act(async () => { versionBump?.(); versionBump?.(); versionBump?.(); });
    expect(mocked.getSpend).toHaveBeenCalledTimes(1);

    const panel = screen.getByRole('region', { name: 'Spend' });
    await act(async () => { initial.resolve(spend(100)); });
    await waitFor(() => expect(mocked.getSpend).toHaveBeenCalledTimes(2));
    await act(async () => { followUp.resolve(spend(200)); });
    await waitFor(() => expect(headline(panel)).toBe('$200.00'));
    expect(mocked.getSpend).toHaveBeenCalledTimes(2);
  });

  it('shows cost per result for the month, including overlapping review spend', async () => {
    const mocked = await getApiMock();
    const at = inThisMonth();
    const day = at.slice(0, 10);
    const ev = (kind: ResultKind, stage: string | null) => ({ kind, stage, workspace: 'alpha', at });
    mocked.getAnalytics.mockResolvedValue(analytics([doneRow({ workspace: 'alpha', doneAt: at })], {
      resultCosts: {
        spend: [
          { day, stage: 'implementation', role: 'worker', workspace: 'alpha', costUsd: 30 },
          { day, stage: 'implementation', role: 'review', workspace: 'alpha', costUsd: 6 },
          { day, stage: 'description', role: 'worker', workspace: 'alpha', costUsd: 8 },
          { day: '1999-01-01', stage: 'implementation', role: 'worker', workspace: 'alpha', costUsd: 999 },
        ],
        results: [
          ev('merged_pr', 'implementation'), ev('merged_pr', 'implementation'),
          ev('approved_spec', 'description'),
          ev('review', 'implementation'), ev('review', 'implementation'), ev('review', 'implementation'),
          ev('send_back', 'implementation'), ev('delivery_repair', 'implementation'), ev('reopen', 'implementation'),
        ],
      },
    }));

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    await openTab('Spend');

    const panel = await screen.findByRole('region', { name: 'Cost per result' });
    const pr = within(panel).getByRole('row', { name: /Merged PR/ });
    expect(within(pr).getByText('$36.00')).toBeInTheDocument();
    expect(within(pr).getByText('$18.00')).toBeInTheDocument();
    expect(pr).toHaveTextContent('2 · 1.0 / result');
    const review = within(panel).getByRole('row', { name: /AI review/ });
    expect(within(review).getByText('$2.00')).toBeInTheDocument();
    expect(within(panel).getByText('$44.00 spent')).toBeInTheDocument();
    expect(panel).toHaveTextContent(/AI review spend is also part of/);
    expect(panel).toHaveTextContent(`UTC, ${monthLabel(MONTHS[0]!)}`);
  });

  it('breaks spend down by workspace, task and tokens for tasks completed in the month', async () => {
    const mocked = await getApiMock();
    const at = inThisMonth();
    mocked.getAnalytics.mockResolvedValue(analytics([
      doneRow({ key: 'AF-7', title: 'Add search', workspace: 'alpha', doneAt: at, branch: 'feature/AF-7-add-search', tokensIn: 40000, tokensOut: 2000, costUsd: 1.25 }),
      doneRow({ key: 'AF-8', title: 'Fix scroll', workspace: 'alpha', doneAt: at, tokensIn: null, tokensOut: null, costUsd: null, model: null }),
      doneRow({ key: 'AF-9', title: 'Old', workspace: 'alpha', doneAt: '1999-01-15T00:00:00.000Z', costUsd: 50 }),
    ]));
    const onOpen = vi.fn();

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} onOpen={onOpen} />);
    const user = await openTab('Spend');

    const tasks = await screen.findByRole('region', { name: 'Spend by task' });
    expect(tasks).toHaveTextContent(`Tasks completed in ${monthLabel(MONTHS[0]!)} (UTC)`);
    const rows = within(tasks).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText('$1.25')).toBeInTheDocument();
    expect(within(rows[1]!).getAllByText('n/a')).toHaveLength(4);
    await user.click(within(rows[1]!).getByRole('button', { name: 'AF-8' }));
    expect(onOpen).toHaveBeenCalledWith('AF-8');

    const ws = screen.getByRole('region', { name: 'Spend by workspace' });
    expect(within(ws).getByText('$1.25 total')).toBeInTheDocument();

    const tokens = screen.getByRole('region', { name: 'Tokens' });
    expect(within(tokens).getByText('claude-fable-5')).toBeInTheDocument();
    await user.click(within(tokens).getByRole('button', { name: 'Branch' }));
    expect(within(tokens).getByText('AF-7-add-search')).toBeInTheDocument();
    await user.click(within(tokens).getByRole('button', { name: 'Stage' }));
    expect(within(tokens).getByText('implementation')).toBeInTheDocument();
    await user.click(within(tokens).getByRole('button', { name: 'Workspace' }));
    expect(within(tokens).getByText('alpha')).toBeInTheDocument();
    expect(within(tokens).getByText('1 of 2')).toBeInTheDocument();
  });

  it('shows the monthly chart even with no completed tasks', async () => {
    const mocked = await getApiMock();
    mocked.getAnalytics.mockResolvedValue(analytics([]));
    mocked.getSpend.mockResolvedValue(spend(5));

    render(<AnalyticsView ws="all" rangeDays={7} onRange={vi.fn()} />);
    await openTab('Spend');
    const panel = screen.getByRole('region', { name: 'Spend' });
    await waitFor(() => expect(headline(panel)).toBe('$5.00'));
    expect(screen.getByText(`No tasks completed in ${monthLabel(MONTHS[0]!)} (UTC).`)).toBeInTheDocument();
  });
});
