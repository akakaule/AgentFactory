import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { latestEligibleUtcDay, openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { pickMissingDays, readMonthUsage, UsageScheduler } from '../../server/usageScheduler.js';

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

    // Write one day file and check month API returns it + names missing finished days
    const dayDoc = { version: 1, day: '2026-12-12', readAt: '2026-12-13T02:00:00.000Z', rows: [], incompleteSources: 0, unknownProjectResponses: 0, boardRunsUncertain: 0 };
    writeFileSync(join(usageDir, '2026-12-12.json'), JSON.stringify(dayDoc));
    const monthRes = await req('/api/local-usage?month=2026-12', person);
    expect(monthRes.status).toBe(200);
    const body = await monthRes.json() as { month: string; days: unknown[]; missingDays: string[] };
    expect(body.month).toBe('2026-12');
    expect(body.days).toEqual([dayDoc]);
    expect(body.missingDays).not.toContain('2026-12-12');
    expect(body.missingDays).not.toContain('2026-12-15');
    expect(body.missingDays).toContain('2026-12-14');
    expect(body.missingDays).toHaveLength(13);

    // Bad month -> 400
    expect((await req('/api/local-usage?month=2026-13', person)).status).toBe(400);
  });
});

describe('day eligibility, single-pass ordering, and UsageScheduler', () => {
  it('waits 1 hour after UTC day end, returns all missing days newest-first for one pass, and handles since=null gaps', () => {
    const usageDir = makeTempDir('af-web-usage-pick-');
    expect(latestEligibleUtcDay(Date.parse('2026-12-20T00:59:59.000Z'))).toBe('2026-12-18');
    expect(latestEligibleUtcDay(Date.parse('2026-12-20T01:00:00.000Z'))).toBe('2026-12-19');

    const nowMs = Date.parse('2026-12-20T02:00:00.000Z');
    // Default since=null with no existing files -> only yesterday (latest eligible day)
    expect(pickMissingDays(usageDir, null, nowMs)).toEqual(['2026-12-19']);
    // With since set -> all missing past days newest first in one pass
    expect(pickMissingDays(usageDir, '2026-12-16', nowMs)).toEqual(['2026-12-19', '2026-12-18', '2026-12-17', '2026-12-16']);
    // Existing Dec 16 + since=null -> fills gaps Dec 19, 18, 17
    writeFileSync(join(usageDir, '2026-12-16.json'), '{}');
    expect(pickMissingDays(usageDir, null, nowMs)).toEqual(['2026-12-19', '2026-12-18', '2026-12-17']);
    expect(readMonthUsage(usageDir, '2027-01', nowMs)).toEqual({ month: '2027-01', days: [], missingDays: [] });
  });

  it('spawns worker when idle, skips when busy, ends worker when board work starts, caps failures at 3 with a name-free log line, and ends worker on stop()', async () => {
    const base = makeTempDir('af-web-usage-sched-');
    const dbPath = join(base, 'board.db'), usageDir = join(base, 'usage'), claudeDir = join(base, 'claude');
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
    core.setLocalUsageSettings({ enabled: true, since: '2026-12-18', nameRules: [], boardFolders: [] });
    const t = core.createTask({ title: 'Busy', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ taskKey: t.key });
    const s1 = new UsageScheduler(core, { dbPath, usageDir, workerEntry, now: () => nowMs, env, missingIntervalMs: 60_000, idleIntervalMs: 60_000 });
    schedulers.push(s1);
    s1.start();
    await new Promise((r) => setTimeout(r, 150));
    expect(existsSync(join(usageDir, '2026-12-19.json'))).toBe(false);
    s1.stop();

    // 2. Idle board -> spawns real worker, writes Dec 19 and Dec 18 in one pass
    core.submitResult(t.key, { summary: 'done' });
    const s2 = new UsageScheduler(core, { dbPath, usageDir, workerEntry, now: () => nowMs, env, missingIntervalMs: 60_000, idleIntervalMs: 60_000 });
    schedulers.push(s2);
    s2.start();
    await vi.waitFor(() => {
      expect(existsSync(join(usageDir, '2026-12-19.json'))).toBe(true);
      expect(existsSync(join(usageDir, '2026-12-18.json'))).toBe(true);
    }, { timeout: 10_000 });
    s2.stop();

    // 3. Failing worker -> unwritten day retried at most 3 times per server start, one name-free log line each
    const failDir = join(base, 'usage-fail');
    const badWorker = join(base, 'fail-worker.mjs');
    writeFileSync(badWorker, 'process.exit(1);\n');
    const warns: string[] = [];
    const s3 = new UsageScheduler(core, {
      dbPath, usageDir: failDir, workerEntry: badWorker, now: () => nowMs,
      missingIntervalMs: 25, idleIntervalMs: 60_000, console: { warn: (m) => warns.push(String(m)) },
    });
    schedulers.push(s3);
    core.setLocalUsageSettings({ enabled: true, since: '2026-12-19', nameRules: [], boardFolders: [] });
    s3.start();
    await vi.waitFor(() => expect(warns).toHaveLength(3), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 120));
    expect(warns).toEqual([
      '[usage] failed to read 2026-12-19 (attempt 1/3)',
      '[usage] failed to read 2026-12-19 (attempt 2/3)',
      '[usage] failed to read 2026-12-19 (attempt 3/3)',
    ]);
    expect(existsSync(join(failDir, '2026-12-19.json'))).toBe(false);
    s3.stop();
  }, 15_000);

  it('ends running worker when board work begins, pauses long backfill after 3 interruptions, ends on enabled=false and stop(), and keeps /health responsive', async () => {
    const base = makeTempDir('af-web-usage-int-');
    const dbPath = join(base, 'board.db'), intDir = join(base, 'usage-int');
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
    // Next tick falls back to only the latest day (not the 3-day past pass), and enabled=false via nudge ends it immediately
    rmSync(pidFile, { force: true });
    s4.tick();
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 });
    const pidLast = Number(readFileSync(pidFile, 'utf8'));
    const seenDays = readFileSync(argsLog, 'utf8').trim().split('\n');
    expect(seenDays.slice(0, 3)).toEqual(['2026-12-19,2026-12-18,2026-12-17', '2026-12-19,2026-12-18,2026-12-17', '2026-12-19,2026-12-18,2026-12-17']);
    expect(seenDays[3]).toBe('2026-12-19');
    core.setLocalUsageSettings({ enabled: false, since: '2026-12-17', nameRules: [], boardFolders: [] });
    s4.nudge();
    await vi.waitFor(() => { let alive = true; try { process.kill(pidLast, 0); } catch { alive = false; } expect(alive).toBe(false); }, { timeout: 5_000 });
    s4.stop();

    // stop() terminates a running worker cleanly via killProcessTree
    core.setLocalUsageSettings({ enabled: true, since: '2026-12-19', nameRules: [], boardFolders: [] });
    rmSync(pidFile, { force: true });
    const s5 = new UsageScheduler(core, { dbPath, usageDir: intDir, workerEntry: hangWorker, now: () => nowMs, missingIntervalMs: 60_000, idleIntervalMs: 60_000 });
    schedulers.push(s5);
    s5.start();
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 });
    const pid2 = Number(readFileSync(pidFile, 'utf8'));
    s5.stop();
    await vi.waitFor(() => {
      let alive = true;
      try { process.kill(pid2, 0); } catch { alive = false; }
      expect(alive).toBe(false);
    }, { timeout: 5_000 });
  }, 15_000);
});
