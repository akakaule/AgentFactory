import { afterEach, describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotFoundError, ValidationError } from '../src/errors.js';
import { isPidAlive } from '../src/processStart.js';
import type { AgentEngine } from '../src/engineSettings.js';
import { parseAgyUsage, parseClaudeAuthStatus, parseClaudeUsage, parseCodexLimits, QuotaReader, type QuotaReaderDeps } from '../src/quotaReaders.js';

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
    ['a day that the month does not have', WEEK.replace('Jan 1, 2027', 'Dec 32, 2026')],
    ['a pool it does not know and nothing else', 'Current week (my secret project): 5% used'],
    ['more behind the figure', `${WEEK} and more`],
    ['a time zone that does not exist', WEEK.replace('Europe/Berlin', 'Mars/Base')],
  ])('is unknown for %s', (_name, text) => { expect(read(text)).toBeNull(); });

  it('reads the first block of figures and nothing below it', () => {
    const LIST = 'Last 24h · 9 sessions\nCurrent session (Zephyr): 85% used\nCurrent session: 60% used';
    for (const text of [`${WEEK}\n\n${LIST}`, `${WEEK}\n${LIST}`, `${WEEK}\n\nWhat's contributing to your usage?\nCurrent session: 60% used`]) {
      expect(read(text)?.windows.map((w) => [w.pool, w.usedPercent])).toEqual([['all models', 7]]);
    }
    expect(read(LIST)).toBeNull(); // no figures at all: the list is not taken for them
  });

  it('looks past an empty line for more figures, and ends at the first other line', () => {
    expect(read('Current session: 7% used\n\nCurrent week (all models): 99% used')?.windows.map((w) => w.usedPercent)).toEqual([7, 99]);
    expect(read(`${WEEK}\n\nSomething else\nCurrent session: 60% used`)?.windows.map((w) => w.usedPercent)).toEqual([7]);
  });

  it('takes a limit for one model only, and is unknown as a whole when one line of the block is not understood', () => {
    expect(read(`${WEEK}\nCurrent week (Sonnet only): 99% used`)?.windows.map((w) => [w.pool, w.usedPercent])).toEqual([['all models', 7], ['Sonnet only', 99]]);
    expect(read(`${WEEK}\nCurrent week (Project Zephyr): 85% used`)).toBeNull();
    expect(read(`${WEEK}\nCurrent week (Sonnet only): almost used up`)).toBeNull();
  });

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

describe('Claude auth status', () => {
  it('reads only loginExpiresAt in ISO form and discards every other field', () => {
    const raw = JSON.stringify({
      loggedIn: true, email: 'alex@example.test', orgName: 'Example Org', orgId: 'org-000',
      loginExpiresAt: '2027-01-03T10:00:00+02:00',
    });
    expect(parseClaudeAuthStatus(raw)).toBe('2027-01-03T08:00:00.000Z');
    expect(parseClaudeAuthStatus('Warning: sign-in ends soon\n{"loginExpiresAt":"2027-01-03T08:00:00.000Z"}')).toBe('2027-01-03T08:00:00.000Z');
  });

  it.each([
    ['missing field', '{"loggedIn":true}'],
    ['null field', '{"loginExpiresAt":null}'],
    ['invalid timestamp', '{"loginExpiresAt":"next week"}'],
    ['out-of-range offset', '{"loginExpiresAt":"2027-01-03T08:00:00+24:00"}'],
    ['plain text', 'unknown command: auth'],
  ])('is unknown for %s', (_name, raw) => {
    expect(parseClaudeAuthStatus(raw)).toBeNull();
  });
});

describe('Antigravity usage', () => {
  const agy = (buckets: object[]) => JSON.stringify({ num_turns: 0, command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets }] } } });

  it('turns what remains into what is used, and reads 100 only when nothing remains', () => {
    const r = parseAgyUsage(agy([{ window: 'weekly', remaining_fraction: 0.0004, reset_time: '2026-12-28T09:39:34Z' }, { window: '5h', remaining_fraction: 1 }]));
    expect(r?.windows).toEqual([
      { pool: 'Gemini Models', minutes: 10080, usedPercent: 99.96, resetsAt: '2026-12-28T09:39:34Z' },
      { pool: 'Gemini Models', minutes: 300, usedPercent: 0, resetsAt: null },
    ]);
  });

  it.each([[0.8, 20], [0.9999, 0.01], [0.2, 80], [0.05, 95], [0.2000000001, 79.99999999], [0.0004, 99.96], [0, 100], [1, 0]])('%d remaining is %d used', (remaining_fraction, used) => {
    expect(parseAgyUsage(agy([{ window: 'weekly', remaining_fraction }]))?.windows[0]!.usedPercent).toBe(used);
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

  it('is unknown when the two places that name a limit contradict each other', () => {
    const top = { limitId: 'codex', primary: { ...primary, usedPercent: 98 }, secondary: null };
    expect(parseCodexLimits({ rateLimits: top, rateLimitsByLimitId: { codex: { primary: { ...primary, usedPercent: 0 } } } })).toBeNull();
    expect(parseCodexLimits({ rateLimits: top, rateLimitsByLimitId: { codex: { primary: { ...primary, usedPercent: 98 } } } })?.windows).toHaveLength(1);
    expect(parseCodexLimits({ rateLimits: top, rateLimitsByLimitId: { other: { primary } } })?.windows.map((w) => [w.pool, w.usedPercent])).toEqual([['codex', 98], ['other', 20]]);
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

  it('starts Claude without hooks, MCP servers or a stored session, in an empty folder, with its input closed, then asks auth status', async () => {
    const resolve = fake(`log(process.argv.slice(2)); log(readdirSync('.'));
      process.stdin.on('end', () => {
        if (process.argv[2] === 'auth') console.log(JSON.stringify({ email: 'alex@example.test', orgName: 'Example Org', loginExpiresAt: '2027-01-03T08:00:00.000Z' }));
        else console.error('Warning: this sign-in ends soon') ?? console.log(${JSON.stringify(claude('Current week (all models): 7% used'))});
      }).resume();`);
    const recordQuotaRead = vi.fn(() => true);
    const r = reader(resolve, { core: { beginQuotaRead: () => ({ engine: 'claude', ticket: 1 }), recordQuotaRead } });
    r.tick();
    await vi.waitFor(() => expect(recordQuotaRead).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(logged()).toEqual([
      ['-p', '/usage', '--output-format', 'json', '--safe-mode', '--strict-mcp-config', '--no-session-persistence'], [],
      ['auth', 'status', '--json'], [],
    ]);
    const sent = recordQuotaRead.mock.calls[0]![0];
    expect(sent).toEqual({
      host: 'one', engine: 'claude', ticket: 1,
      result: { allowed: null, windows: [{ pool: 'all models', minutes: 10080, usedPercent: 7, resetsAt: null }] },
      loginExpiresAt: '2027-01-03T08:00:00.000Z',
    });
    expect(JSON.stringify(sent)).not.toContain('alex@example.test');
    expect(JSON.stringify(sent)).not.toContain('Example Org');
  });

  it('keeps the quota figure when claude auth status fails, exits nonzero with a date, throws on spawn, or omits the date', async () => {
    // nonzero exit even with a valid JSON date gives no date, and quota is still sent
    const resolve = fake(`if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loginExpiresAt: '2027-01-03T08:00:00.000Z' })); process.exit(1); }
      console.log(${JSON.stringify(claude('Current week (all models): 9% used'))});`);
    const recordQuotaRead = vi.fn(() => true);
    const r = reader(resolve, { core: { beginQuotaRead: () => ({ engine: 'claude', ticket: 1 }), recordQuotaRead } });
    r.tick();
    await vi.waitFor(() => expect(recordQuotaRead).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(recordQuotaRead).toHaveBeenCalledWith({
      host: 'one', engine: 'claude', ticket: 1,
      result: { allowed: null, windows: [{ pool: 'all models', minutes: 10080, usedPercent: 9, resetsAt: null }] },
    });

    // synchronous throw starting the auth process (e.g. ENOMEM) still sends the already-read quota figure
    let calls = 0;
    const rec2 = vi.fn(() => true);
    const spawnThrowOnAuth = ((...args: Parameters<NonNullable<QuotaReaderDeps['spawn']>>) => {
      if (++calls === 2) throw Object.assign(new Error('spawn ENOMEM'), { code: 'ENOMEM' });
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null, kill: () => true });
      queueMicrotask(() => {
        child.stdout.end(`${claude('Current week (all models): 7% used')}\n`);
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    }) as never;
    const r2 = reader(() => ({ command: 'fake', args: [] }), {
      core: { beginQuotaRead: () => ({ engine: 'claude', ticket: 2 }), recordQuotaRead: rec2 },
      spawn: spawnThrowOnAuth,
    });
    r2.tick();
    await vi.waitFor(() => expect(rec2).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(rec2).toHaveBeenCalledWith({
      host: 'one', engine: 'claude', ticket: 2,
      result: { allowed: null, windows: [{ pool: 'all models', minutes: 10080, usedPercent: 7, resetsAt: null }] },
    });
  });

  it('sends quota even when claude auth status hangs, and sends loginExpiresAt even when /usage fails', async () => {
    const hangAuth = fake(`if (process.argv[2] === 'auth') setInterval(() => {}, 1000);
      else console.log(${JSON.stringify(claude('Current week (all models): 11% used'))});`);
    const rec1 = vi.fn(() => true);
    const r1 = reader(hangAuth, { core: { beginQuotaRead: () => ({ engine: 'claude', ticket: 1 }), recordQuotaRead: rec1 }, timeoutMs: 800 });
    r1.tick();
    await vi.waitFor(() => expect(rec1).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(rec1).toHaveBeenCalledWith(expect.objectContaining({ result: expect.objectContaining({ windows: [expect.objectContaining({ usedPercent: 11 })] }) }));

    const failUsage = fake(`if (process.argv[2] === 'auth') console.log(JSON.stringify({ loginExpiresAt: '2026-12-27T08:00:00.000Z' }));
      else process.exit(1);`);
    const rec2 = vi.fn(() => true);
    const r2 = reader(failUsage, { core: { beginQuotaRead: () => ({ engine: 'claude', ticket: 2 }), recordQuotaRead: rec2 } });
    r2.tick();
    await vi.waitFor(() => expect(rec2).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(rec2).toHaveBeenCalledWith({ host: 'one', engine: 'claude', ticket: 2, result: { error: 'failed' }, loginExpiresAt: '2026-12-27T08:00:00.000Z' });
  }, 30_000);

  it('retries once without loginExpiresAt only when an old board refuses that field, not on other errors', async () => {
    const resolve = fake(`if (process.argv[2] === 'auth') console.log(JSON.stringify({ loginExpiresAt: '2027-01-03T08:00:00.000Z' }));
      else console.log(${JSON.stringify(claude('Current week (all models): 7% used'))});`);
    const oldBoard = vi.fn()
      .mockRejectedValueOnce(new ValidationError("Unrecognized key(s) in object: 'loginExpiresAt'"))
      .mockResolvedValueOnce(true);
    const r1 = reader(resolve, { core: { beginQuotaRead: () => ({ engine: 'claude', ticket: 1 }), recordQuotaRead: oldBoard } });
    r1.tick();
    await vi.waitFor(() => expect(oldBoard).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    expect(oldBoard.mock.calls[0]![0]).toHaveProperty('loginExpiresAt', '2027-01-03T08:00:00.000Z');
    expect(oldBoard.mock.calls[1]![0]).not.toHaveProperty('loginExpiresAt');

    const otherErr = vi.fn().mockRejectedValue(new ValidationError('bad host'));
    const warn = vi.fn();
    const r2 = reader(resolve, { core: { beginQuotaRead: () => ({ engine: 'claude', ticket: 2 }), recordQuotaRead: otherErr }, warn });
    r2.tick();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(otherErr).toHaveBeenCalledOnce();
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

  const kidPid = (): number => { const pid = logged()[0]; expect(pid).toEqual(expect.any(Number)); return pid as number; };

  it.each(['stdin', 'stdout', 'stderr'] as const)('keeps an error of the program\'s %s away from the supervisor', async (name) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null, kill: () => true });
    const result = reader(() => ({ command: 'fake', args: [] }), { spawn: (() => child) as never }).read('codex');
    child[name].emit('error', new Error('EPIPE')); // throws here when nobody listens, and in a supervisor that ends every session
    child.exitCode = 1;
    child.emit('close', 1);
    expect(await result).toEqual({ error: 'failed' });
    child[name].emit('error', new Error('late')); // also after the answer
  });

  it('ends the whole process tree when the time is up', async () => {
    expect(await reader(fake(HANG), { timeoutMs: 3000 }).read('claude')).toEqual({ error: 'timeout' });
    await vi.waitFor(() => expect(isPidAlive(kidPid())).toBe(false), { timeout: 10_000 });
  }, 30_000);

  it('ends a running read at shutdown and reports nothing', async () => {
    const recordQuotaRead = vi.fn(() => true);
    const r = reader(fake(HANG), { core: { beginQuotaRead: () => ({ engine: 'claude', ticket: 1 }), recordQuotaRead } });
    r.tick();
    await vi.waitFor(() => expect(logged()).toHaveLength(1), { timeout: 10_000 });
    r.stop();
    await vi.waitFor(() => expect(isPidAlive(kidPid())).toBe(false), { timeout: 10_000 });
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
