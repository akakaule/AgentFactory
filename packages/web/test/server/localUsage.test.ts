import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { latestEligibleUtcDay, openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import {
  defaultUsageDir,
  MAX_LOOKBACK_DAYS,
  pickMissingDays,
  readDayFile,
  readMonthUsage,
  UsageScheduler,
} from '../../server/usageScheduler.js';

const tempDirs: string[] = [];
const cores: Array<ReturnType<typeof openCore>> = [];
const schedulers: UsageScheduler[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCore(dbPath = ':memory:'): ReturnType<typeof openCore> {
  const c = openCore(dbPath);
  cores.push(c);
  return c;
}

afterEach(() => {
  while (schedulers.length > 0) schedulers.pop()!.stop();
  while (cores.length > 0) cores.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('local usage routes (people only)', () => {
  it('enforces signed-in person only (401 unauth; 403 service, supervisor, delegate) on settings and month API', async () => {
    const usageDir = makeTempDir('af-web-usage-auth-');
    const core = makeCore();
    const nudged = vi.fn();
    const nowMs = Date.parse('2026-12-15T10:00:00.000Z');
    const app = buildApp(core, { auth: { mode: 'token' }, usageDir, onLocalUsageChange: nudged, usageNow: () => nowMs });

    const user = core.createUser({ email: 'person@example.com', displayName: 'Person' });
    const person = core.createApiToken({ label: 'browser', userId: user.id }).token;
    const delegate = core.createApiToken({ label: 'agent-for-person', userId: user.id, delegate: true }).token;
    const service = core.createApiToken({ label: 'worker', isService: true }).token;
    const supervisor = core.createApiToken({ label: 'dispatcher', isService: true, isSupervisor: true }).token;

    const req = (path: string, tok?: string, method = 'GET', body?: unknown) => app.request(path, {
      method,
      headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    // Unauthenticated -> 401
    expect((await req('/api/local-usage/settings')).status).toBe(401);
    expect((await req('/api/local-usage/settings', undefined, 'PUT', { enabled: true, since: null, nameRules: [], boardFolders: [] })).status).toBe(401);
    expect((await req('/api/local-usage?month=2026-12')).status).toBe(401);

    // Service, supervisor, and delegate tokens -> 403 on GET settings, PUT settings, and GET month
    for (const tok of [service, supervisor, delegate]) {
      expect((await req('/api/local-usage/settings', tok)).status).toBe(403);
      expect((await req('/api/local-usage/settings', tok, 'PUT', { enabled: true, since: null, nameRules: [], boardFolders: [] })).status).toBe(403);
      expect((await req('/api/local-usage?month=2026-12', tok)).status).toBe(403);
    }

    // Signed-in person -> 200, off by default, can update settings including boardFolders
    expect(await (await req('/api/local-usage/settings', person)).json()).toEqual({ enabled: false, since: null, nameRules: [], boardFolders: [] });
    const oldFolder = resolve(tmpdir(), 'demo-old-rev');
    const put = await req('/api/local-usage/settings', person, 'PUT', {
      enabled: true, since: '2026-12-10', nameRules: [{ pattern: '*demo*', project: 'acme-demo' }], boardFolders: [oldFolder],
    });
    expect(put.status).toBe(200);
    expect(nudged).toHaveBeenCalledTimes(1);
    expect((await req('/api/local-usage/settings', person, 'PUT', { enabled: true, since: null, nameRules: [], boardFolders: ['rel/path'] })).status).toBe(400);

    // Write one valid day file (no prices on disk), damaged day files (rows:[null], truncated JSON), and a .tmp file -> only valid day is returned with server-computed summary; damaged + .tmp are missing
    const dayDoc = {
      version: 1, day: '2026-12-12', readAt: '2026-12-13T02:00:00.000Z',
      rows: [
        { project: 'Harbour', program: 'claude', model: 'claude-sonnet-5-6', onBoard: true, input: 1_000_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, output: 100_000, responses: 1 },
        { project: 'Quarry', program: 'codex', model: 'mystery-model-1', onBoard: false, input: 500_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, output: 0, responses: 1 },
      ],
      incompleteSources: 1, unknownProjectResponses: 0, boardRunsUncertain: 2,
    };
    writeFileSync(join(usageDir, '2026-12-12.json'), JSON.stringify(dayDoc));
    writeFileSync(join(usageDir, '2026-12-11.json'), JSON.stringify({ ...dayDoc, day: '2026-12-11', rows: [null] }));
    writeFileSync(join(usageDir, '2026-12-10.json'), '{"version":1,"day":"2026-12-10","rows":[');
    writeFileSync(join(usageDir, '2026-12-09.json.1234.tmp'), JSON.stringify({ ...dayDoc, day: '2026-12-09' }));
    const monthRes = await req('/api/local-usage?month=2026-12', person);
    expect(monthRes.status).toBe(200);
    const body = await monthRes.json() as {
      month: string; days: unknown[]; missingDays: string[]; hasAnyFiles: boolean; exactSplitFrom: string | null;
      summary: { priceAsOf: string; readUpTo: string | null; onBoard: { usd: number | null; tokens: number }; outside: { usd: number | null; tokens: number }; unpricedModels: string[]; boardRunsUncertain: number; incompleteSources: number; projects: Array<{ project: string; totalUsd: number | null; costShare: number | null }> };
    };
    expect(body.month).toBe('2026-12');
    expect(body.days).toEqual([dayDoc]);
    expect(body.hasAnyFiles).toBe(true);
    expect(body.exactSplitFrom).toBeNull();
    // Once a run's session id is recorded, exactSplitFrom becomes the next full UTC day after that run
    const tRun = core.createTask({ title: 'Demo run', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(tRun.key, 'queued', 'human');
    const cl = core.claimNextTask({ taskKey: tRun.key, claimedBy: 'w1' })!;
    core.appendTranscript(tRun.key, { attempt: 1, sessionId: 'demo-sid-1', engine: 'claude', chunk: '{"a":1}\n', executionId: cl.executionId });
    const expectedExact = new Date(Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
    const afterRun = await (await req('/api/local-usage?month=2026-12', person)).json() as { exactSplitFrom: string | null };
    expect(afterRun.exactSplitFrom).toBe(expectedExact);
    expect(body.summary.priceAsOf).toBe('2026-12-29');
    expect(body.summary.readUpTo).toBe('2026-12-12');
    expect(body.summary.onBoard.usd).toBeCloseTo(3.0, 6);
    expect(body.summary.outside.usd).toBeNull();
    expect(body.summary.outside.tokens).toBe(500_000);
    expect(body.summary.unpricedModels).toEqual(['mystery-model-1']);
    expect(body.summary.boardRunsUncertain).toBe(2);
    expect(body.summary.incompleteSources).toBe(1);
    expect(body.summary.projects.map((p) => p.project)).toEqual(['Harbour', 'Quarry']);
    // Day file on disk still carries no price fields
    expect(readFileSync(join(usageDir, '2026-12-12.json'), 'utf8')).not.toContain('price');
    expect(body.missingDays).not.toContain('2026-12-12');
    expect(body.missingDays).toContain('2026-12-11');
    expect(body.missingDays).toContain('2026-12-10');
    expect(body.missingDays).toContain('2026-12-09');
    expect(body.missingDays).not.toContain('2026-12-15');
    expect(body.missingDays).toContain('2026-12-14');
    expect(body.missingDays).toHaveLength(13);

    // Bad month -> 400
    expect((await req('/api/local-usage?month=2026-13', person)).status).toBe(400);
  });
});

describe('day eligibility, single-pass ordering, and UsageScheduler', () => {
  it('waits 1 hour after UTC day end, caps lookback at 400 days (e.g. 1970-01-01), returns missing days newest-first, and handles since=null gaps', () => {
    const usageDir = makeTempDir('af-web-usage-pick-');
    expect(latestEligibleUtcDay(Date.parse('2026-12-20T00:59:59.000Z'))).toBe('2026-12-18');
    expect(latestEligibleUtcDay(Date.parse('2026-12-20T01:00:00.000Z'))).toBe('2026-12-19');

    const nowMs = Date.parse('2026-12-20T02:00:00.000Z');
    // Default since=null with no existing files -> only yesterday (latest eligible day)
    expect(pickMissingDays(usageDir, null, nowMs)).toEqual(['2026-12-19']);
    // Ancient since (1970-01-01) is capped at MAX_LOOKBACK_DAYS (400) so argv never overflows on Windows
    const capped = pickMissingDays(usageDir, '1970-01-01', nowMs);
    expect(capped).toHaveLength(MAX_LOOKBACK_DAYS);
    expect(capped[0]).toBe('2026-12-19');
    // With since set -> all missing past days newest first
    expect(pickMissingDays(usageDir, '2026-12-16', nowMs)).toEqual(['2026-12-19', '2026-12-18', '2026-12-17', '2026-12-16']);
    // Existing valid Dec 16 + damaged Dec 17 (rows:[null]) + truncated Dec 18 + .tmp file -> all damaged/missing are picked to be re-read
    const valid16 = { version: 1, day: '2026-12-16', readAt: '2026-12-17T02:00:00.000Z', rows: [{ project: 'acme', program: 'claude', model: 'demo-m', onBoard: true, input: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, output: 1, responses: 1 }], incompleteSources: 0, unknownProjectResponses: 0, boardRunsUncertain: 0 };
    writeFileSync(join(usageDir, '2026-12-16.json'), JSON.stringify(valid16));
    writeFileSync(join(usageDir, '2026-12-17.json'), JSON.stringify({ ...valid16, day: '2026-12-17', rows: [null] }));
    writeFileSync(join(usageDir, '2026-12-18.json'), '{"version":1');
    writeFileSync(join(usageDir, '2026-12-19.json.999.tmp'), JSON.stringify({ ...valid16, day: '2026-12-19' }));
    writeFileSync(join(usageDir, '2026-12-15.json'), JSON.stringify({ ...valid16, day: '2026-12-15', rows: [{ ...valid16.rows[0], program: ['codex'] }] }));
    writeFileSync(join(usageDir, '2026-12-14.json'), JSON.stringify({ ...valid16, day: '2026-12-14', readAt: '2026-02-30T00:00:00.000Z' }));
    expect(readDayFile(usageDir, '2026-12-16')).toEqual(valid16);
    expect(readDayFile(usageDir, '2026-12-17')).toBeNull();
    expect(readDayFile(usageDir, '2026-12-18')).toBeNull();
    expect(readDayFile(usageDir, '2026-12-15')).toBeNull();
    expect(readDayFile(usageDir, '2026-12-14')).toBeNull();
    expect(pickMissingDays(usageDir, '2026-12-14', nowMs)).toEqual(['2026-12-19', '2026-12-18', '2026-12-17', '2026-12-15', '2026-12-14']);
    expect(readMonthUsage(usageDir, '2027-01', nowMs)).toEqual({ month: '2027-01', days: [], missingDays: [] });
  });

  it('reads newest finished day alone first, then the past in one pass, with DB in a separate folder from state/logs; skips when busy; caps single-day and long-pass failures at 3', async () => {
    const base = makeTempDir('af-web-usage-sched-');
    const dbDir = join(base, 'db-elsewhere');
    const svcRoot = join(base, 'service-root');
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(join(svcRoot, 'logs'), { recursive: true });
    const dbPath = join(dbDir, 'board.db'), usageDir = defaultUsageDir(svcRoot), claudeDir = join(base, 'claude');
    mkdirSync(claudeDir, { recursive: true });
    const core = makeCore(dbPath);
    const nowMs = Date.parse('2026-12-20T02:00:00.000Z');
    const env = {
      ...process.env, AF_USAGE_CLAUDE_DIR: claudeDir, AF_USAGE_CODEX_DIR: join(base, 'no-cs'),
      AF_USAGE_CODEX_ARCHIVED_DIR: join(base, 'no-ca'), AF_USAGE_AGY_DIR: join(base, 'no-a'),
      AF_USAGE_NOW_MS: String(nowMs),
    };
    const workerEntry = resolve('packages/core/dist/bin/usageWorker.js');

    // 1. Busy board -> does not spawn
    core.setLocalUsageSettings({ enabled: true, since: '2026-12-17', nameRules: [], boardFolders: [] });
    const t = core.createTask({ title: 'Busy', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ taskKey: t.key });
    const s1 = new UsageScheduler(core, { dbPath, usageDir, reviewerLogDirs: [join(svcRoot, 'logs')], workerEntry, now: () => nowMs, env, missingIntervalMs: 60_000, idleIntervalMs: 60_000 });
    schedulers.push(s1);
    s1.start();
    await new Promise((r) => setTimeout(r, 150));
    expect(existsSync(join(usageDir, '2026-12-19.json'))).toBe(false);
    s1.stop();

    // 2. Idle board with DB elsewhere -> round 1 reads newest day (Dec 19) ALONE; round 2 reads past (Dec 18, 17) in one pass; files land in svcRoot, NOT dbDir
    core.submitResult(t.key, { summary: 'done' });
    const batches: string[] = [];
    const recWorker = join(base, 'rec-worker.mjs');
    writeFileSync(recWorker, [
      `import { appendFileSync } from 'node:fs';`,
      `import { execFileSync } from 'node:child_process';`,
      `const days = process.argv[process.argv.indexOf('--days') + 1];`,
      `appendFileSync(${JSON.stringify(join(base, 'batches.log'))}, days + '\\n');`,
      `execFileSync(process.execPath, [${JSON.stringify(workerEntry)}, ...process.argv.slice(2)], { env: process.env });`,
    ].join('\n'));
    const s2 = new UsageScheduler(core, { dbPath, usageDir, reviewerLogDirs: [join(svcRoot, 'logs')], workerEntry: recWorker, now: () => nowMs, env, missingIntervalMs: 30, idleIntervalMs: 60_000 });
    schedulers.push(s2);
    s2.start();
    await vi.waitFor(() => {
      expect(existsSync(join(usageDir, '2026-12-19.json'))).toBe(true);
      expect(existsSync(join(usageDir, '2026-12-18.json'))).toBe(true);
      expect(existsSync(join(usageDir, '2026-12-17.json'))).toBe(true);
    }, { timeout: 10_000 });
    batches.push(...readFileSync(join(base, 'batches.log'), 'utf8').trim().split('\n'));
    expect(batches).toEqual(['2026-12-19', '2026-12-18,2026-12-17']);
    expect(existsSync(join(dbDir, '.agentfactory'))).toBe(false);
    s2.stop();

    // 3. Single-day failure capped at 3 per start; multi-day failure paused after 3 (never skips days one by one)
    const failDir = join(base, 'usage-fail');
    const badWorker = join(base, 'fail-worker.mjs');
    writeFileSync(badWorker, 'process.exit(1);\n');
    const singleWarns: string[] = [];
    const s3 = new UsageScheduler(core, {
      dbPath, usageDir: failDir, workerEntry: badWorker, now: () => nowMs,
      missingIntervalMs: 25, idleIntervalMs: 60_000, console: { warn: (m) => singleWarns.push(String(m)) },
    });
    schedulers.push(s3);
    core.setLocalUsageSettings({ enabled: true, since: '2026-12-19', nameRules: [], boardFolders: [] });
    s3.start();
    await vi.waitFor(() => expect(singleWarns).toHaveLength(3), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 120));
    expect(singleWarns).toEqual([
      '[usage] failed to read 2026-12-19 (attempt 1/3)',
      '[usage] failed to read 2026-12-19 (attempt 2/3)',
      '[usage] failed to read 2026-12-19 (attempt 3/3)',
    ]);
    expect(existsSync(join(failDir, '2026-12-19.json'))).toBe(false);
    s3.stop();

    // Multi-day past pass failing 3 times pauses past backfill (does NOT skip Dec 18 and re-run)
    const failPastDir = join(base, 'usage-fail-past');
    mkdirSync(failPastDir, { recursive: true });
    writeFileSync(join(failPastDir, '2026-12-19.json'), JSON.stringify({ version: 1, day: '2026-12-19', readAt: '2026-12-20T02:00:00.000Z', rows: [], incompleteSources: 0, unknownProjectResponses: 0, boardRunsUncertain: 0 }));
    const pastWarns: string[] = [];
    const s3b = new UsageScheduler(core, {
      dbPath, usageDir: failPastDir, workerEntry: badWorker, now: () => nowMs,
      missingIntervalMs: 25, idleIntervalMs: 60_000, console: { warn: (m) => pastWarns.push(String(m)) },
    });
    schedulers.push(s3b);
    core.setLocalUsageSettings({ enabled: true, since: '2026-12-17', nameRules: [], boardFolders: [] });
    s3b.start();
    await vi.waitFor(() => expect(pastWarns).toHaveLength(3), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 120));
    expect(pastWarns[2]).toContain('paused past backfill');
    s3b.stop();
  }, 15_000);

  it('never crashes the server when core, spawn, or killProcessTree throws', async () => {
    const base = makeTempDir('af-web-usage-throw-');
    const warns: string[] = [];
    const nowMs = Date.parse('2026-12-20T02:00:00.000Z');
    const throwingCore = {
      getLocalUsageSettings: () => { throw new Error('SQLITE_BUSY /secret/path'); },
      hasActiveBoardWork: () => { throw new Error('SQLITE_BUSY /secret/path'); },
    };
    const sCore = new UsageScheduler(throwingCore, {
      dbPath: join(base, 'db'), usageDir: join(base, 'u1'), now: () => nowMs,
      missingIntervalMs: 60_000, idleIntervalMs: 60_000, console: { warn: (m) => warns.push(String(m)) },
    });
    schedulers.push(sCore);
    expect(() => sCore.start()).not.toThrow();
    expect(() => sCore.nudge()).not.toThrow();
    expect(warns.length).toBeGreaterThanOrEqual(1);
    expect(warns.join('\n')).not.toContain('secret');

    const okCore = makeCore(join(base, 'ok.db'));
    okCore.setLocalUsageSettings({ enabled: true, since: '2026-12-19', nameRules: [], boardFolders: [] });
    // Single-day throwing spawn counts toward the 3-attempt cap and stops retrying
    const spawnWarns: string[] = [];
    const sSpawn = new UsageScheduler(okCore, {
      dbPath: join(base, 'ok.db'), usageDir: join(base, 'u2'), now: () => nowMs,
      missingIntervalMs: 15, idleIntervalMs: 60_000, console: { warn: (m) => spawnWarns.push(String(m)) },
      spawnFn: () => { throw new Error('E2BIG /secret/rule'); },
    });
    schedulers.push(sSpawn);
    expect(() => sSpawn.start()).not.toThrow();
    await vi.waitFor(() => expect(spawnWarns).toHaveLength(3), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 80));
    expect(spawnWarns).toEqual([
      '[usage] failed to read 2026-12-19 (attempt 1/3)',
      '[usage] failed to read 2026-12-19 (attempt 2/3)',
      '[usage] failed to read 2026-12-19 (attempt 3/3)',
    ]);
    sSpawn.stop();

    // Multi-day throwing spawn counts toward the 3-failure backfill pause
    const uPast = join(base, 'u2-past');
    mkdirSync(uPast, { recursive: true });
    writeFileSync(join(uPast, '2026-12-19.json'), JSON.stringify({ version: 1, day: '2026-12-19', readAt: '2026-12-20T02:00:00.000Z', rows: [], incompleteSources: 0, unknownProjectResponses: 0, boardRunsUncertain: 0 }));
    okCore.setLocalUsageSettings({ enabled: true, since: '2026-12-17', nameRules: [], boardFolders: [] });
    const pastSpawnWarns: string[] = [];
    const sSpawnPast = new UsageScheduler(okCore, {
      dbPath: join(base, 'ok.db'), usageDir: uPast, now: () => nowMs,
      missingIntervalMs: 15, idleIntervalMs: 60_000, console: { warn: (m) => pastSpawnWarns.push(String(m)) },
      spawnFn: () => { throw new Error('E2BIG /secret/rule'); },
    });
    schedulers.push(sSpawnPast);
    sSpawnPast.start();
    await vi.waitFor(() => expect(pastSpawnWarns).toHaveLength(3), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 80));
    expect(pastSpawnWarns[2]).toContain('paused past backfill');
    expect(pastSpawnWarns.join('\n')).not.toContain('secret');
    sSpawnPast.stop();

    // stop() still finishes without throwing if child.kill throws
    okCore.setLocalUsageSettings({ enabled: true, since: '2026-12-19', nameRules: [], boardFolders: [] });
    const stopWarns: string[] = [];
    const stubChild = { once: () => stubChild, kill: () => { throw new Error('kill failed'); } } as unknown as ReturnType<typeof import('node:child_process').spawn>;
    const sKill = new UsageScheduler(okCore, {
      dbPath: join(base, 'ok.db'), usageDir: join(base, 'u3'), now: () => nowMs,
      missingIntervalMs: 60_000, idleIntervalMs: 60_000, console: { warn: (m) => stopWarns.push(String(m)) },
      spawnFn: () => stubChild,
    });
    schedulers.push(sKill);
    sKill.start();
    expect(() => sKill.stop()).not.toThrow();
    expect(stopWarns).toHaveLength(1);
  });

  it('ends running worker when board work begins, pauses long backfill after 3 interruptions, ends on enabled=false and stop(), and keeps /health responsive', async () => {
    const base = makeTempDir('af-web-usage-int-');
    const dbPath = join(base, 'board.db'), intDir = join(base, 'usage-int');
    mkdirSync(intDir, { recursive: true });
    // Yesterday (Dec 19) is already on disk so the scheduler runs the multi-day past pass (Dec 18, 17)
    writeFileSync(join(intDir, '2026-12-19.json'), JSON.stringify({ version: 1, day: '2026-12-19', readAt: '2026-12-20T02:00:00.000Z', rows: [], incompleteSources: 0, unknownProjectResponses: 0, boardRunsUncertain: 0 }));
    const core = makeCore(dbPath);
    const nowMs = Date.parse('2026-12-20T02:00:00.000Z');
    const hangWorker = join(base, 'hang-worker.mjs');
    const pidFile = join(base, 'hang.pid');
    const argsLog = join(base, 'args.log');
    writeFileSync(hangWorker, [
      `import { appendFileSync, writeFileSync } from 'node:fs';`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `appendFileSync(${JSON.stringify(argsLog)}, process.argv[process.argv.indexOf('--days') + 1] + '\\n');`,
      `setInterval(() => {}, 10_000);`,
    ].join('\n'));
    const intWarns: string[] = [];
    core.setLocalUsageSettings({ enabled: true, since: '2026-12-17', nameRules: [], boardFolders: [] });
    const app = buildApp(core, { usageDir: intDir });
    const s4 = new UsageScheduler(core, {
      dbPath, usageDir: intDir, workerEntry: hangWorker, now: () => nowMs,
      missingIntervalMs: 25, idleIntervalMs: 60_000, watchIntervalMs: 25, console: { warn: (m) => intWarns.push(String(m)) },
    });
    schedulers.push(s4);
    for (let i = 1; i <= 3; i++) {
      rmSync(pidFile, { force: true });
      if (i === 1) s4.start();
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 });
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect((await app.request('/health')).status).toBe(200);
      core.recordSupervisorHeartbeat({ name: 'rev-live', kind: 'reviewer', workspaces: ['default'], inFlight: 1, capacity: 1, pollSeconds: 10 });
      await vi.waitFor(() => { let alive = true; try { process.kill(pid, 0); } catch { alive = false; } expect(alive).toBe(false); }, { timeout: 5_000 });
      core.recordSupervisorHeartbeat({ name: 'rev-live', kind: 'reviewer', workspaces: ['default'], inFlight: 0, capacity: 1, pollSeconds: 10 });
    }
    await vi.waitFor(() => expect(intWarns).toEqual(['[usage] paused past backfill after 3 interruptions']), { timeout: 5_000 });
    // After backfill is paused, a new finished day (remove Dec 19) is STILL read alone, and enabled=false via nudge ends it immediately
    rmSync(join(intDir, '2026-12-19.json'), { force: true });
    rmSync(pidFile, { force: true });
    s4.tick();
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 });
    const pidLast = Number(readFileSync(pidFile, 'utf8'));
    const seenDays = readFileSync(argsLog, 'utf8').trim().split('\n');
    expect(seenDays.slice(0, 3)).toEqual(['2026-12-18,2026-12-17', '2026-12-18,2026-12-17', '2026-12-18,2026-12-17']);
    expect(seenDays[3]).toBe('2026-12-19');
    core.setLocalUsageSettings({ enabled: false, since: '2026-12-17', nameRules: [], boardFolders: [] });
    s4.nudge();
    await vi.waitFor(() => { let alive = true; try { process.kill(pidLast, 0); } catch { alive = false; } expect(alive).toBe(false); }, { timeout: 5_000 });
    s4.stop();

    // stop() terminates BOTH a running worker AND its child process (e.g. stalled git) without blocking
    core.setLocalUsageSettings({ enabled: true, since: '2026-12-19', nameRules: [], boardFolders: [] });
    const childPidFile = join(base, 'grandchild.pid');
    const treeWorker = join(base, 'tree-worker.mjs');
    writeFileSync(treeWorker, [
      `import { spawn } from 'node:child_process';`,
      `import { writeFileSync } from 'node:fs';`,
      `const code = 'require("node:fs").writeFileSync(' + ${JSON.stringify(JSON.stringify(childPidFile))} + ', String(process.pid)); setInterval(() => {}, 10000);';`,
      `spawn(process.execPath, ['-e', code], { stdio: 'ignore', windowsHide: true });`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `setInterval(() => {}, 10_000);`,
    ].join('\n'));
    rmSync(pidFile, { force: true });
    rmSync(childPidFile, { force: true });
    const s5 = new UsageScheduler(core, { dbPath, usageDir: intDir, workerEntry: treeWorker, now: () => nowMs, missingIntervalMs: 60_000, idleIntervalMs: 60_000 });
    schedulers.push(s5);
    s5.start();
    await vi.waitFor(() => { expect(existsSync(pidFile)).toBe(true); expect(existsSync(childPidFile)).toBe(true); }, { timeout: 5_000 });
    const pid2 = Number(readFileSync(pidFile, 'utf8'));
    const gpid = Number(readFileSync(childPidFile, 'utf8'));
    s5.stop();
    await vi.waitFor(() => {
      let a1 = true, a2 = true;
      try { process.kill(pid2, 0); } catch { a1 = false; }
      try { process.kill(gpid, 0); } catch { a2 = false; }
      expect(a1).toBe(false);
      expect(a2).toBe(false);
    }, { timeout: 5_000 });

    // Refused taskkill (starts and exits 1): while running (enabled=false) falls back asynchronously; on stop() uses killProcessTree and falls back synchronously
    const refusedAsync = (() => spawn(process.execPath, ['-e', 'process.exit(1)'], { windowsHide: true, stdio: 'ignore' })) as unknown as typeof spawn;
    const refusedSync = () => execFileSync(process.execPath, ['-e', 'process.exit(1)'], { windowsHide: true, stdio: 'ignore' });
    rmSync(pidFile, { force: true });
    core.setLocalUsageSettings({ enabled: true, since: '2026-12-19', nameRules: [], boardFolders: [] });
    const s6 = new UsageScheduler(core, {
      dbPath, usageDir: intDir, workerEntry: hangWorker, now: () => nowMs,
      missingIntervalMs: 60_000, idleIntervalMs: 60_000, taskkillSpawn: refusedAsync, killTreeOpts: { platform: 'win32', execFile: refusedSync },
    });
    schedulers.push(s6);
    s6.start();
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 });
    const pidRefused1 = Number(readFileSync(pidFile, 'utf8'));
    core.setLocalUsageSettings({ enabled: false, since: '2026-12-19', nameRules: [], boardFolders: [] });
    s6.nudge();
    await vi.waitFor(() => { let alive = true; try { process.kill(pidRefused1, 0); } catch { alive = false; } expect(alive).toBe(false); }, { timeout: 5_000 });
    s6.stop();

    rmSync(pidFile, { force: true });
    core.setLocalUsageSettings({ enabled: true, since: '2026-12-19', nameRules: [], boardFolders: [] });
    const s7 = new UsageScheduler(core, {
      dbPath, usageDir: intDir, workerEntry: hangWorker, now: () => nowMs,
      missingIntervalMs: 60_000, idleIntervalMs: 60_000, taskkillSpawn: refusedAsync, killTreeOpts: { platform: 'win32', execFile: refusedSync },
    });
    schedulers.push(s7);
    s7.start();
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 });
    const pidRefused2 = Number(readFileSync(pidFile, 'utf8'));
    s7.stop();
    await vi.waitFor(() => { let alive = true; try { process.kill(pidRefused2, 0); } catch { alive = false; } expect(alive).toBe(false); }, { timeout: 5_000 });
  }, 15_000);
});
