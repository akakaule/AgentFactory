import { useSyncExternalStore } from 'react';
import type { DisplayCurrency } from './types.js';

/**
 * Cost display. Every cost the board holds is USD (Claude's `cost_usd`, USD model prices); the
 * board's display currency (Agents › Prices) converts it at one human-set rate, display-only.
 */

export const USD_DISPLAY: DisplayCurrency = { currency: 'USD', usdToDkk: null };

export interface MoneyOptions {
  /** Fixed fraction digits (default 2). */
  decimals?: number;
  /** Round to whole units (big totals, chart legends). */
  whole?: boolean;
  /** Prefix `≈` for a cost estimated from model prices. */
  estimated?: boolean;
}

/** The rate a USD amount is multiplied by, or null when the board shows USD (or DKK lacks a rate). */
function dkkRate(cfg: DisplayCurrency): number | null {
  return cfg.currency === 'DKK' && cfg.usdToDkk !== null && cfg.usdToDkk > 0 ? cfg.usdToDkk : null;
}

/** A USD amount in the display currency's units (charts scale their data with it). */
export function convertCost(usd: number, cfg: DisplayCurrency): number {
  const rate = dkkRate(cfg);
  return rate === null ? usd : usd * rate;
}

const dkkFormats = new Map<number, Intl.NumberFormat>();
function dkkFormat(digits: number): Intl.NumberFormat {
  let f = dkkFormats.get(digits);
  if (!f) {
    f = new Intl.NumberFormat('da-DK', { style: 'currency', currency: 'DKK', minimumFractionDigits: digits, maximumFractionDigits: digits });
    dkkFormats.set(digits, f);
  }
  return f;
}

/** Format an amount ALREADY in display units (a chart that scaled its data with `convertCost`). */
export function formatAmount(amount: number, cfg: DisplayCurrency, opts: MoneyOptions = {}): string {
  const digits = opts.whole ? 0 : (opts.decimals ?? 2);
  const prefix = opts.estimated ? '≈' : '';
  if (dkkRate(cfg) !== null) return prefix + dkkFormat(digits).format(amount);
  const v = opts.whole ? Math.round(amount) : amount;
  return prefix + '$' + v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Format a USD amount in the display currency: `$1,234.56`, or `1.234,56 kr.` for DKK. */
export function formatMoney(usd: number, cfg: DisplayCurrency, opts: MoneyOptions = {}): string {
  return formatAmount(convertCost(usd, cfg), cfg, opts);
}

// ---- the board's current setting: loaded once by App, replaced after a save ----

let current: DisplayCurrency = USD_DISPLAY;
const listeners = new Set<() => void>();

export function setDisplayCurrencyState(next: DisplayCurrency): void {
  current = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The board's display currency; components re-render when it changes. */
export function useDisplayCurrency(): DisplayCurrency {
  return useSyncExternalStore(subscribe, () => current);
}
