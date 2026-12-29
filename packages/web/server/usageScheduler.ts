import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isRealUtcDay, killProcessTree, latestEligibleUtcDay, ValidationError, type DayUsageFile, type LocalUsageSettings } from '@agentfactory/core';

const require = createRequire(import.meta.url);
const DAY_MS = 86_400_000;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const MAX_LOOKBACK_DAYS = 400;
export const MISSING_INTERVAL_MS = 30 * 60_000;
export const IDLE_INTERVAL_MS = 60 * 60_000;
export const WATCH_INTERVAL_MS = 2_000;
export const MAX_DAY_FAILURES = 3;
export const defaultUsageDir = (root = process.cwd()): string => join(root, '.agentfactory', 'usage');
export interface UsageSchedulerCore { getLocalUsageSettings(): LocalUsageSettings; hasActiveBoardWork(): boolean }
export interface UsageSchedulerOptions {
  dbPath: string; usageDir: string; reviewerLogDirs?: readonly string[]; workerEntry?: string;
  missingIntervalMs?: number; idleIntervalMs?: number; watchIntervalMs?: number;
  console?: Pick<Console, 'warn'>; now?: () => number; env?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn; killTree?: (child: ChildProcess) => void;
}

const shiftDay = (day: string, delta: number) => new Date(Date.parse(`${day}T00:00:00.000Z`) + delta * DAY_MS).toISOString().slice(0, 10);

export function pickMissingDays(usageDir: string, since: string | null, nowMs = Date.now(), skipDays: ReadonlySet<string> = new Set()): string[] {
  const latest = latestEligibleUtcDay(nowMs);
  const floor = shiftDay(latest, -(MAX_LOOKBACK_DAYS - 1));
  let existing = new Set<string>();
  try { existing = new Set(readdirSync(usageDir).filter((f) => f.endsWith('.json') && isRealUtcDay(f.slice(0, -5))).map((f) => f.slice(0, -5))); } catch { /* none */ }
  const earliest = existing.size > 0 ? [...existing].sort()[0]! : null;
  const rawStart = since ?? (earliest && earliest < latest ? earliest : latest);
  const start = rawStart < floor ? floor : rawStart;
  const out: string[] = [];
  for (let d = latest; d >= start; d = shiftDay(d, -1)) if (!existing.has(d) && !skipDays.has(d)) out.push(d);
  return out;
}

export function readMonthUsage(usageDir: string, month: string, nowMs = Date.now()): { month: string; days: DayUsageFile[]; missingDays: string[] } {
  if (!MONTH_RE.test(month)) throw new ValidationError(`month must be YYYY-MM, got '${month}'`);
  const [y, m] = month.split('-').map(Number) as [number, number];
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const days: DayUsageFile[] = [];
  const missingDays: string[] = [];
  for (let i = 1; i <= lastDay; i++) {
    const day = `${month}-${String(i).padStart(2, '0')}`;
    if (day >= today) break;
    try {
      const parsed = JSON.parse(readFileSync(join(usageDir, `${day}.json`), 'utf8')) as DayUsageFile;
      if (parsed?.version === 1 && parsed.day === day && Array.isArray(parsed.rows)) { days.push(parsed); continue; }
    } catch { /* missing */ }
    missingDays.push(day);
  }
  return { month, days, missingDays };
}

export class UsageScheduler {
  private child: ChildProcess | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watch: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private longStops = 0;
  private interrupt: 'work' | 'off' | null = null;
  private readonly failures = new Map<string, number>();
  constructor(private readonly core: UsageSchedulerCore, private readonly opts: UsageSchedulerOptions) {}
  private warn(msg: string): void { (this.opts.console ?? console).warn(msg); }
  private nowMs(): number { return (this.opts.now ?? Date.now)(); }
  private skipSet = () => new Set([...this.failures.entries()].filter(([, n]) => n >= MAX_DAY_FAILURES).map(([d]) => d));
  private stopWatch(): void { if (this.watch) clearInterval(this.watch); this.watch = null; }
  private safeKill(child: ChildProcess): void { try { (this.opts.killTree ?? killProcessTree)(child); } catch { this.warn('[usage] could not stop worker'); } }
  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; this.tick(); }, ms);
    this.timer.unref?.();
  }
  private pick(since: string | null): string[] {
    const all = pickMissingDays(this.opts.usageDir, since, this.nowMs(), this.skipSet());
    if (all.length === 0) return [];
    const latest = latestEligibleUtcDay(this.nowMs());
    if (all[0] === latest) return [latest];
    return this.longStops < MAX_DAY_FAILURES ? all : [];
  }
  tick(): void {
    if (this.stopped || this.child) return;
    const missingMs = this.opts.missingIntervalMs ?? MISSING_INTERVAL_MS;
    const idleMs = this.opts.idleIntervalMs ?? IDLE_INTERVAL_MS;
    try {
      const settings = this.core.getLocalUsageSettings();
      if (!settings.enabled) return this.schedule(idleMs);
      const days = this.pick(settings.since);
      if (days.length === 0) return this.schedule(idleMs);
      if (this.core.hasActiveBoardWork()) return this.schedule(missingMs);
      const entry = this.opts.workerEntry ?? require.resolve('@agentfactory/core/usage-worker');
      const args = [entry, '--db', this.opts.dbPath, '--out', this.opts.usageDir, '--days', days.join(','), ...(this.opts.reviewerLogDirs ?? []).flatMap((d) => ['--reviewer-log', d])];
      const child = (this.opts.spawnFn ?? spawn)(process.execPath, args, { windowsHide: true, stdio: 'ignore', env: this.opts.env ?? process.env });
      this.child = child;
      this.interrupt = null;
      this.watch = setInterval(() => {
        if (this.child !== child) return;
        try {
          if (!this.core.getLocalUsageSettings().enabled) { this.interrupt = 'off'; this.safeKill(child); }
          else if (this.core.hasActiveBoardWork()) { this.interrupt = 'work'; this.safeKill(child); }
        } catch { this.warn('[usage] scheduler watch failed'); }
      }, this.opts.watchIntervalMs ?? WATCH_INTERVAL_MS);
      this.watch.unref?.();
      const done = (ok: boolean) => {
        if (this.child !== child) return;
        this.child = null;
        this.stopWatch();
        const why = this.interrupt;
        this.interrupt = null;
        try {
          if (ok && !why && days.length > 1) this.longStops = 0;
          else if (days.length > 1 && (why === 'work' || (!this.stopped && !why && !ok))) {
            this.longStops++;
            if (why === 'work' && this.longStops === MAX_DAY_FAILURES) this.warn(`[usage] paused past backfill after ${MAX_DAY_FAILURES} interruptions`);
            else if (why !== 'work') this.warn(this.longStops >= MAX_DAY_FAILURES ? `[usage] paused past backfill after ${MAX_DAY_FAILURES} failures` : `[usage] past backfill failed (attempt ${this.longStops}/${MAX_DAY_FAILURES})`);
          } else if (days.length === 1 && !this.stopped && !why && !ok && !existsSync(join(this.opts.usageDir, `${days[0]}.json`))) {
            const n = (this.failures.get(days[0]!) ?? 0) + 1;
            this.failures.set(days[0]!, n);
            this.warn(`[usage] failed to read ${days[0]} (attempt ${n}/${MAX_DAY_FAILURES})`);
          }
          const cur = this.core.getLocalUsageSettings();
          this.schedule(cur.enabled && this.pick(cur.since).length > 0 ? missingMs : idleMs);
        } catch { this.warn('[usage] scheduler check failed'); this.schedule(idleMs); }
      };
      child.once('error', () => done(false));
      child.once('exit', (code) => done(code === 0));
    } catch { this.warn('[usage] scheduler check failed'); this.schedule(idleMs); }
  }
  start(): void { this.stopped = false; this.tick(); }
  nudge(): void {
    if (this.stopped) return;
    try {
      if (!this.core.getLocalUsageSettings().enabled) { if (this.child) { this.interrupt = 'off'; this.safeKill(this.child); } return; }
      this.longStops = 0;
      if (!this.child) this.tick();
    } catch { this.warn('[usage] scheduler check failed'); }
  }
  stop(): void {
    this.stopped = true;
    this.stopWatch();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.child) { const c = this.child; this.child = null; this.safeKill(c); }
  }
}
