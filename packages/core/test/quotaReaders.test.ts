import { afterEach, describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotFoundError } from '../src/errors.js';
import { isPidAlive } from '../src/processStart.js';
import type { AgentEngine } from '../src/engineSettings.js';
import { parseAgyUsage, parseClaudeUsage, parseCodexLimits, QuotaReader, type QuotaReaderDeps } from '../src/quotaReaders.js';

const NOW = Date.UTC(2026, 11, 28, 8);
const claude = (text: string, over: object = {}) => JSON.stringify({ type: 'result', is_error: false, num_turns: 0, result: text, ...over });
const WEEK = 'Current week (all models): 7% used · day 4 of 7 · resets Jan 1, 2027, 9am (Europe/Berlin)';

describe('Claude usage text', () => {
  const read = (text: string, over?: object) => parseClaudeUsage(claude(text, over), NOW);

  it('takes the Current lines and nothing else of the text', () => {
    const r = read(`You are using your subscription\n\n${WEEK}\nCurrent week (Fable): 0% used · resets Jan 1, 2027, 9am (Europe/Berlin)\n\nLast 24h · 9 sessions\n  24%  Trim C:\\work\\secret.md`);
    expect(r).toEqual({ allowed: null, windows: [
      { pool: 'all models', minutes: 10080, usedPercent: 7, resetsAt: '2027-01-01T08:00:00.000Z' },
      { pool: 'Fable', minutes: 10080, usedPercent: 0, resetsAt: '2027-01-01T08:00:00.000Z' },
    ] });
  });

  it.each([
    ['Current session: 12% used · resets 11:30am (Europe/Berlin)', '2026-12-28T10:30:00.000Z'],
    ['Current week (all models): 12% used · resets Jan 1, 9am (Europe/Berlin)', '2027-01-01T08:00:00.000Z'],
    ['Current week (all models): 12% used · resets Dec 30, 12am (America/New_York)', '2026-12-30T05:00:00.000Z'],
  ])('reads the reset of "%s"', (line, resetsAt) => {
    expect(read(line)?.windows[0]!.resetsAt).toBe(resetsAt);
  });

  it('finds the next day for a time that has passed today', () => {
    expect(parseClaudeUsage(claude('Current session: 1% used · resets 1am (UTC)'), Date.UTC(2026, 11, 31, 22))?.windows[0]!.resetsAt).toBe('2027-01-01T01:00:00.000Z');
  });

  it.each([
    ['no figure at all', 'Usage is not available'],
    ['a line of another shape', `${WEEK}\nCurrent month: 5% used`],
    ['the same window twice', `${WEEK}\n${WEEK}`],
    ['more than all', WEEK.replace('7%', '107%')],
    ['a reset that cannot be read', WEEK.replace('9am', 'soon')],
    ['a reset in the past', WEEK.replace('Jan 1, 2027', 'Dec 1, 2026')],
    ['a reset further off than the window is long', WEEK.replace('Jan 1, 2027', 'Jan 20, 2027')],
    ['a time zone that does not exist', WEEK.replace('Europe/Berlin', 'Mars/Base')],
  ])('is unknown for %s', (_name, text) => { expect(read(text)).toBeNull(); });

  const WARNING = 'Warning: this sign-in ends between 2027-02-01 and 2027-02-04. Run claude auth login before then.';
  it('is not disturbed by a warning about the sign-in, before the answer or inside it', () => {
    expect(parseClaudeUsage(`${WARNING}\n${claude(WEEK)}\n`, NOW)?.windows).toHaveLength(1);
    expect(read(`${WARNING}\n\n${WEEK}`)?.windows).toHaveLength(1);
  });

  it('is unknown for an error, a model turn, or text that is not JSON', () => {
    expect(read(WEEK, { is_error: true })).toBeNull();
    expect(read(WEEK, { num_turns: 1 })).toBeNull();
    expect(parseClaudeUsage(WEEK, NOW)).toBeNull();
  });
});

describe('Antigravity usage', () => {
  const agy = (buckets: object[]) => JSON.stringify({ num_turns: 0, command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets }] } } });

  it('turns what remains into what is used, and reads 100 only when nothing remains', () => {
    const r = parseAgyUsage(agy([{ window: 'weekly', remaining_fraction: 0.0004, reset_time: '2026-12-28T09:39:34Z' }, { window: '5h', remaining_fraction: 1 }]));
    expect(r?.windows).toEqual([
      { pool: 'Gemini Models', minutes: 10080, usedPercent: 99.9, resetsAt: '2026-12-28T09:39:34Z' },
      { pool: 'Gemini Models', minutes: 300, usedPercent: 0, resetsAt: null },
    ]);
  });

  it('is unknown for a missing figure or a window it does not know', () => {
    expect(parseAgyUsage(agy([{ window: 'weekly' }]))).toBeNull();
    expect(parseAgyUsage(agy([{ window: 'monthly', remaining_fraction: 1 }]))).toBeNull();
  });
});

describe('Codex limits', () => {
  const primary = { usedPercent: 20, windowDurationMins: 10080, resetsAt: 1799042601 };

  it('reads every limit and whether included use is allowed', () => {
    expect(parseCodexLimits({ ordinaryUsageAllowed: false, rateLimits: { primary }, rateLimitsByLimitId: { codex: { primary, secondary: null } } }))
      .toEqual({ allowed: false, windows: [{ pool: 'codex', minutes: 10080, usedPercent: 20, resetsAt: '2027-01-04T06:03:21.000Z' }] });
  });

  it('is unknown without a window length', () => {
    expect(parseCodexLimits({ rateLimits: { primary: { ...primary, windowDurationMins: null } } })).toBeNull();
  });
});

describe('asking the programs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-quota-test-'));
  const log = join(dir, 'log.txt');
  afterEach(() => { rmSync(log, { force: true }); });
  /** A stand-in program: a Node script that sees its arguments, folder and input. */
  const fake = (source: string): QuotaReaderDeps['resolve'] => {
    const path = join(dir, 'fake.mjs');
    writeFileSync(path, `import { appendFileSync, readdirSync } from 'node:fs';\nconst log = (x) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(x) + '\\n');\n${source}`);
    return () => ({ command: process.execPath, args: [path] });
  };
  const logged = (): unknown[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as unknown) : []);
  const reader = (resolve: QuotaReaderDeps['resolve'], over: Partial<QuotaReaderDeps> = {}) =>
    new QuotaReader({ core: {}, host: 'one', resolve, env: process.env, warn: () => {}, ...over });
  const CODEX = `
    import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', (line) => {
      const m = JSON.parse(line); log(m);
      const say = (o) => console.log(JSON.stringify(o));
      if (m.id === 1) { say({ method: 'configWarning', params: {} }); say({ id: 1, result: {} }); }
      if (m.id === 2) setTimeout(() => say({ id: 2, result: { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 1799042601 } } } }), 200);
    }).on('close', () => process.exit(0)); // like the real one: it ends with its input, answered or not`;

  it('starts Claude without hooks, MCP servers or a stored session, in an empty folder, with its input closed', async () => {
    const resolve = fake(`log(process.argv.slice(2)); log(readdirSync('.'));
      process.stdin.on('end', () => console.error('Warning: this sign-in ends soon') ?? console.log(${JSON.stringify(claude('Current week (all models): 7% used'))})).resume();`);
    expect(await reader(resolve).read('claude')).toMatchObject({ windows: [{ usedPercent: 7 }] });
    expect(logged()).toEqual([['-p', '/usage', '--output-format', 'json', '--safe-mode', '--strict-mcp-config', '--no-session-persistence'], []]);
  });

  it('sends Codex the handshake and the one read, and nothing else', async () => {
    expect(await reader(fake(CODEX)).read('codex')).toMatchObject({ allowed: true, windows: [{ usedPercent: 3 }] });
    expect(logged().map((m) => (m as { method: string }).method)).toEqual(['initialize', 'initialized', 'account/rateLimits/read']);
  });

  it('names a failure by its code only', async () => {
    expect(await reader(() => { throw new Error('no such program'); }).read('claude')).toEqual({ error: 'not_installed' });
    expect(await reader(() => ({ command: join(dir, 'missing.exe'), args: [] })).read('antigravity')).toEqual({ error: 'not_installed' });
    expect(await reader(fake(`console.log('secret'); process.exit(3);`)).read('claude')).toEqual({ error: 'failed' });
    expect(await reader(fake(`console.log('secret');`)).read('antigravity')).toEqual({ error: 'unrecognized' });
    expect(await reader(fake(`console.log('x'.repeat(300000)); setInterval(() => {}, 1000);`)).read('claude')).toEqual({ error: 'too_large' });
    expect(await reader(fake(`console.log(JSON.stringify({ id: 1, error: { message: 'signed out' } })); setInterval(() => {}, 1000);`)).read('codex')).toEqual({ error: 'failed' });
  });

  const HANG = `import { spawn } from 'node:child_process';
    const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); log(kid.pid); setInterval(() => {}, 1000);`;

  it('ends the whole process tree when the time is up', async () => {
    expect(await reader(fake(HANG), { timeoutMs: 3000 }).read('claude')).toEqual({ error: 'timeout' });
    await vi.waitFor(() => expect(isPidAlive(logged()[0] as number)).toBe(false), { timeout: 10_000 });
  }, 30_000);

  it('ends a running read at shutdown and reports nothing', async () => {
    const recordQuotaRead = vi.fn(() => true);
    const r = reader(fake(HANG), { core: { beginQuotaRead: () => ({ engine: 'claude', ticket: 1 }), recordQuotaRead } });
    r.tick();
    await vi.waitFor(() => expect(logged()).toHaveLength(1), { timeout: 10_000 });
    r.stop();
    await vi.waitFor(() => expect(isPidAlive(logged()[0] as number)).toBe(false), { timeout: 10_000 });
    expect(recordQuotaRead).not.toHaveBeenCalled();
  }, 30_000);

  it('reads one engine at a time, reports with its ticket, and starts nothing when no read is due', async () => {
    const tickets: Array<{ engine: AgentEngine; ticket: number } | null> = [{ engine: 'codex', ticket: 4 }, null];
    const beginQuotaRead = vi.fn(() => tickets.shift() ?? null);
    const recordQuotaRead = vi.fn(() => true);
    const resolve = vi.fn(fake(CODEX));
    const r = reader(resolve, { core: { beginQuotaRead, recordQuotaRead } });
    r.tick();
    r.tick(); // still busy
    await vi.waitFor(() => expect(recordQuotaRead).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(recordQuotaRead).toHaveBeenCalledWith(expect.objectContaining({ host: 'one', engine: 'codex', ticket: 4, result: expect.objectContaining({ allowed: true }) }));
    expect(beginQuotaRead).toHaveBeenCalledOnce();
    await vi.waitFor(() => { r.tick(); expect(beginQuotaRead).toHaveBeenCalledTimes(2); });
    expect(resolve).toHaveBeenCalledOnce();
  }, 30_000);

  it('stops asking a board that does not know quota figures, and says so once', async () => {
    const beginQuotaRead = vi.fn(() => { throw new NotFoundError('no route'); });
    const warn = vi.fn();
    const r = reader(fake(''), { core: { beginQuotaRead }, warn });
    r.tick();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    await new Promise((done) => setImmediate(done));
    r.tick();
    expect(beginQuotaRead).toHaveBeenCalledOnce();
  });
});
