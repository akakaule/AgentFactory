/* Monthly spend panel grouping and axis helpers (GET /api/analytics/spend). */

/** GET /api/analytics/spend: one UTC month of reported usage by day x workspace x model. */
export interface SpendRow { date: string; workspace: string; model: string | null; costUsd: number; tokens: number; unpricedTokens: number; }
export interface SpendMonth { month: string; dataUpTo: string | null; rows: SpendRow[]; }

export type Provider = 'Anthropic' | 'OpenAI' | 'Google' | 'Other';
export type SpendSplit = 'provider' | 'workspace';
export type SpendMetric = 'cost' | 'tokens';
const PROVIDERS: Provider[] = ['Anthropic', 'OpenAI', 'Google', 'Other'];

/** Validated (CVD + contrast) against the dark panel surface. Fixed per provider, never by rank. */
export const PROVIDER_COLORS: Record<Provider, string> = { Anthropic: '#9085e9', OpenAI: '#199e70', Google: '#3987e5', Other: '#c98500' };
/** Validated dark categorical order for the workspace split: assigned in order, never cycled. */
export const SERIES_COLORS = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#008300', '#9085e9', '#e66767'];
const FOLDED = 'Other';
const FOLDED_COLOR = 'var(--ink-3)';
const MAX_NAMED = 7; // the 8th slot and beyond fold into Other

export function providerOf(model: string | null): Provider {
  if (!model) return 'Other';
  if (/claude|anthropic/i.test(model)) return 'Anthropic';
  if (/gpt|codex|openai/i.test(model)) return 'OpenAI';
  if (/gemini|google/i.test(model)) return 'Google';
  return 'Other';
}

/** The current UTC month first, then the `n - 1` before it, as YYYY-MM. */
export function recentMonths(now: number, n: number): string[] {
  const d = new Date(now);
  return Array.from({ length: n }, (_, i) =>
    new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
}

export function monthLabel(month: string): string {
  return new Date(`${month}-01T00:00:00.000Z`).toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** 0..max in 4-5 round steps (1, 1.5, 2, 2.5, 5 x 10^k); [0] when there is nothing to scale. */
export function niceTicks(max: number): number[] {
  if (max <= 0) return [0];
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 1.5, 2, 2.5, 5, 10].find((f) => raw / pow <= f) ?? 10) * pow;
  const count = Math.ceil(max / step - 1e-9);
  return Array.from({ length: count + 1 }, (_, i) => Number((i * step).toFixed(10)));
}

export interface SpendSeries { key: string; color: string; value: number; }
export interface SpendDay { date: string; values: Record<string, number>; total: number; }
export interface SpendView {
  total: number; series: SpendSeries[]; days: SpendDay[];
  ticks: number[]; max: number; unpricedTokens: number;
}

/**
 * Group one month of spend rows into the stacked series the panel draws. Provider series keep a
 * fixed order and color; workspace series follow the board's workspace order (unknown names after,
 * alphabetically), the first seven named and the rest folded into Other. Series with nothing in the
 * chosen metric are dropped. Unpriced tokens never count as $0: they ride along as their own total.
 */
export function computeSpend(month: SpendMonth, split: SpendSplit, metric: SpendMetric, workspaceOrder: string[]): SpendView {
  const valueOf = (r: SpendRow) => (metric === 'cost' ? r.costUsd : r.tokens);
  const rawKey = (r: SpendRow) => (split === 'provider' ? providerOf(r.model) : r.workspace);

  const totals = new Map<string, number>();
  for (const r of month.rows) totals.set(rawKey(r), (totals.get(rawKey(r)) ?? 0) + valueOf(r));
  const present = [...totals].filter(([, v]) => v > 0).map(([k]) => k);

  let ordered: string[];
  const colorOf = new Map<string, string>();
  const keyOf = new Map<string, string>(); // raw key -> drawn series key (folding)
  if (split === 'provider') {
    ordered = PROVIDERS.filter((p) => present.includes(p));
    for (const p of ordered) { colorOf.set(p, PROVIDER_COLORS[p as Provider]); keyOf.set(p, p); }
  } else {
    const rank = (w: string) => { const i = workspaceOrder.indexOf(w); return i === -1 ? Infinity : i; };
    const byBoard = present.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const named = byBoard.length > MAX_NAMED + 1 ? byBoard.slice(0, MAX_NAMED) : byBoard;
    named.forEach((w, i) => { colorOf.set(w, SERIES_COLORS[i]!); keyOf.set(w, w); });
    ordered = [...named];
    if (named.length < byBoard.length) {
      for (const w of byBoard.slice(named.length)) keyOf.set(w, FOLDED);
      colorOf.set(FOLDED, FOLDED_COLOR);
      ordered.push(FOLDED);
    }
  }

  const [y, m] = month.month.split('-').map(Number) as [number, number];
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const days: SpendDay[] = Array.from({ length: daysInMonth }, (_, i) => ({
    date: `${month.month}-${String(i + 1).padStart(2, '0')}`, values: {}, total: 0,
  }));
  const series = new Map<string, number>();
  let unpricedTokens = 0;
  for (const r of month.rows) {
    unpricedTokens += r.unpricedTokens;
    const key = keyOf.get(rawKey(r));
    const v = valueOf(r);
    if (key === undefined || v <= 0) continue;
    const day = days[Number(r.date.slice(8, 10)) - 1];
    if (!day) continue;
    day.values[key] = (day.values[key] ?? 0) + v;
    day.total += v;
    series.set(key, (series.get(key) ?? 0) + v);
  }
  const ticks = niceTicks(Math.max(0, ...days.map((d) => d.total)));
  return {
    total: [...series.values()].reduce((a, b) => a + b, 0),
    series: ordered.map((key) => ({ key, color: colorOf.get(key)!, value: series.get(key) ?? 0 })),
    days, ticks, max: ticks.at(-1) || 1, unpricedTokens,
  };
}
