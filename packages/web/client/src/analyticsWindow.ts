/* Time windows and the derived figures the Analytics tabs show. Pure: every function takes `now`
   or a window, so the KPIs, the chart buckets and the ranked tasks always read the same span. */

import {
  FAILURE_LABELS, STAGES, median,
  type AnalyticsData, type AnalyticsTaskRow, type FailureEvent, type StageKey,
} from './metricsAnalytics.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;

/**
 * A span of completion times. `start` is inclusive and may be -Infinity (All). With `openEnd` the
 * window keeps everything from `start` on, so a completion the server stamped a moment after the
 * browser's now still counts; otherwise `end` is exclusive.
 */
export interface TimeWindow { start: number; end: number; openEnd: boolean; }

/** A rolling range ending now (24h is rangeDays 1); null is All. */
export function rangeWindow(rangeDays: number | null, now: number): TimeWindow {
  return { start: rangeDays ? now - rangeDays * DAY : -Infinity, end: now, openEnd: true };
}

/** The equal-length period right before a rolling range; All has none. */
export function priorWindow(w: TimeWindow): TimeWindow | null {
  if (!Number.isFinite(w.start)) return null;
  const len = w.end - w.start;
  return { start: w.start - len, end: w.start, openEnd: false };
}

/** One UTC calendar month (YYYY-MM), end exclusive. */
export function monthWindow(month: string): TimeWindow {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return { start: Date.UTC(y, m - 1, 1), end: Date.UTC(y, m, 1), openEnd: false };
}

export function inWindow(w: TimeWindow, ts: number): boolean {
  return ts >= w.start && (w.openEnd || ts < w.end);
}

const doneTs = (t: AnalyticsTaskRow) => Date.parse(t.doneAt!);
export const cycleOf = (t: AnalyticsTaskRow) => t.queueMin + t.workMin + t.reviewMin + t.blockedMin + (t.deliveringMin ?? 0);
const matches = (ws: string) => (w: string) => ws === 'all' || w === ws;

/** Completed tasks of the workspace ('all' = every workspace) whose completion falls in the window. */
export function windowRows(data: AnalyticsData, ws: string, w: TimeWindow): AnalyticsTaskRow[] {
  const inWs = matches(ws);
  return data.tasks.filter((t) => t.status === 'done' && t.doneAt && inWs(t.workspace) && inWindow(w, doneTs(t)));
}

/** Supervisor failure occurrences of the workspace inside the window (absent on a stale server). */
export function windowFailures(data: AnalyticsData, ws: string, w: TimeWindow): FailureEvent[] {
  const inWs = matches(ws);
  return (data.failures ?? []).filter((f) => inWs(f.workspace) && inWindow(w, Date.parse(f.at)));
}

export type MeasureKey = 'done' | 'cycle' | 'firstPass' | 'cost';

/** The four Overview measures. A value is null (n/a) when there is nothing to measure, never 0. */
export interface PeriodValues {
  done: number;
  cycle: number | null;        // median minutes, queued → done
  firstPass: number | null;    // % of completed tasks approved with no feedback round
  firstPassN: number;
  cost: number | null;         // USD averaged over the priced completed tasks
  priced: number;
}

const rate = (n: number, d: number): number | null => (d ? Math.round((n / d) * 100) : null);

export function periodValues(rows: AnalyticsTaskRow[]): PeriodValues {
  const firstPassN = rows.filter((t) => t.rounds === 0).length;
  const priced = rows.filter((t) => t.costUsd != null);
  return {
    done: rows.length,
    cycle: median(rows.map(cycleOf)),
    firstPass: rate(firstPassN, rows.length),
    firstPassN,
    cost: priced.length ? priced.reduce((s, t) => s + (t.costUsd ?? 0), 0) / priced.length : null,
    priced: priced.length,
  };
}

export interface ChartBucket { start: number; end: number; current: number | null; prior: number | null; }

/** How the chart cuts each range: bucket count and width. All is cut into equal parts. */
function bucketPlan(w: TimeWindow, firstDone: number): { start: number; count: number } {
  const len = w.end - w.start;
  if (Number.isFinite(w.start)) {
    if (len <= DAY) return { start: w.start, count: 6 };
    if (len <= 7 * DAY) return { start: w.start, count: Math.round(len / DAY) };
    return { start: w.start, count: 6 };
  }
  return { start: Math.min(firstDone, w.end - HOUR), count: 8 };
}

/**
 * Chart buckets that partition exactly the window the KPIs read: [start, now] for a rolling range,
 * [first completion, now] for All. Each bucket holds the measure over its completions and, when a
 * prior period exists, over the same slice of it.
 */
export function periodBuckets(rows: AnalyticsTaskRow[], priorRows: AnalyticsTaskRow[] | null, w: TimeWindow, measure: MeasureKey): ChartBucket[] {
  const end = w.end;
  const firstDone = rows.length ? Math.min(...rows.map(doneTs)) : end - HOUR;
  const { start, count } = bucketPlan(w, firstDone);
  const width = (end - start) / count;
  const shift = end - start;
  const slot = (ts: number, origin: number) => Math.min(count - 1, Math.max(0, Math.floor((ts - origin) / width)));
  const current: AnalyticsTaskRow[][] = Array.from({ length: count }, () => []);
  for (const t of rows) current[slot(doneTs(t), start)]!.push(t);
  const prior: AnalyticsTaskRow[][] | null = priorRows ? Array.from({ length: count }, () => []) : null;
  if (prior && priorRows) for (const t of priorRows) prior[slot(doneTs(t), start - shift)]!.push(t);
  const value = (bucket: AnalyticsTaskRow[]) => {
    const v = periodValues(bucket);
    return measure === 'done' ? v.done : v[measure];
  };
  return current.map((bucket, i) => ({
    start: start + i * width,
    end: i === count - 1 ? end : start + (i + 1) * width,
    current: value(bucket),
    prior: prior ? value(prior[i]!) : null,
  }));
}

export interface StageStat { key: StageKey; label: string; hue: string; median: number | null; p90: number | null; }

/** Nearest-rank percentile (the value p of the tasks took this long or less). */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]!;
}

export const stageMinutes = (t: AnalyticsTaskRow, key: StageKey): number => {
  const field = STAGES.find((s) => s.key === key)!.field;
  return (t[field] as number | undefined) ?? 0;
};

/** Median and P90 of every stage over the completed tasks, longest median first. */
export function stageStats(rows: AnalyticsTaskRow[]): StageStat[] {
  return STAGES.map((s) => {
    const values = rows.map((t) => stageMinutes(t, s.key));
    return { key: s.key, label: s.label, hue: s.hue, median: median(values), p90: percentile(values, 0.9) };
  }).sort((a, b) => (b.median ?? -1) - (a.median ?? -1));
}

export type Ranking = { by: 'stage'; stage: StageKey } | { by: 'measure'; measure: MeasureKey } | { by: 'rework' };

/** Tasks ordered for the ranked list; ties fall back to the longer cycle. */
export function rankTasks(rows: AnalyticsTaskRow[], ranking: Ranking): AnalyticsTaskRow[] {
  const score = (t: AnalyticsTaskRow): number => {
    if (ranking.by === 'stage') return stageMinutes(t, ranking.stage);
    if (ranking.by === 'rework') return t.rounds;
    switch (ranking.measure) {
      case 'done': return doneTs(t);
      case 'cycle': return cycleOf(t);
      case 'firstPass': return t.rounds;
      case 'cost': return t.costUsd ?? -1;
    }
  };
  return [...rows].sort((a, b) => score(b) - score(a) || cycleOf(b) - cycleOf(a));
}

export interface Ratio { n: number; d: number; rate: number | null; }
export interface QualityStats {
  firstPass: Ratio; reopen: Ratio; override: Ratio;
  rounds: { first: number; one: number; more: number };
  failures: { total: number; byReason: Array<{ reason: string; label: string; count: number }> };
  rework: AnalyticsTaskRow[];
}

/**
 * First-pass and reopen rates over completed tasks; the AI override rate over the completed tasks
 * that had an AI review (approved past open findings). With no denominator a rate is null (n/a).
 */
export function qualityStats(rows: AnalyticsTaskRow[], failures: FailureEvent[]): QualityStats {
  const ratio = (n: number, d: number): Ratio => ({ n, d, rate: rate(n, d) });
  const reviewed = rows.filter((t) => t.aiReviewFindings != null);
  const overridden = (t: AnalyticsTaskRow) => (t.aiReviewFindings ?? 0) > 0;
  const counts = new Map<string, number>();
  for (const f of failures) counts.set(f.reason, (counts.get(f.reason) ?? 0) + 1);
  const byReason = [...counts].map(([reason, count]) => ({ reason, label: FAILURE_LABELS[reason] ?? reason, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  return {
    firstPass: ratio(rows.filter((t) => t.rounds === 0).length, rows.length),
    reopen: ratio(rows.filter((t) => t.reopened).length, rows.length),
    override: ratio(reviewed.filter(overridden).length, reviewed.length),
    rounds: {
      first: rows.filter((t) => t.rounds === 0).length,
      one: rows.filter((t) => t.rounds === 1).length,
      more: rows.filter((t) => t.rounds > 1).length,
    },
    failures: { total: failures.length, byReason },
    rework: rankTasks(rows.filter((t) => t.rounds > 0 || t.reopened || overridden(t)), { by: 'rework' }),
  };
}
