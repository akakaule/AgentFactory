// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { convertCost, formatAmount, formatMoney } from '../../client/src/currency.js';

const USD = { currency: 'USD', usdToDkk: null } as const;
const DKK = { currency: 'DKK', usdToDkk: 6.5 } as const;
// Intl puts a no-break space before "kr."; compare with plain spaces
const plain = (s: string) => s.replace(/ /g, ' ');

describe('formatMoney', () => {
  it('keeps the existing USD look', () => {
    expect(formatMoney(9314.04, USD)).toBe('$9,314.04');
    expect(formatMoney(0, USD)).toBe('$0.00');
    expect(formatMoney(0.01234, USD, { decimals: 4 })).toBe('$0.0123');
    expect(formatMoney(1234.4, USD, { whole: true })).toBe('$1,234');
  });

  it('converts to DKK at the configured rate, in Danish number format', () => {
    expect(plain(formatMoney(10, DKK))).toBe('65,00 kr.');
    expect(plain(formatMoney(1000, DKK))).toBe('6.500,00 kr.');
    expect(plain(formatMoney(1000, DKK, { whole: true }))).toBe('6.500 kr.');
    expect(plain(formatMoney(0.001, DKK, { decimals: 4 }))).toBe('0,0065 kr.');
  });

  it('marks an estimate', () => {
    expect(formatMoney(2, USD, { estimated: true })).toBe('≈$2.00');
    expect(plain(formatMoney(2, DKK, { estimated: true }))).toBe('≈13,00 kr.');
  });

  it('falls back to USD when DKK has no usable rate', () => {
    expect(formatMoney(5, { currency: 'DKK', usdToDkk: null })).toBe('$5.00');
  });
});

describe('formatAmount', () => {
  it('formats an already-converted amount without converting it again', () => {
    expect(formatAmount(65, USD)).toBe('$65.00');
    expect(plain(formatAmount(65, DKK))).toBe('65,00 kr.');
    expect(plain(formatAmount(6500, DKK, { whole: true }))).toBe('6.500 kr.');
  });
});

describe('convertCost', () => {
  it('scales USD amounts into the display currency', () => {
    expect(convertCost(10, USD)).toBe(10);
    expect(convertCost(10, DKK)).toBe(65);
    expect(convertCost(10, { currency: 'DKK', usdToDkk: null })).toBe(10);
  });
});
