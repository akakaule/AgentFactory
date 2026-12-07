/**
 * Board-wide display currency (app_kv, JSON). Every cost is recorded in USD — Claude reports
 * `cost_usd`, and `model_prices` are USD per 1M tokens — so DKK is a display conversion at one
 * fixed, human-set rate: nothing stored is converted, and switching back to USD is lossless.
 *
 * Nothing stored, or corrupt stored state, reads as USD (the same rule `model_prices` uses).
 */
import { z } from 'zod';
import type { DB } from './db.js';
import { getKv, setKv } from './repo/kv.js';
import { parse } from './validate.js';

export const DISPLAY_CURRENCIES = ['USD', 'DKK'] as const;
export type DisplayCurrencyCode = (typeof DISPLAY_CURRENCIES)[number];

/** `usdToDkk`: how many kroner one dollar shows as. Kept while USD is shown, so switching back
 *  to DKK needs no re-entry; required while DKK is shown. */
export interface DisplayCurrency { currency: DisplayCurrencyCode; usdToDkk: number | null }

const KV_KEY = 'display_currency';

const schema = z.object({
  currency: z.enum(DISPLAY_CURRENCIES),
  usdToDkk: z.number().finite().positive().max(100).nullable(),
}).strict().refine((v) => v.currency !== 'DKK' || v.usdToDkk !== null, {
  message: 'showing DKK needs a USD → DKK rate',
  path: ['usdToDkk'],
});

const usd = (): DisplayCurrency => ({ currency: 'USD', usdToDkk: null });

export function getDisplayCurrency(db: DB): DisplayCurrency {
  const raw = getKv(db, KV_KEY);
  if (raw === null) return usd();
  try {
    const r = schema.safeParse(JSON.parse(raw));
    return r.success ? r.data : usd();
  } catch { return usd(); }
}

/** Validate and replace the setting. */
export function setDisplayCurrency(db: DB, input: unknown): DisplayCurrency {
  const value = parse(schema, input) as DisplayCurrency;
  setKv(db, KV_KEY, JSON.stringify(value));
  return value;
}
