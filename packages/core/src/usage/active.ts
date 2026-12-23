import { repoNameOf, type Pools } from './readers.js';
import type { ActiveDayRow, ActiveKind, ActiveSessionRow, CompactRecord, Engine, SessionKind } from './types.js';

export const ACTIVE_WINDOW_MS = 10 * 60 * 1000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
type Bucket = { sessions: Set<number>; events: [number, number][] };

function peakConcurrency(events: [number, number][]): number {
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = 0;
  let peak = 0;
  for (const [, delta] of events) {
    cur += delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

function getOrCreate<T>(map: Map<string, T>, key: string, make: () => T): T {
  let v = map.get(key);
  if (!v) {
    v = make();
    map.set(key, v);
  }
  return v;
}

function pushClippedSegments(
  times: number[],
  spanMs: number,
  sinceMs: number | undefined,
  untilEndMs: number | undefined,
  emit: (slotMs: number, start: number, end: number) => void,
): void {
  times.sort((a, b) => a - b);
  const merged: [number, number][] = [];
  for (const t of times) {
    const last = merged[merged.length - 1];
    if (last && t <= last[1]) last[1] = Math.max(last[1], t + ACTIVE_WINDOW_MS);
    else merged.push([t, t + ACTIVE_WINDOW_MS]);
  }
  for (const [ra, rb] of merged) {
    const a = sinceMs !== undefined ? Math.max(ra, sinceMs) : ra;
    const b = untilEndMs !== undefined ? Math.min(rb, untilEndMs) : rb;
    if (a >= b) continue;
    for (let slot = Math.floor(a / spanMs) * spanMs; slot < b; slot += spanMs) {
      emit(slot, Math.max(a, slot), Math.min(b, slot + spanMs));
    }
  }
}

export function computeActiveSessions(
  records: CompactRecord[],
  pools: Pools,
  sinceMs?: number,
  untilEndMs?: number,
): { hourly: ActiveSessionRow[]; daily: ActiveDayRow[] } {
  const hourlySessions = new Map<string, { repo: string; engine: Engine; kind: SessionKind; times: number[] }>();
  const dailySessions = new Map<string, { kind: SessionKind; times: number[] }>();
  const hourlyMap = new Map<string, Bucket & { utcHour: string; repo: string; engine: Engine; kind: ActiveKind }>();
  const dailyMap = new Map<string, Bucket & { utcDay: string; kind: ActiveKind }>();

  const hourB = (h: number, repo: string, engine: Engine, kind: ActiveKind) => {
    const utcHour = new Date(h).toISOString().slice(0, 13) + ':00Z';
    return getOrCreate(hourlyMap, `${utcHour}\0${repo}\0${engine}\0${kind}`, () => ({ utcHour, repo, engine, kind, sessions: new Set<number>(), events: [] }));
  };
  const dayB = (d: number, kind: ActiveKind) => {
    const utcDay = new Date(d).toISOString().slice(0, 10);
    return getOrCreate(dailyMap, `${utcDay}\0${kind}`, () => ({ utcDay, kind, sessions: new Set<number>(), events: [] }));
  };

  for (const r of records) {
    if ((sinceMs !== undefined && r.tsMs < sinceMs - ACTIVE_WINDOW_MS) || (untilEndMs !== undefined && r.tsMs >= untilEndMs)) continue;
    const repo = repoNameOf(pools, r.repoIdx);
    getOrCreate(hourlySessions, `${repo}\0${r.engine}\0${r.kind}\0${r.sessionIdx}`, () => ({ repo, engine: r.engine, kind: r.kind, times: [] })).times.push(r.tsMs);
    getOrCreate(dailySessions, `${r.engine}\0${r.kind}\0${r.sessionIdx}`, () => ({ kind: r.kind, times: [] })).times.push(r.tsMs);
    if (sinceMs === undefined || r.tsMs >= sinceMs) {
      const h = Math.floor(r.tsMs / HOUR_MS) * HOUR_MS;
      const d = Math.floor(r.tsMs / DAY_MS) * DAY_MS;
      for (const k of r.kind === 'subagent' ? [r.kind] : [r.kind, 'all' as const]) {
        hourB(h, repo, r.engine, k).sessions.add(r.sessionIdx);
        dayB(d, k).sessions.add(r.sessionIdx);
      }
    }
  }

  for (const s of hourlySessions.values()) {
    pushClippedSegments(s.times, HOUR_MS, sinceMs, untilEndMs, (h, start, end) => {
      for (const k of s.kind === 'subagent' ? [s.kind] : [s.kind, 'all' as const]) {
        hourB(h, s.repo, s.engine, k).events.push([start, 1], [end, -1]);
      }
    });
  }
  for (const s of dailySessions.values()) {
    pushClippedSegments(s.times, DAY_MS, sinceMs, untilEndMs, (d, start, end) => {
      for (const k of s.kind === 'subagent' ? [s.kind] : [s.kind, 'all' as const]) {
        dayB(d, k).events.push([start, 1], [end, -1]);
      }
    });
  }

  return {
    hourly: [...hourlyMap.values()]
      .map((b) => ({ utcHour: b.utcHour, repo: b.repo, engine: b.engine, kind: b.kind, sessionsWithResponse: b.sessions.size, peakConcurrent: peakConcurrency(b.events) }))
      .sort((a, b) => a.utcHour.localeCompare(b.utcHour) || a.repo.localeCompare(b.repo) || a.engine.localeCompare(b.engine) || a.kind.localeCompare(b.kind)),
    daily: [...dailyMap.values()]
      .map((b) => ({ utcDay: b.utcDay, kind: b.kind, sessionsWithResponse: b.sessions.size, peakConcurrent: peakConcurrency(b.events) }))
      .sort((a, b) => a.utcDay.localeCompare(b.utcDay) || a.kind.localeCompare(b.kind)),
  };
}
