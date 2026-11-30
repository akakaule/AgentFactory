import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DisplayCurrencyCard } from '../../client/src/components/DisplayCurrencyCard.js';
import { USD_DISPLAY, setDisplayCurrencyState, formatMoney, useDisplayCurrency } from '../../client/src/currency.js';

vi.mock('../../client/src/api.js', () => ({ api: { setDisplayCurrency: vi.fn() } }));
import { api } from '../../client/src/api.js';
const setDisplayCurrency = (api as unknown as { setDisplayCurrency: ReturnType<typeof vi.fn> }).setDisplayCurrency;

/** A cost elsewhere on the board, to prove a save re-renders it. */
function Cost() {
  const cur = useDisplayCurrency();
  return <span data-testid="cost">{formatMoney(10, cur)}</span>;
}

describe('Agents › Prices: display currency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    act(() => setDisplayCurrencyState(USD_DISPLAY));
    setDisplayCurrency.mockImplementation(async (b: unknown) => b);
  });

  it('needs a rate before DKK can be saved', async () => {
    render(<DisplayCurrencyCard />);
    const save = screen.getByRole('button', { name: 'Save currency' });
    expect(save).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'DKK' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/kroner one dollar is/);
    expect(save).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Kroner per US dollar'), '0');
    expect(save).toBeDisabled();
  });

  it('saves DKK with a Danish-style rate and re-renders costs elsewhere', async () => {
    render(<><DisplayCurrencyCard /><Cost /></>);
    expect(screen.getByTestId('cost')).toHaveTextContent('$10.00');
    await userEvent.click(screen.getByRole('button', { name: 'DKK' }));
    await userEvent.type(screen.getByLabelText('Kroner per US dollar'), '6,5');
    await userEvent.click(screen.getByRole('button', { name: 'Save currency' }));
    expect(setDisplayCurrency).toHaveBeenCalledWith({ currency: 'DKK', usdToDkk: 6.5 });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.getByTestId('cost').textContent?.replace(/ /g, ' ')).toBe('65,00 kr.');
  });
});
