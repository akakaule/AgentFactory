// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  monthWindow, periodBuckets, periodValues, priorWindow, qualityStats, rangeWindow, rankTasks, stageStats, windowRows,
} from '../../client/src/analyticsWindow.js';
import type { AnalyticsData, AnalyticsTaskRow } from '../../client/src/metrics.js';

const NOW = Date.parse('2026-06-11T12:00:00.000Z');
const H = 3600000;
const D = 24 * H;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

let seq = 0;
function doneRow(over: Partial<AnalyticsTaskRow> = {}): AnalyticsTaskRow {
  seq += 1;
  return {
    key: `AF-${seq}`, title: `Task ${seq}`, workspace: 'demo', status: 'done', doneAt: ago(H),
    queueMin: 20, workMin: 40, reviewMin: 60, blockedMin: 0, deliveringMin: 0,
    rounds: 0, reopened: false, claimCount: 1, worker: 'worker-1', branch: `feature/AF-${seq}-t`,
    stageTokens: { implementation: 12000 },
    model: 'claude-fable-5', tokensIn: 10000, tokensOut: 2000, costUsd: 0.5,
    aiReviewFindings: null,
    ...over,
  };
}
const data = (tasks: AnalyticsTaskRow[], failures: AnalyticsData['failures'] = []): AnalyticsData => ({ tasks, stranded: [], failures });

describe('windows', () => {
  it('ends every rolling range now and makes the prior period the same length right before it', () => {
    const day = rangeWindow(1, NOW);
    expect(day).toEqual({ start: NOW - D, end: NOW, openEnd: true });
    expect(priorWindow(day)).toEqual({ start: NOW - 2 * D, end: NOW - D, openEnd: false });
    expect(rangeWindow(30, NOW).start).toBe(NOW - 30 * D);
  });

  it('has no start and no prior period for All', () => {
    const all = rangeWindow(null, NOW);
    expect(all.start).toBe(-Infinity);
    expect(priorWindow(all)).toBeNull();
  });

  it('covers one whole UTC calendar month, end exclusive', () => {
    expect(monthWindow('2026-12')).toEqual({ start: Date.parse('2026-12-01T00:00:00.000Z'), end: Date.parse('2027-01-01T00:00:00.000Z'), openEnd: false });
  });

  it('keeps completed rows of the workspace inside the window, including a completion stamped just after now', () => {
    const rows = [
      doneRow({ doneAt: ago(2 * H) }),
      doneRow({ doneAt: ago(-30000) }), // server clock slightly ahead of the browser
      doneRow({ doneAt: ago(2 * D) }),
      doneRow({ doneAt: ago(H), workspace: 'other' }),
      doneRow({ doneAt: null, status: 'queued' }),
    ];
    expect(windowRows(data(rows), 'demo', rangeWindow(1, NOW)).map((t) => t.key)).toEqual([rows[0]!.key, rows[1]!.key]);
    expect(windowRows(data(rows), 'all', rangeWindow(null, NOW))).toHaveLength(4);
    expect(windowRows(data(rows), 'demo', monthWindow('2026-06'))).toHaveLength(3); // all three demo completions are in June
    expect(windowRows(data(rows), 'demo', monthWindow('2026-05'))).toHaveLength(0);
  });
});

describe('periodValues', () => {
  it('averages cost over priced tasks only and reports the counts behind each value', () => {
    const v = periodValues([
      doneRow({ costUsd: 1, rounds: 0, queueMin: 10, workMin: 0, reviewMin: 0 }),
      doneRow({ costUsd: 3, rounds: 2, queueMin: 30, workMin: 0, reviewMin: 0 }),
      doneRow({ costUsd: null, rounds: 0, queueMin: 50, workMin: 0, reviewMin: 0 }),
    ]);
    expect(v).toEqual({ done: 3, cycle: 30, firstPass: 67, firstPassN: 2, cost: 2, priced: 2 });
  });

  it('reads n/a, never zero, when nothing completed or nothing was priced', () => {
    expect(periodValues([])).toEqual({ done: 0, cycle: null, firstPass: null, firstPassN: 0, cost: null, priced: 0 });
    expect(periodValues([doneRow({ costUsd: null })]).cost).toBeNull();
  });
});

describe('periodBuckets', () => {
  it('splits the last 24 hours into six 4-hour buckets that end now and hold exactly the KPI rows', () => {
    const win = rangeWindow(1, NOW);
    const rows = [doneRow({ doneAt: ago(23 * H) }), doneRow({ doneAt: ago(H) }), doneRow({ doneAt: ago(-1000) })];
    const prior = [doneRow({ doneAt: ago(D + H) })];
    const b = periodBuckets(rows, prior, win, 'done');
    expect(b).toHaveLength(6);
    expect(b[0]!.start).toBe(NOW - D);
    expect(b.at(-1)!.end).toBe(NOW);
    expect(b.map((x) => x.end - x.start)).toEqual(Array(6).fill(4 * H));
    expect(b.map((x) => x.current)).toEqual([1, 0, 0, 0, 0, 2]);
    expect(b.reduce((s, x) => s + (x.current ?? 0), 0)).toBe(periodValues(rows).done);
    expect(b.map((x) => x.prior)).toEqual([0, 0, 0, 0, 0, 1]); // the same 4 hours one day earlier
  });

  it('uses seven daily buckets for 7d and six 5-day buckets for 30d', () => {
    expect(periodBuckets([], [], rangeWindow(7, NOW), 'done').map((x) => x.end - x.start)).toEqual(Array(7).fill(D));
    const month = periodBuckets([], [], rangeWindow(30, NOW), 'done');
    expect(month.map((x) => x.end - x.start)).toEqual(Array(6).fill(5 * D));
    expect(month[0]!.start).toBe(NOW - 30 * D);
  });

  it('spans All from the first completion to now, with no prior period', () => {
    const rows = [doneRow({ doneAt: ago(80 * D) }), doneRow({ doneAt: ago(10 * D) }), doneRow({ doneAt: ago(H) })];
    const b = periodBuckets(rows, null, rangeWindow(null, NOW), 'done');
    expect(b[0]!.start).toBe(NOW - 80 * D);
    expect(b.at(-1)!.end).toBe(NOW);
    expect(b.reduce((s, x) => s + (x.current ?? 0), 0)).toBe(3);
    expect(b.every((x) => x.prior === null)).toBe(true);
  });

  it('charts the selected measure per bucket, n/a where a bucket has nothing to measure', () => {
    const rows = [doneRow({ doneAt: ago(H), costUsd: 2 }), doneRow({ doneAt: ago(2 * H), costUsd: null })];
    const b = periodBuckets(rows, [], rangeWindow(1, NOW), 'cost');
    expect(b.at(-1)!.current).toBe(2);
    expect(b[0]!.current).toBeNull();
    expect(b[0]!.prior).toBeNull();
  });
});

describe('stageStats', () => {
  it('gives the median and nearest-rank P90 of every stage, longest median first', () => {
    const rows = Array.from({ length: 10 }, (_, i) => doneRow({ queueMin: i + 1, workMin: 100, reviewMin: 0, blockedMin: 0, deliveringMin: 0 }));
    const s = stageStats(rows);
    expect(s[0]).toMatchObject({ key: 'work', median: 100, p90: 100 });
    expect(s[1]).toMatchObject({ key: 'queue', median: 5.5, p90: 9 });
    expect(s.map((x) => x.key)).toHaveLength(5);
  });

  it('reads n/a with no completed tasks', () => {
    expect(stageStats([]).every((x) => x.median === null && x.p90 === null)).toBe(true);
  });
});

describe('rankTasks', () => {
  const a = doneRow({ key: 'A', doneAt: ago(3 * H), queueMin: 5, reviewMin: 300, rounds: 0, costUsd: null });
  const b = doneRow({ key: 'B', doneAt: ago(H), queueMin: 50, reviewMin: 10, rounds: 2, costUsd: 4 });
  const c = doneRow({ key: 'C', doneAt: ago(2 * H), queueMin: 20, reviewMin: 20, rounds: 1, costUsd: 1 });
  const keys = (rows: AnalyticsTaskRow[]) => rows.map((t) => t.key);

  it('ranks by the time spent in a stage, longest first', () => {
    expect(keys(rankTasks([a, b, c], { by: 'stage', stage: 'queue' }))).toEqual(['B', 'C', 'A']);
    expect(keys(rankTasks([a, b, c], { by: 'stage', stage: 'review' }))).toEqual(['A', 'C', 'B']);
  });

  it('ranks by the selected measure', () => {
    expect(keys(rankTasks([a, b, c], { by: 'measure', measure: 'done' }))).toEqual(['B', 'C', 'A']);
    expect(keys(rankTasks([a, b, c], { by: 'measure', measure: 'cycle' }))).toEqual(['A', 'B', 'C']);
    expect(keys(rankTasks([a, b, c], { by: 'measure', measure: 'firstPass' }))).toEqual(['B', 'C', 'A']);
    expect(keys(rankTasks([a, b, c], { by: 'measure', measure: 'cost' }))).toEqual(['B', 'C', 'A']); // unpriced last
  });
});

describe('qualityStats', () => {
  it('uses completed tasks for first-pass and reopen and AI-reviewed tasks for overrides', () => {
    const q = qualityStats([
      doneRow({ rounds: 0, aiReviewFindings: 0 }),
      doneRow({ rounds: 1, reopened: true, aiReviewFindings: 2 }),
      doneRow({ rounds: 3 }),
    ], []);
    expect(q.firstPass).toEqual({ n: 1, d: 3, rate: 33 });
    expect(q.reopen).toEqual({ n: 1, d: 3, rate: 33 });
    expect(q.override).toEqual({ n: 1, d: 2, rate: 50 });
    expect(q.rounds).toEqual({ first: 1, one: 1, more: 1 });
    expect(q.rework.map((t) => t.rounds)).toEqual([3, 1]);
  });

  it('lists a task approved past AI findings as rework even with no feedback round', () => {
    expect(qualityStats([doneRow({ rounds: 0, aiReviewFindings: 1 })], []).rework).toHaveLength(1);
  });

  it('reads n/a rates with no completions but still counts failures by reason', () => {
    const q = qualityStats([], [
      { reason: 'timeout', workspace: 'demo', at: ago(H) },
      { reason: 'timeout', workspace: 'demo', at: ago(2 * H) },
      { reason: 'weird_new', workspace: 'demo', at: ago(H) },
    ]);
    expect(q.firstPass.rate).toBeNull();
    expect(q.reopen.rate).toBeNull();
    expect(q.override.rate).toBeNull();
    expect(q.failures).toEqual({ total: 3, byReason: [{ reason: 'timeout', label: 'Timed out', count: 2 }, { reason: 'weird_new', label: 'weird_new', count: 1 }] });
  });
});
