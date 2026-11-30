import { describe, it, expect } from 'vitest';
import { openCore, ValidationError } from '../src/index.js';

describe('display currency: storage + validation', () => {
  it('reads USD when nothing is stored', () => {
    const core = openCore(':memory:');
    expect(core.getDisplayCurrency()).toEqual({ currency: 'USD', usdToDkk: null });
  });

  it('round-trips DKK with its rate, and USD with or without one', () => {
    const core = openCore(':memory:');
    expect(core.setDisplayCurrency({ currency: 'DKK', usdToDkk: 6.45 })).toEqual({ currency: 'DKK', usdToDkk: 6.45 });
    expect(core.getDisplayCurrency()).toEqual({ currency: 'DKK', usdToDkk: 6.45 });
    // switching back to USD keeps the last rate, so a later switch to DKK needs no re-entry
    expect(core.setDisplayCurrency({ currency: 'USD', usdToDkk: 6.45 })).toEqual({ currency: 'USD', usdToDkk: 6.45 });
    expect(core.setDisplayCurrency({ currency: 'USD', usdToDkk: null })).toEqual({ currency: 'USD', usdToDkk: null });
  });

  it('refuses DKK without a usable rate, unknown currencies and extra fields', () => {
    const core = openCore(':memory:');
    expect(() => core.setDisplayCurrency({ currency: 'DKK', usdToDkk: null })).toThrow(ValidationError);
    expect(() => core.setDisplayCurrency({ currency: 'DKK' })).toThrow(ValidationError);
    expect(() => core.setDisplayCurrency({ currency: 'DKK', usdToDkk: 0 })).toThrow(ValidationError);
    expect(() => core.setDisplayCurrency({ currency: 'DKK', usdToDkk: -1 })).toThrow(ValidationError);
    expect(() => core.setDisplayCurrency({ currency: 'DKK', usdToDkk: 101 })).toThrow(ValidationError);
    expect(() => core.setDisplayCurrency({ currency: 'DKK', usdToDkk: Number.NaN })).toThrow(ValidationError);
    expect(() => core.setDisplayCurrency({ currency: 'EUR', usdToDkk: 1 })).toThrow(ValidationError);
    expect(() => core.setDisplayCurrency({ currency: 'USD', usdToDkk: null, extra: 1 })).toThrow(ValidationError);
    expect(core.getDisplayCurrency()).toEqual({ currency: 'USD', usdToDkk: null });
  });

  it('reads corrupt stored state as USD', () => {
    const core = openCore(':memory:');
    core.setKv('display_currency', '{not json');
    expect(core.getDisplayCurrency()).toEqual({ currency: 'USD', usdToDkk: null });
    core.setKv('display_currency', JSON.stringify({ currency: 'DKK', usdToDkk: null }));
    expect(core.getDisplayCurrency()).toEqual({ currency: 'USD', usdToDkk: null });
  });
});
