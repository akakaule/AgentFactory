/* Display helpers shared by the Analytics tabs: period names, spans and chart bucket labels. */

import type { ChartBucket, MeasureKey, TimeWindow } from '../../analyticsWindow.js';
import type { StageKey } from '../../metrics.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;

export const PERIODS: Array<{ days: number | null; label: string }> = [
  { days: 1, label: '24h' }, { days: 7, label: '7d' }, { days: 30, label: '30d' }, { days: null, label: 'All' },
];
export const periodLabel = (days: number | null) => PERIODS.find((p) => p.days === days)?.label ?? `${days}d`;

const clock = (ts: number) => new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const date = (ts: number, year = false) =>
  new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}) });
const when = (ts: number) => `${date(ts)} ${clock(ts)}`;

/** The span a window covers, in local time: times for 24h, dates otherwise; All starts at the first completion. */
export function spanText(w: TimeWindow, firstDone: number | null): string {
  if (!Number.isFinite(w.start)) return firstDone === null ? 'All time' : `All time · since ${date(firstDone, true)}`;
  return w.end - w.start <= DAY ? `${when(w.start)} – ${when(w.end)}` : `${date(w.start)} – ${date(w.end)}`;
}

/** Short x-axis label for a bucket: its start time for sub-day buckets, its start date otherwise. */
export function bucketLabel(b: ChartBucket): string {
  const width = b.end - b.start;
  if (width < DAY - 1) return clock(b.start);
  if (width < 2 * DAY) return new Date(b.start + width / 2).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric' });
  return date(b.start);
}

export function bucketRange(b: ChartBucket): string {
  return `${when(b.start)} – ${when(b.end)}`;
}

/** What the buckets are, so a reader knows each bar's exact span. */
export function bucketCaption(buckets: ChartBucket[], all: boolean): string {
  const first = buckets[0];
  if (!first) return '';
  const width = first.end - first.start;
  const size = width < DAY - 1 ? `${Math.round(width / HOUR)}-hour` : width < 2 * DAY ? '24-hour' : `${+(width / DAY).toFixed(1)}-day`;
  return all
    ? `${buckets.length} equal ${size} buckets from the first completion to now, labeled by start.`
    : `${size[0]!.toUpperCase()}${size.slice(1)} buckets ending now${width < DAY - 1 || width >= 2 * DAY ? ', labeled by start' : ''}.`;
}

export const MEASURES: Array<{ key: MeasureKey; label: string; chart: string; ranking: string }> = [
  { key: 'done', label: 'Tasks done', chart: 'Throughput', ranking: 'Recently completed' },
  { key: 'cycle', label: 'Median cycle', chart: 'Median cycle time', ranking: 'Longest cycles' },
  { key: 'firstPass', label: 'First-pass approval', chart: 'First-pass approval', ranking: 'Most feedback rounds' },
  { key: 'cost', label: 'Cost per task', chart: 'Cost per priced task', ranking: 'Highest cost tasks' },
];

export const STAGE_RANKING: Record<StageKey, string> = {
  queue: 'Longest queue waits', work: 'Longest work times', review: 'Longest review waits',
  blocked: 'Most time blocked', delivering: 'Longest delivery waits',
};

export const roundsText = (n: number) => (n === 0 ? 'First pass' : `${n} feedback round${n === 1 ? '' : 's'}`);
export const completedAt = (iso: string) => when(Date.parse(iso));
