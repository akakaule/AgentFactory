import type { Pools } from './readers.js';
import type { ActiveDayRow, ActiveKind, ActiveSessionRow, CompactRecord, Engine, SessionKind } from './types.js';

export const ACTIVE_WINDOW_MS = 10 * 60 * 1000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
type Bucket<M> = M & { sessions: Set<number>; events: [number, number][] };

function peakConcurrency(events: [number, number][]): number {
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = 0, peak = 0;
  for (const [, delta] of events) if ((cur += delta) > peak) peak = cur;
  return peak;
}

function getOrCreate<T>(map: Map<string, T>, key: string, make: () => T): T {
  let v = map.get(key);
  if (!v) { v = make(); map.set(key, v); }
  return v;
}

const activeKinds = (kind: SessionKind): ActiveKind[] => (kind === 'subagent' ? [kind] : [kind, 'all']);

function aggregateBySlot<S extends { kind: SessionKind; times: number[] }, M>(
  sessions: Iterable<S>, spanMs: number, sinceMs: number | undefined, untilEndMs: number | undefined,
  bucketFor: (s: S, slotMs: number, kind: ActiveKind) => Bucket<M>,
): void {
  for (const s of sessions) {
    s.times.sort((a, b) => a - b);
    const merged: [number, number][] = [];
    for (const t of s.times) {
      const last = merged[merged.length - 1];
      if (last && t <= last[1]) last[1] = Math.max(last[1], t + ACTIVE_WINDOW_MS);
      else merged.push([t, t + ACTIVE_WINDOW_MS]);
    }
    const kinds = activeKinds(s.kind);
    for (const [ra, rb] of merged) {
      const a = sinceMs !== undefined ? Math.max(ra, sinceMs) : ra;
      const b = untilEndMs !== undefined ? Math.min(rb, untilEndMs) : rb;
      if (a >= b) continue;
      for (let slot = Math.floor(a / spanMs) * spanMs; slot < b; slot += spanMs) {
        const start = Math.max(a, slot);
        const end = Math.min(b, slot + spanMs);
        for (const k of kinds) bucketFor(s, slot, k).events.push([start, 1], [end, -1]);
      }
    }
  }
}

export function computeActiveSessions(
  records: CompactRecord[], pools: Pools, sinceMs?: number, untilEndMs?: number,
): { hourly: ActiveSessionRow[]; daily: ActiveDayRow[] } {
  const hourlySessions = new Map<string, { repo: string; engine: Engine; kind: SessionKind; times: number[] }>();
  const dailySessions = new Map<string, { kind: SessionKind; times: number[] }>();
  const hourlyMap = new Map<string, Bucket<{ utcHour: string; repo: string; engine: Engine; kind: ActiveKind }>>();
  const dailyMap = new Map<string, Bucket<{ utcDay: string; kind: ActiveKind }>>();

  const hourB = (s: { repo: string; engine: Engine }, h: number, kind: ActiveKind) => {
    const utcHour = new Date(h).toISOString().slice(0, 13) + ':00Z';
    return getOrCreate(hourlyMap, `${utcHour}\0${s.repo}\0${s.engine}\0${kind}`, () => ({ utcHour, repo: s.repo, engine: s.engine, kind, sessions: new Set<number>(), events: [] }));
  };
  const dayB = (_s: unknown, d: number, kind: ActiveKind) => {
    const utcDay = new Date(d).toISOString().slice(0, 10);
    return getOrCreate(dailyMap, `${utcDay}\0${kind}`, () => ({ utcDay, kind, sessions: new Set<number>(), events: [] }));
  };

  for (const r of records) {
    if ((sinceMs !== undefined && r.tsMs < sinceMs - ACTIVE_WINDOW_MS) || (untilEndMs !== undefined && r.tsMs >= untilEndMs)) continue;
    const repo = pools.repos[r.repoIdx]?.repo ?? '';
    getOrCreate(hourlySessions, `${repo}\0${r.engine}\0${r.kind}\0${r.sessionIdx}`, () => ({ repo, engine: r.engine, kind: r.kind, times: [] })).times.push(r.tsMs);
    getOrCreate(dailySessions, `${r.kind}\0${r.sessionIdx}`, () => ({ kind: r.kind, times: [] })).times.push(r.tsMs);
    if (sinceMs === undefined || r.tsMs >= sinceMs) {
      const h = Math.floor(r.tsMs / HOUR_MS) * HOUR_MS;
      const d = Math.floor(r.tsMs / DAY_MS) * DAY_MS;
      for (const k of activeKinds(r.kind)) {
        hourB({ repo, engine: r.engine }, h, k).sessions.add(r.sessionIdx);
        dayB(null, d, k).sessions.add(r.sessionIdx);
      }
    }
  }

  aggregateBySlot(hourlySessions.values(), HOUR_MS, sinceMs, untilEndMs, hourB);
  aggregateBySlot(dailySessions.values(), DAY_MS, sinceMs, untilEndMs, dayB);

  return {
    hourly: [...hourlyMap.values()]
      .map((b) => ({ utcHour: b.utcHour, repo: b.repo, engine: b.engine, kind: b.kind, sessionsWithResponse: b.sessions.size, peakConcurrent: peakConcurrency(b.events) }))
      .sort((a, b) => a.utcHour.localeCompare(b.utcHour) || a.repo.localeCompare(b.repo) || a.engine.localeCompare(b.engine) || a.kind.localeCompare(b.kind)),
    daily: [...dailyMap.values()]
      .map((b) => ({ utcDay: b.utcDay, kind: b.kind, sessionsWithResponse: b.sessions.size, peakConcurrent: peakConcurrency(b.events) }))
      .sort((a, b) => a.utcDay.localeCompare(b.utcDay) || a.kind.localeCompare(b.kind)),
  };
}
