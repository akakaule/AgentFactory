import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isRealUtcDay, killProcessTree, latestEligibleUtcDay, ValidationError, type DayUsageFile, type LocalUsageSettings } from '@agentfactory/core';

const require = createRequire(import.meta.url), DAY_MS = 86_400_000, MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const MISSING_INTERVAL_MS = 30 * 60_000, IDLE_INTERVAL_MS = 60 * 60_000, WATCH_INTERVAL_MS = 2_000, MAX_DAY_FAILURES = 3;
export interface MonthUsageResponse { month: string; days: DayUsageFile[]; missingDays: string[] }
export interface UsageSchedulerCore { getLocalUsageSettings(): LocalUsageSettings; hasActiveBoardWork(): boolean }
export interface UsageSchedulerOptions {
  dbPath: string; usageDir: string; reviewerLogDirs?: readonly string[]; workerEntry?: string;
  missingIntervalMs?: number; idleIntervalMs?: number; watchIntervalMs?: number; console?: Pick<Console, 'warn'>; now?: () => number; env?: NodeJS.ProcessEnv;
}

const shiftDay = (day: string, delta: number) => new Date(Date.parse(`${day}T00:00:00.000Z`) + delta * DAY_MS).toISOString().slice(0, 10);
const listDayFiles = (dir: string): Set<string> => { try { return new Set(readdirSync(dir).filter((f) => f.endsWith('.json') && isRealUtcDay(f.slice(0, -5))).map((f) => f.slice(0, -5))); } catch { return new Set(); } };

export function pickMissingDays(usageDir: string, since: string | null, nowMs = Date.now(), skipDays: ReadonlySet<string> = new Set()): string[] {
  const latest = latestEligibleUtcDay(nowMs), existing = listDayFiles(usageDir), earliest = existing.size > 0 ? [...existing].sort()[0]! : null;
  const start = since ?? (earliest && earliest < latest ? earliest : latest), out: string[] = [];
  for (let d = latest; d >= start; d = shiftDay(d, -1)) if (!existing.has(d) && !skipDays.has(d)) out.push(d);
  return out;
}

export function readMonthUsage(usageDir: string, month: string, nowMs = Date.now()): MonthUsageResponse {
  if (!MONTH_RE.test(month)) throw new ValidationError(`month must be YYYY-MM, got '${month}'`);
  const [y, m] = month.split('-').map(Number) as [number, number], today = new Date(nowMs).toISOString().slice(0, 10), lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const days: DayUsageFile[] = [], missingDays: string[] = [];
  for (let i = 1; i <= lastDay; i++) {
    const day = `${month}-${String(i).padStart(2, '0')}`;
    if (day >= today) break;
    try { const parsed = JSON.parse(readFileSync(join(usageDir, `${day}.json`), 'utf8')) as DayUsageFile; if (parsed?.version === 1 && parsed.day === day && Array.isArray(parsed.rows)) { days.push(parsed); continue; } } catch { /* missing */ }
    missingDays.push(day);
  }
  return { month, days, missingDays };
}

export class UsageScheduler {
  private child: ChildProcess | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watch: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private longInterrupts = 0;
  private interrupt: 'work' | 'off' | null = null;
  private readonly failures = new Map<string, number>();
  private readonly out: Pick<Console, 'warn'>;
  private readonly now: () => number;
  constructor(private readonly core: UsageSchedulerCore, private readonly opts: UsageSchedulerOptions) { this.out = opts.console ?? console; this.now = opts.now ?? Date.now; }
  private skipSet = () => new Set([...this.failures.entries()].filter(([, n]) => n >= MAX_DAY_FAILURES).map(([d]) => d));
  private schedule(ms: number): void { if (this.stopped) return; if (this.timer) clearTimeout(this.timer); this.timer = setTimeout(() => { this.timer = null; this.tick(); }, ms); this.timer.unref?.(); }
  private pick(since: string | null): string[] {
    const all = pickMissingDays(this.opts.usageDir, since, this.now(), this.skipSet()), latest = latestEligibleUtcDay(this.now());
    return this.longInterrupts < MAX_DAY_FAILURES || all.length <= 1 ? all : all[0] === latest ? [latest] : [];
  }
  tick(): void {
    if (this.stopped || this.child) return;
    const missingMs = this.opts.missingIntervalMs ?? MISSING_INTERVAL_MS, idleMs = this.opts.idleIntervalMs ?? IDLE_INTERVAL_MS, settings = this.core.getLocalUsageSettings();
    if (!settings.enabled) return this.schedule(idleMs);
    const days = this.pick(settings.since);
    if (days.length === 0) return this.schedule(idleMs);
    if (this.core.hasActiveBoardWork()) return this.schedule(missingMs);
    const args = [this.opts.workerEntry ?? require.resolve('@agentfactory/core/usage-worker'), '--db', this.opts.dbPath, '--out', this.opts.usageDir, '--days', days.join(','), ...(this.opts.reviewerLogDirs ?? []).flatMap((d) => ['--reviewer-log', d])];
    const child = spawn(process.execPath, args, { windowsHide: true, stdio: 'ignore', env: this.opts.env ?? process.env });
    this.child = child; this.interrupt = null;
    this.watch = setInterval(() => {
      if (this.child !== child) return;
      if (!this.core.getLocalUsageSettings().enabled) { this.interrupt = 'off'; killProcessTree(child); }
      else if (this.core.hasActiveBoardWork()) { this.interrupt = 'work'; killProcessTree(child); }
    }, this.opts.watchIntervalMs ?? WATCH_INTERVAL_MS);
    this.watch.unref?.();
    const done = (ok: boolean) => {
      if (this.child !== child) return;
      this.child = null; if (this.watch) { clearInterval(this.watch); this.watch = null; }
      const why = this.interrupt; this.interrupt = null;
      if (ok && !why) this.longInterrupts = 0;
      else if (why === 'work' && days.length > 1 && ++this.longInterrupts === MAX_DAY_FAILURES) this.out.warn(`[usage] paused past backfill after ${MAX_DAY_FAILURES} interruptions`);
      else if (!this.stopped && !why && !ok) {
        const failed = days.find((d) => !existsSync(join(this.opts.usageDir, `${d}.json`)));
        if (failed) { const n = (this.failures.get(failed) ?? 0) + 1; this.failures.set(failed, n); this.out.warn(`[usage] failed to read ${failed} (attempt ${n}/${MAX_DAY_FAILURES})`); }
      }
      const cur = this.core.getLocalUsageSettings();
      this.schedule(cur.enabled && this.pick(cur.since).length > 0 && this.longInterrupts < MAX_DAY_FAILURES ? missingMs : idleMs);
    };
    child.once('error', () => done(false)); child.once('exit', (code) => done(code === 0));
  }
  start(): void { this.stopped = false; this.tick(); }
  nudge(): void { if (this.stopped) return; if (!this.core.getLocalUsageSettings().enabled) { if (this.child) { this.interrupt = 'off'; killProcessTree(this.child); } return; } this.longInterrupts = 0; if (!this.child) this.tick(); }
  stop(): void { this.stopped = true; if (this.watch) { clearInterval(this.watch); this.watch = null; } if (this.timer) { clearTimeout(this.timer); this.timer = null; } if (this.child) { killProcessTree(this.child); this.child = null; } }
}
