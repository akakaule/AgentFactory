/**
 * Asks each provider's own program how much quota is used, without a model turn. The program uses its
 * own sign-in; nothing here opens a sign-in file or a session file. Each parser takes the whole answer or
 * nothing: an unknown, doubled or malformed line makes the reading `unrecognized` rather than a guess.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { AgentEngine } from './engineSettings.js';
import { NotFoundError, ValidationError } from './errors.js';
import { quotaReadingSchema, type QuotaReading, type QuotaResult, type QuotaTicket, type QuotaWindow } from './quota.js';
import { killProcessTree } from './supervisorRuntime.js';
import { buildCmdExeArgs, resolveNpmCmdShim, type ResolvedCommand } from './winSpawn.js';

const DAY = 24 * 60;
const TIMEOUT_MS = 30_000;
const AUTH_TIMEOUT_MS = 15_000;
const MAX_OUTPUT = 256 * 1024;

const checked = (windows: QuotaWindow[], allowed: boolean | null = null): QuotaReading | null => {
  const r = quotaReadingSchema.safeParse({ windows, allowed });
  return r.success ? r.data : null;
};
const json = (raw: string): unknown => { try { return JSON.parse(raw); } catch { return null; } };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The wall clock of `zone` at `ms`, written as if it were UTC. */
function wallClock(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(ms);
  const n = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'));
}

/** `Jan 1, 2027, 9am (Europe/Berlin)`, also without the year or the date: then the next such moment. */
function claudeReset(text: string, now: number): string | null {
  const m = /^(?:([A-Z][a-z]{2}) (\d{1,2}), (?:(\d{4}), )?)?(\d{1,2})(?::(\d{2}))?(am|pm) \(([A-Za-z0-9_+/-]+)\)$/.exec(text);
  if (!m) return null;
  const [, monthName, day, year, hour12, minute, half, zone] = m;
  const month = monthName ? MONTHS.indexOf(monthName) : null;
  if (month === -1 || Number(hour12) < 1 || Number(hour12) > 12 || Number(minute ?? 0) > 59) return null;
  try {
    const today = new Date(wallClock(now, zone!));
    const instant = (shift: number): number => {
      const wall = Date.UTC(year ? Number(year) : today.getUTCFullYear() + (month === null ? 0 : shift), month ?? today.getUTCMonth(),
        day ? Number(day) : today.getUTCDate() + shift, (Number(hour12) % 12) + (half === 'pm' ? 12 : 0), Number(minute ?? 0));
      if (day && new Date(wall).getUTCDate() !== Number(day)) throw new RangeError('no such day');
      const guess = wall - (wallClock(wall, zone!) - wall);
      return guess - (wallClock(guess, zone!) - wall);
    };
    const at = instant(0);
    return new Date(at > now || year ? at : instant(1)).toISOString();
  } catch { return null; } // no such day or time zone
}

const claudeSchema = z.object({ type: z.literal('result'), is_error: z.literal(false), num_turns: z.literal(0), result: z.string() });
const claudeAuthSchema = z.object({ loginExpiresAt: z.string().datetime({ offset: true }) });

/** Reads only `loginExpiresAt` from `claude auth status --json`; every other field (e-mail, org) is discarded. */
export function parseClaudeAuthStatus(raw: string): string | null {
  try {
    const r = claudeAuthSchema.safeParse(json(raw.slice(Math.max(0, raw.search(/^\{/m)))));
    if (!r.success) return null;
    const ms = Date.parse(r.data.loginExpiresAt);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  } catch { return null; }
}

export function parseClaudeUsage(raw: string, now: number = Date.now()): QuotaReading | null {
  const r = claudeSchema.safeParse(json(raw.slice(Math.max(0, raw.search(/^\{/m))))); // a warning may come first
  if (!r.success) return null;
  const windows: QuotaWindow[] = [];
  // The figures are the first `Current` lines, up to the first other line that is not empty. Further down come the names of sessions, projects and plugins.
  const lines = r.data.result.split(/^(?:What.s contributing|Last \d)/m)[0]!.split(/\r?\n/);
  const isFigure = (l: string): boolean => l.startsWith('Current ');
  for (const line of lines.slice(lines.findIndex(isFigure))) {
    if (line.trim() === '') continue;
    if (!isFigure(line)) break;
    // a line that is not understood spoils the reading: leaving it out could hide the fullest limit
    const m = /^Current (session|week)(?: \((all models|[A-Z][a-z]{1,19}(?: only)?)\))?: (\d{1,3})% used(?: · day \d of 7)?(?: · resets (.+))?$/.exec(line);
    if (!m) return null;
    const minutes = m[1] === 'week' ? 7 * DAY : 5 * 60;
    const resetsAt = m[4] ? claudeReset(m[4], now) : null;
    // a reset that was named but cannot be right (unreadable, past, or further off than the window is long)
    if (m[4] && (resetsAt === null || Date.parse(resetsAt) <= now || Date.parse(resetsAt) > now + (minutes + 60) * 60_000)) return null;
    windows.push({ pool: m[2] ?? 'all models', minutes, usedPercent: Number(m[3]), resetsAt });
  }
  return checked(windows);
}

const agySchema = z.object({
  num_turns: z.literal(0),
  command: z.object({ name: z.literal('usage'), data: z.object({ groups: z.array(z.object({
    name: z.string(),
    buckets: z.array(z.object({ window: z.enum(['weekly', '5h']), remaining_fraction: z.number().min(0).max(1), reset_time: z.string().optional() })),
  })) }) }),
});

/** toFixed only takes out the noise of binary fractions: 1 - 0.8 is a little less than 0.2. */
const usedOf = (remaining: number): number => Number(((1 - remaining) * 100).toFixed(12));

export function parseAgyUsage(raw: string): QuotaReading | null {
  const r = agySchema.safeParse(json(raw));
  if (!r.success) return null;
  return checked(r.data.command.data.groups.flatMap((g) => g.buckets.map((b) => ({
    pool: g.name, minutes: b.window === 'weekly' ? 7 * DAY : 5 * 60, usedPercent: usedOf(b.remaining_fraction), resetsAt: b.reset_time ?? null,
  }))));
}

const codexWindow = z.object({ usedPercent: z.number(), windowDurationMins: z.number(), resetsAt: z.number().positive().max(1e11).nullable() }).nullish().transform((w) => w ?? null);
const codexLimit = z.object({ primary: codexWindow, secondary: codexWindow });
const codexSchema = z.object({
  ordinaryUsageAllowed: z.boolean().nullish(), rateLimits: codexLimit.extend({ limitId: z.string().nullish() }), rateLimitsByLimitId: z.record(codexLimit).nullish(),
});

export function parseCodexLimits(result: unknown): QuotaReading | null {
  const r = codexSchema.safeParse(result);
  if (!r.success) return null;
  const { limitId, ...top } = r.data.rateLimits;
  const byId = r.data.rateLimitsByLimitId ?? {};
  const same = byId[limitId ?? 'codex'];
  if (same && JSON.stringify(same) !== JSON.stringify(top)) return null; // one limit, two figures
  return checked(Object.entries({ [limitId ?? 'codex']: top, ...byId }).flatMap(([pool, l]) => [l.primary, l.secondary].flatMap((w) => (w ? [{
    pool, minutes: w.windowDurationMins, usedPercent: w.usedPercent, resetsAt: w.resetsAt === null ? null : new Date(w.resetsAt * 1000).toISOString(),
  }] : []))), r.data.ordinaryUsageAllowed ?? null);
}

/** Codex answers over its app server: a handshake, then the one read. Nothing else is ever sent. */
const CODEX_HELLO = { id: 1, method: 'initialize', params: { clientInfo: { name: 'agentfactory', title: null, version: '1' } } };
const CODEX_READ = [{ method: 'initialized' }, { id: 2, method: 'account/rateLimits/read' }];

const ARGS: Record<AgentEngine, string[]> = {
  // safe mode: none of the user's hooks, plugins or MCP servers; the sign-in still works
  claude: ['-p', '/usage', '--output-format', 'json', '--safe-mode', '--strict-mcp-config', '--no-session-persistence'],
  codex: ['app-server'],
  antigravity: ['--no-server', 'usage', '--json'], // without --no-server a shared server stays behind
};

export interface QuotaReaderDeps {
  core: { beginQuotaRead?(host: string | null): Promise<QuotaTicket | null> | QuotaTicket | null; recordQuotaRead?(input: unknown): Promise<boolean> | boolean };
  host: string | null;
  /** The program a supervisor runs its workers with; throws when it is not installed. */
  resolve(engine: AgentEngine): ResolvedCommand;
  /** The workers' environment, so the figure is for the account they use. */
  env: NodeJS.ProcessEnv;
  warn(message: string): void;
  timeoutMs?: number;
  spawn?: typeof spawn;
}

/** Reads one engine at a time in the background; `tick` never waits and never throws. */
export class QuotaReader {
  private child: ChildProcess | null = null;
  private busy = false;
  private off = false;
  constructor(private readonly deps: QuotaReaderDeps) {}

  tick(): void {
    if (this.busy || this.off) return;
    this.busy = true;
    void this.next().catch((err: unknown) => {
      if (err instanceof NotFoundError) this.off = true; // a board from before quota figures
      this.deps.warn(`could not report quota: ${(err as Error).message}`);
    }).finally(() => { this.busy = false; });
  }

  stop(): void {
    this.off = true;
    if (this.child) killProcessTree(this.child, 'SIGKILL');
  }

  private async next(): Promise<void> {
    const { core, host } = this.deps;
    const ticket = await core.beginQuotaRead?.(host);
    if (!ticket || this.off) return;
    const { result, loginExpiresAt } = await this.readAll(ticket.engine);
    if (this.off) return;
    const base = { host: host ?? '', ...ticket, result };
    try {
      await core.recordQuotaRead?.(loginExpiresAt ? { ...base, loginExpiresAt } : base);
    } catch (err) {
      if (!loginExpiresAt || !(err instanceof ValidationError) || !/unrecognized.*loginExpiresAt/i.test(err.message)) throw err;
      await core.recordQuotaRead?.(base);
    }
  }

  async read(engine: AgentEngine): Promise<QuotaResult> {
    return (await this.readAll(engine, false)).result;
  }

  private async readAll(engine: AgentEngine, withLogin = true): Promise<{ result: QuotaResult; loginExpiresAt?: string }> {
    let cmd: ResolvedCommand;
    try { cmd = this.deps.resolve(engine); } catch { return { result: { error: 'not_installed' } }; }
    const dir = mkdtempSync(join(tmpdir(), 'agentfactory-quota-')); // no project files, no project settings
    try {
      const result = await this.ask(engine, cmd, dir);
      const loginExpiresAt = withLogin && engine === 'claude' && !this.off && !('error' in result && result.error === 'not_installed')
        ? await this.askClaudeAuth(cmd, dir).catch(() => null) : null;
      return loginExpiresAt ? { result, loginExpiresAt } : { result };
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* an empty folder in temp */ } }
  }

  private spawnProgram(cmd: ResolvedCommand, extra: string[], cwd: string): ChildProcess {
    const shim = /\.(cmd|bat)$/i.test(cmd.command) && process.platform === 'win32';
    const direct = shim ? resolveNpmCmdShim(cmd.command) : cmd;
    const args = [...(direct?.args ?? cmd.args), ...extra];
    return (this.deps.spawn ?? spawn)(direct?.command ?? process.env['ComSpec'] ?? 'cmd.exe', direct ? args : buildCmdExeArgs(cmd.command, args), {
      cwd, env: this.deps.env, windowsHide: true, detached: process.platform !== 'win32', windowsVerbatimArguments: !direct, stdio: ['pipe', 'pipe', 'ignore'],
    });
  }

  private askClaudeAuth(cmd: ResolvedCommand, cwd: string): Promise<string | null> {
    let child: ChildProcess;
    try { child = this.spawnProgram(cmd, ['auth', 'status', '--json'], cwd); } catch { return Promise.resolve(null); }
    this.child = child;
    return new Promise<string | null>((resolve) => {
      let out = '', done = false;
      const finish = (v: string | null): void => {
        if (done) return;
        done = true; clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) killProcessTree(child, 'SIGKILL');
        this.child = null; resolve(v);
      };
      const timer = setTimeout(() => finish(null), Math.min(this.deps.timeoutMs ?? TIMEOUT_MS, AUTH_TIMEOUT_MS));
      child.on('error', () => finish(null));
      child.stdin?.on('error', () => {}); child.stderr?.on('error', () => {});
      child.stdout?.on('error', () => finish(null));
      child.stdout?.setEncoding('utf8').on('data', (c: string) => { out += c; if (out.length > MAX_OUTPUT) finish(null); });
      child.on('close', (code, signal) => finish(code === 0 && !signal ? parseClaudeAuthStatus(out) : null));
      try { child.stdin?.end(); } catch { /* ignore */ }
    });
  }

  /** Nothing in here may throw into the event loop: a supervisor ends every session on an uncaught error. */
  private ask(engine: AgentEngine, cmd: ResolvedCommand, cwd: string): Promise<QuotaResult> {
    const child = this.spawnProgram(cmd, ARGS[engine], cwd);
    this.child = child;
    return new Promise<QuotaResult>((resolve) => {
      let out = '';
      let done = false;
      const finish = (result: QuotaResult): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdin?.end();
        if (child.exitCode === null && child.signalCode === null) killProcessTree(child, 'SIGKILL');
        this.child = null;
        resolve(result);
      };
      const timer = setTimeout(() => finish({ error: 'timeout' }), this.deps.timeoutMs ?? TIMEOUT_MS);
      const send = (msg: object): void => { child.stdin?.write(`${JSON.stringify(msg)}\n`); };
      const onLine = (line: string): void => {
        const msg = json(line) as { id?: unknown; method?: unknown; result?: unknown } | null;
        if (typeof msg !== 'object' || msg === null || msg.method !== undefined) return; // notifications
        if (msg.id === 1 && msg.result) CODEX_READ.forEach(send); // its input stays open: closed, it would end before it answers
        else if (msg.id === 1 || msg.id === 2) finish(msg.result ? parseCodexLimits(msg.result) ?? { error: 'unrecognized' } : { error: 'failed' });
      };
      child.on('error', (err: NodeJS.ErrnoException) => finish({ error: err.code === 'ENOENT' ? 'not_installed' : 'failed' }));
      child.stdin?.on('error', () => { /* the exit says it */ });
      child.stderr?.on('error', () => { /* not read */ });
      child.stdout?.on('error', () => finish({ error: 'failed' }));
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        out += chunk;
        if (out.length > MAX_OUTPUT) { finish({ error: 'too_large' }); return; }
        if (engine !== 'codex') return;
        for (let nl = out.indexOf('\n'); nl >= 0 && !done; nl = out.indexOf('\n')) {
          const line = out.slice(0, nl);
          out = out.slice(nl + 1);
          onLine(line);
        }
      });
      child.on('close', (code) => finish(code !== 0 || engine === 'codex' ? { error: 'failed' }
        : (engine === 'claude' ? parseClaudeUsage(out) : parseAgyUsage(out)) ?? { error: 'unrecognized' }));
      if (engine === 'codex') send(CODEX_HELLO); else child.stdin?.end();
    });
  }
}
