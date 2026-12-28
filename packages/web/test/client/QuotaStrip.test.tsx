import { beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QuotaLimits, QuotaStrip } from '../../client/src/components/QuotaStrip.js';
import type { QuotaEntry, QuotaView } from '../../client/src/types.js';

const api = vi.hoisted(() => ({ getQuota: vi.fn(), setQuotaAlertAt: vi.fn() }));
vi.mock('../../client/src/api.js', () => ({ api }));

const entry = (over: Partial<QuotaEntry> & { used?: number } = {}): QuotaEntry => ({
  host: 'desk', engine: 'claude', state: 'ok', error: null, readAt: new Date().toISOString(), freshUntil: '2099-01-01T00:00:00.000Z', allowed: null,
  windows: [{ pool: 'all models', minutes: 10080, usedPercent: over.used ?? 7, resetsAt: '2099-01-01T08:00:00.000Z' }], ...over,
});
const show = (entries: QuotaEntry[], over: Partial<QuotaView> = {}) => { api.getQuota.mockResolvedValue({ engines: ['claude', 'codex', 'antigravity'], alertAt: [80, 95], entries, ...over }); };
const item = async (name: string) => (await screen.findByText(name)).closest('.af-quota-item')!;

describe('QuotaStrip', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('shows normal, amber, red and unknown, never a zero for unknown', async () => {
    show([entry(), entry({ engine: 'codex', used: 80 }), entry({ engine: 'antigravity', state: 'unknown', error: 'timeout', used: 0 })]);
    const { unmount } = render(<QuotaStrip />);
    expect((await item('Claude')).className).toContain(' ok');
    expect((await item('Claude')).textContent).toContain('7% week');
    expect((await item('Codex')).className).toContain(' low');
    expect((await item('Antigravity')).className).toContain(' unknown');
    expect((await item('Antigravity')).textContent).toBe('Antigravity unknown');
    unmount();
    show([entry({ used: 99.9 })], { engines: ['claude'] });
    render(<QuotaStrip />);
    expect((await item('Claude')).className).toContain(' high');
    expect((await item('Claude')).textContent).toContain('99%');
  });

  it('shows the fullest computer, and refused when the provider says so (even after its windows passed)', async () => {
    show([
      entry(), entry({ host: 'server', used: 60 }),
      entry({ host: 'other', engine: 'codex', used: 14 }),
      entry({ host: 'refused-pc', engine: 'codex', allowed: false, windows: [] }),
    ]);
    render(<QuotaStrip />);
    expect((await item('Claude')).textContent).toContain('60%');
    expect((await item('Codex')).textContent).toContain('refused');
    expect((await item('Codex')).className).toContain(' high');
  });

  it('turns to unknown by itself when the figure runs out and the board cannot be reached', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      show([entry({ allowed: false, freshUntil: new Date(Date.now() + 60_000).toISOString() })], { engines: ['claude'] });
      render(<QuotaStrip />);
      expect((await item('Claude')).textContent).toContain('refused');
      api.getQuota.mockRejectedValue(new Error('offline'));
      await act(async () => { await vi.advanceTimersByTimeAsync(80_000); });
      expect((await item('Claude')).textContent).toBe('Claude unknown');
      await act(async () => { screen.getByRole('button', { name: 'Provider quota' }).click(); });
      expect(screen.getByText(/^desk · unknown: no current figure/)).toBeInTheDocument();
      expect(screen.queryByText(/refuses included use/)).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('never shows a little use as none', async () => {
    show([entry({ used: 0.1 })], { engines: ['claude'] });
    render(<QuotaStrip />);
    expect((await item('Claude')).textContent).toContain('<1%');
  });

  it('shows one decimal, rounded down, and colours by the exact figure', async () => {
    show([entry({ used: 79.99999999 })], { engines: ['claude'] });
    const user = userEvent.setup();
    render(<QuotaStrip />);
    expect((await item('Claude')).className).toContain(' ok');
    await user.click(screen.getByRole('button', { name: 'Provider quota' }));
    expect(screen.getByText('79.9%')).toBeInTheDocument();
  });

  it('opens the details per computer, with why a figure is unknown, and closes on Escape', async () => {
    show([entry(), entry({ host: 'server', state: 'unknown', error: 'unrecognized', used: 55 })]);
    const user = userEvent.setup();
    render(<QuotaStrip />);
    await user.click(await screen.findByRole('button', { name: 'Provider quota' }));
    const pop = within(screen.getByRole('dialog', { name: 'Quota per computer' }));
    expect(pop.getByText(/^desk · read /)).toBeInTheDocument();
    expect(pop.getByText(/^server · unknown: the answer could not be read\. Last figure, /)).toBeInTheDocument();
    expect(pop.getAllByText('Unknown: no supervisor has read it yet.')).toHaveLength(2);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('saves the two limits', async () => {
    show([]);
    api.setQuotaAlertAt.mockResolvedValue({ alertAt: [70, 95] });
    const user = userEvent.setup();
    render(<QuotaLimits />);
    const first = await screen.findByRole('spinbutton', { name: 'First quota alert, per cent' });
    await vi.waitFor(() => expect(first).toHaveValue(80));
    await user.clear(first);
    await user.type(first, '70');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.setQuotaAlertAt).toHaveBeenCalledWith([70, 95]);
    expect(await screen.findByText('Saved')).toBeInTheDocument();
  });

  it('shows sign-in expiry from 7 days before (in N days, tomorrow, today at HH:MM, ended), with date in panel, never negative', async () => {
    const now = new Date(2026, 11, 28, 1, 0, 0).getTime(); // local 01:00
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const iso = (y: number, m: number, d: number, h: number, min = 0) => new Date(y, m, d, h, min, 0).toISOString();
      const user = userEvent.setup();

      // > 7 days away: nothing shown
      show([entry({ used: 9, loginExpiresAt: iso(2027, 0, 10, 9), loginFreshUntil: iso(2099, 0, 1, 0) })], { engines: ['claude'] });
      const { unmount: u1 } = render(<QuotaStrip />);
      expect((await item('Claude')).textContent).not.toContain('sign-in');
      u1();

      // 6 days away + multiple computers (soonest wins in header strip)
      show([
        entry({ host: 'desk', used: 9, loginExpiresAt: iso(2027, 0, 3, 9), loginFreshUntil: iso(2099, 0, 1, 0) }),
        entry({ host: 'mini', used: 4, loginExpiresAt: iso(2026, 11, 29, 9), loginFreshUntil: iso(2099, 0, 1, 0) }),
      ], { engines: ['claude'] });
      const { unmount: u2 } = render(<QuotaStrip />);
      expect((await item('Claude')).textContent).toContain('sign-in ends tomorrow');
      await user.click(screen.getByRole('button', { name: 'Provider quota' }));
      const pop = within(screen.getByRole('dialog', { name: 'Quota per computer' }));
      expect(pop.getByText(/Sign-in ends in 6 days/)).toBeInTheDocument();
      expect(pop.getByText(/Sign-in ends tomorrow/)).toBeInTheDocument();
      u2();

      // today at 03:52 (local time)
      show([entry({ used: 9, loginExpiresAt: iso(2026, 11, 28, 3, 52), loginFreshUntil: iso(2099, 0, 1, 0) })], { engines: ['claude'] });
      const { unmount: u3 } = render(<QuotaStrip />);
      expect((await item('Claude')).textContent).toContain('sign-in ends today at 03:52');
      u3();

      // ended (past): 'sign-in ended', never negative
      show([entry({ used: 9, loginExpiresAt: iso(2026, 11, 26, 8), loginFreshUntil: iso(2026, 11, 26, 8, 30) })], { engines: ['claude'] });
      const { unmount: u4 } = render(<QuotaStrip />);
      const txt = (await item('Claude')).textContent ?? '';
      expect(txt).toContain('sign-in ended');
      expect(txt).not.toMatch(/-\d/);
      u4();
    } finally { vi.useRealTimers(); }
  });

  it('drops a future sign-in warning offline when its freshness runs out, but keeps sign-in ended', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const future = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
      const fresh = new Date(Date.now() + 60_000).toISOString();
      show([entry({ loginExpiresAt: future, loginFreshUntil: fresh, freshUntil: fresh })], { engines: ['claude'] });
      const { unmount } = render(<QuotaStrip />);
      expect((await item('Claude')).textContent).toContain('sign-in ends in 3 days');
      api.getQuota.mockRejectedValue(new Error('offline'));
      await act(async () => { await vi.advanceTimersByTimeAsync(80_000); });
      expect((await item('Claude')).textContent).not.toContain('sign-in');
      unmount();

      const ended = new Date(Date.now() - 60_000).toISOString();
      show([entry({ state: 'unknown', error: 'failed', loginExpiresAt: ended, loginFreshUntil: new Date(Date.now() + 60_000).toISOString() })], { engines: ['claude'] });
      render(<QuotaStrip />);
      expect((await item('Claude')).textContent).toContain('sign-in ended');
      await act(async () => { await vi.advanceTimersByTimeAsync(80_000); });
      expect((await item('Claude')).textContent).toContain('sign-in ended');
    } finally { vi.useRealTimers(); }
  });
});
