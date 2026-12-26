import { spawn } from 'node:child_process';
import { mkdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runRestart, runStatus, runStop, runUp } from '../src/commands/lifecycle.js';
import type { CheckoutLock } from '../src/lock.js';
import { sleep } from '../src/runtime.js';
import { isPidAlive, isProcessEntry, readRuntimeState, setProcessState, stateFilePath } from '../src/state.js';
import {
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
  MAX_RAPID_RESTARTS,
  PartRestartTracker,
  STABLE_MS,
  type RestartClock,
} from '../src/supervisor.js';
import { checkout, cleanUp, copiesOf, failStateWrites, run, startOf, stranger, waitForCopy, writeState } from './checkout.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

type Starts = Map<number, string | null>;
type Read = (pids: readonly number[]) => Starts;
const mocks = vi.hoisted(() => ({
  read: undefined as ((pids: readonly number[], real: Read) => Starts) | undefined,
  cannotEnd: undefined as ((pid: number) => boolean) | undefined,
  lock: undefined as ((root: string, real: (r: string) => CheckoutLock | null) => CheckoutLock | null) | undefined,
}));

vi.mock('../src/processStart.js', async (original) => {
  const real = await original<typeof import('../src/processStart.js')>();
  return {
    ...real,
    readStartTimes: (pids: readonly number[]) =>
      mocks.read ? mocks.read(pids, real.readStartTimes) : real.readStartTimes(pids),
  };
});
vi.mock('../src/runtime.js', async (original) => {
  const real = await original<typeof import('../src/runtime.js')>();
  return {
    ...real,
    terminatePid: (...args: Parameters<typeof real.terminatePid>) =>
      mocks.cannotEnd?.(args[0]) ? Promise.resolve(false) : real.terminatePid(...args),
  };
});
vi.mock('../src/lock.js', async (original) => {
  const real = await original<typeof import('../src/lock.js')>();
  return {
    ...real,
    tryLock: (root: string) => (mocks.lock ? mocks.lock(root, real.tryLock) : real.tryLock(root)),
  };
});

afterEach(async () => {
  mocks.read = undefined;
  mocks.cannotEnd = undefined;
  mocks.lock = undefined;
  await cleanUp();
});

interface FakeClock extends RestartClock {
  advance(ms: number): void;
}

function createFakeClock(startMs = Date.parse('2026-12-23T12:00:00.000Z'), pollMs = 10): FakeClock {
  let current = startMs;
  return {
    now: () => current,
    pollMs,
    advance(ms) {
      current += ms;
    },
  };
}

/** Runs `af up` in its own Node process without calling process.exit so leaked handles fail the test. */
function spawnUp(root: string, only: string[], frozenClock = false, background = false): Promise<{ code: number; said: string }> {
  const lifecycle = pathToFileURL(resolve(REPO_ROOT, 'packages/cli/src/commands/lifecycle.ts')).href;
  const stateMod = pathToFileURL(resolve(REPO_ROOT, 'packages/cli/src/state.ts')).href;
  const procStart = pathToFileURL(resolve(REPO_ROOT, 'packages/cli/src/processStart.ts')).href;
  const clockExpr = frozenClock ? '{ now: () => 1_700_000_000_000, pollMs: 10 }' : 'undefined';
  const prepBg = background
    ? `const { readRuntimeState, setLauncher } = await import(${JSON.stringify(stateMod)});
const { readStartTimes } = await import(${JSON.stringify(procStart)});
setLauncher(${JSON.stringify(root)}, readRuntimeState(${JSON.stringify(root)}), { name: 'af up', pid: process.pid, startedAt: new Date(1_700_000_000_000).toISOString(), osStart: readStartTimes([process.pid]).get(process.pid), background: true });\n`
    : '';
  const script = `${prepBg}const { runUp } = await import(${JSON.stringify(lifecycle)});
process.exitCode = await runUp({ rootDir: ${JSON.stringify(root)}, only: ${JSON.stringify(only)}, background: ${background}, noBuild: true, env: {}, clock: ${clockExpr}, log: console.log, errorLog: console.log });`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let said = '';
  child.stdout.on('data', (chunk) => (said += String(chunk)));
  return new Promise((done) => child.on('close', (code) => done({ code: code ?? -1, said })));
}

/**
 * A fake part that records each start in `<config>.pids`.
 * - On the first `failTimes` runs, exits immediately with `exitCode`.
 * - Otherwise stays alive until `<config>` is deleted, or exits once if `<config>.crash` appears.
 */
function writePart(
  root: string,
  name: 'intake' | 'watcher',
  opts: { failTimes?: number; exitCode?: number } = {},
): void {
  const failTimes = opts.failTimes ?? 0;
  const exitCode = opts.exitCode ?? 1;
  const script = `import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
const cfg = process.argv[2];
const pidsFile = cfg + '.pids';
appendFileSync(pidsFile, process.pid + '\\n');
const runs = readFileSync(pidsFile, 'utf8').trim().split('\\n').length;
if (runs <= ${failTimes}) process.exit(${exitCode});
setInterval(() => {
  if (!existsSync(cfg)) process.exit(0);
  if (existsSync(cfg + '.crash')) {
    try { unlinkSync(cfg + '.crash'); } catch {}
    process.exit(${exitCode});
  }
}, 30);
`;
  writeFileSync(join(root, `packages/${name}/dist/index.js`), script, 'utf8');
}

async function waitUntil(predicate: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('PartRestartTracker backoff policy', () => {
  it('grows waits from 1s up to 60s across 10 quick exits (~5 min total), then gives up', () => {
    const tracker = new PartRestartTracker(0);
    const waits: number[] = [];

    for (let i = 0; i < MAX_RAPID_RESTARTS; i++) {
      const decision = tracker.recordExit(tracker.startedAtMs + 500);
      expect(decision.action).toBe('restart');
      if (decision.action === 'restart') {
        waits.push(decision.delayMs);
        tracker.recordStart(tracker.startedAtMs + 500 + decision.delayMs);
      }
    }

    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000]);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(303_000);
    expect(BACKOFF_BASE_MS).toBe(1_000);
    expect(BACKOFF_MAX_MS).toBe(60_000);

    expect(tracker.recordExit(tracker.startedAtMs + 500)).toEqual({ action: 'give_up', restarts: 10 });
  });

  it('resets backoff to 1s after a healthy run of at least 60s while keeping total restart count', () => {
    const tracker = new PartRestartTracker(0);
    expect(tracker.recordExit(1_000)).toEqual({ action: 'restart', delayMs: 1_000, attempt: 1 });
    tracker.recordStart(2_000);

    expect(tracker.recordExit(3_000)).toEqual({ action: 'restart', delayMs: 2_000, attempt: 2 });
    tracker.recordStart(5_000);

    expect(tracker.recordExit(5_000 + STABLE_MS)).toEqual({ action: 'restart', delayMs: 1_000, attempt: 3 });
    tracker.recordStart(5_000 + STABLE_MS + 1_000);
    expect(tracker.restarts).toBe(3);
  });

  it('treats only pid 0 without osStart as a non-process entry', () => {
    const base = { name: 'intake' as const, mode: 'dist' as const, startedAt: '2026-01-01T00:00:00.000Z', logFile: 'x.log' };
    expect(isProcessEntry({ ...base, pid: 0, status: 'restarting' })).toBe(false);
    expect(isProcessEntry({ ...base, pid: 0, status: 'given_up' })).toBe(false);
    expect(isProcessEntry({ ...base, pid: 42, status: 'restarting' })).toBe(true);
    expect(isProcessEntry({ ...base, pid: 0, osStart: 't', status: 'restarting' })).toBe(true);
    expect(isProcessEntry({ ...base, pid: 0, status: 'running' })).toBe(true);
  });

  it('reverts in-memory state in setProcessState when writing state.json fails', () => {
    const root = checkout();
    const state = readRuntimeState(root);
    const running = { name: 'intake' as const, pid: 100, mode: 'dist' as const, startedAt: '2026-01-01T00:00:00.000Z', logFile: 'i.log', status: 'running' as const };
    setProcessState(root, state, running);
    failStateWrites(root);

    expect(() => setProcessState(root, state, { ...running, pid: 0, status: 'restarting' })).toThrow();
    expect(state.processes['intake']).toEqual(running);

    const added = { ...running, name: 'watcher' as const, pid: 200 };
    expect(() => setProcessState(root, state, added)).toThrow();
    expect('watcher' in state.processes).toBe(false);

    // Next good write saves only valid changes, never the failed 'restarting' entry
    rmSync(join(root, `.agentfactory/state.json.${process.pid}.tmp`), { recursive: true, force: true });
    setProcessState(root, state, added);
    expect(readRuntimeState(root).processes['intake']?.status).toBe('running');
    expect(readRuntimeState(root).processes['watcher']?.pid).toBe(200);
  });
});

describe('af up restarts a part that dies', { timeout: 60_000 }, () => {
  it('restarts a part that exits unexpectedly, updates PID/osStart, and reports restarts in af status', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    const first = await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting', 10_000, 'restarting state');

    const waitingRow = (await runStatus({ rootDir: root, env: {}, log: () => {} })).find((r) => r.name === 'intake');
    expect(waitingRow?.state).toBe('restarting');
    expect(waitingRow?.pid).toBeNull();

    clock.advance(1_000);
    const second = await waitForCopy(root, 'intake', 2);
    expect(second).not.toBe(first);

    await waitUntil(() => {
      const entry = readRuntimeState(root).processes['intake'];
      return entry?.pid === second && Boolean(entry.osStart);
    }, 10_000, 'restarted entry recorded');

    const entry = readRuntimeState(root).processes['intake']!;
    expect(entry.status).toBe('running');
    expect(entry.restarts).toBe(1);
    expect(isPidAlive(second)).toBe(true);
    expect(copiesOf(root, 'intake')).toEqual([first, second]);

    const runningRow = (await runStatus({ rootDir: root, env: {}, log: () => {} })).find((r) => r.name === 'intake');
    expect(runningRow?.state).toBe('running');
    expect(runningRow?.pid).toBe(second);
    expect(runningRow?.detail).toContain('1 restart');

    abort.abort();
    expect(await up).toBe(0);
    expect(isPidAlive(second)).toBe(false);
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
  });

  it('does not take the checkout lock while merely waiting for a backoff delay', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    let lockCalls = 0;
    mocks.lock = (r, real) => {
      lockCalls++;
      return real(r);
    };
    await sleep(100); // ~10 poll intervals while nothing is due
    expect(lockCalls).toBe(0);

    mocks.lock = undefined;
    abort.abort();
    expect(await up).toBe(0);
  });

  it('treats an unrequested exit 0 as an exit to restart', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 0 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    clock.advance(1_000);
    const second = await waitForCopy(root, 'intake', 2);
    expect(isPidAlive(second)).toBe(true);

    abort.abort();
    expect(await up).toBe(0);
  });

  it('backs off up to 60s, gives up after 10 quick restarts with one clear line, and shows given up in af status', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 20, exitCode: 1 });
    const clock = createFakeClock();
    const lines: string[] = [];

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, log: (l) => lines.push(l), errorLog: (l) => lines.push(l) });

    const expectedDelays = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000];
    for (let i = 0; i < expectedDelays.length; i++) {
      await waitForCopy(root, 'intake', i + 1);
      await waitUntil(
        () => {
          const entry = readRuntimeState(root).processes['intake'];
          return entry?.status === 'restarting' && (entry.restarts ?? 0) === i;
        },
        10_000,
        `waiting state before restart #${i + 1}`,
      );
      const before = copiesOf(root, 'intake').length;
      clock.advance(expectedDelays[i]! - 1);
      expect(copiesOf(root, 'intake').length).toBe(before);
      clock.advance(1);
    }

    await waitForCopy(root, 'intake', 11);
    expect(await up).toBe(1);
    expect(copiesOf(root, 'intake')).toHaveLength(11);

    const gaveUpLines = lines.filter((l) => l.includes('gave up'));
    expect(gaveUpLines).toHaveLength(1);
    expect(gaveUpLines[0]).toContain('10');
    expect(gaveUpLines[0]).toContain('intake.log');

    const state = readRuntimeState(root);
    expect(state.launcher).toBeUndefined();
    expect(state.processes['intake']?.status).toBe('given_up');
    expect(state.processes['intake']?.restarts).toBe(10);

    const statusLines: string[] = [];
    const rows = await runStatus({ rootDir: root, env: {}, log: (l) => statusLines.push(l) });
    const row = rows.find((r) => r.name === 'intake');
    expect(row?.state).toBe('given_up');
    expect(row?.pid).toBeNull();
    expect(row?.detail).toContain('10');
    expect(statusLines.join('\n')).toContain('given up');

    writePart(root, 'intake', { failTimes: 0 });
    const abort2 = new AbortController();
    const up2 = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort2.signal, log: () => {}, errorLog: () => {} });
    const freshPid = await waitForCopy(root, 'intake', 12);
    expect(isPidAlive(freshPid)).toBe(true);
    abort2.abort();
    expect(await up2).toBe(0);
  });

  it('resets the wait to 1s after a part ran well for 60s', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 2, exitCode: 1 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');
    clock.advance(1_000);

    await waitForCopy(root, 'intake', 2);
    await waitUntil(() => {
      const e = readRuntimeState(root).processes['intake'];
      return e?.status === 'restarting' && e.restarts === 1;
    });
    clock.advance(2_000);
    await waitForCopy(root, 'intake', 3);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'running');

    clock.advance(STABLE_MS);
    writeFileSync(join(root, 'intake.config.json.crash'), 'boom\n', 'utf8');
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    clock.advance(1_000);
    const fourth = await waitForCopy(root, 'intake', 4);
    expect(isPidAlive(fourth)).toBe(true);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.restarts === 3);

    abort.abort();
    expect(await up).toBe(0);
  });

  it('Ctrl-C / shutdown while a restart is waiting cancels it and a late clock advance spawns nothing', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    abort.abort();
    expect(await up).toBe(0);
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });

    clock.advance(120_000);
    await sleep(100);
    expect(copiesOf(root, 'intake')).toHaveLength(1);
  });

  it('af stop while a part is running never triggers a restart', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 0 });

    const up = spawnUp(root, ['intake']);
    const first = await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);

    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
    expect((await up).code).toBe(0);
    expect(isPidAlive(first)).toBe(false);
    expect(copiesOf(root, 'intake')).toEqual([first]);
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
  });

  it('af stop while a restart is waiting cancels it without deadlock and af up exits cleanly', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });

    const up = spawnUp(root, ['intake'], true);
    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    const stopLogs: string[] = [];
    expect(await runStop({ rootDir: root, log: (l) => stopLogs.push(l), errorLog: (l) => stopLogs.push(l) })).toBe(0);
    expect((await up).code).toBe(0);
    expect(stopLogs.join('\n')).toContain('cancelled pending restart');
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
    expect(copiesOf(root, 'intake')).toHaveLength(1);
  });

  it('bare af restart with one waiting part restarts only that part and not the rest of the manifest', async () => {
    const root = checkout();
    writeFileSync(
      join(root, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, services: { web: { enabled: false }, intake: { enabled: true }, watcher: { enabled: true } } }),
      'utf8',
    );
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    writePart(root, 'watcher', { failTimes: 0 });

    const up = spawnUp(root, ['intake'], true, true);
    const first = await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    expect((await run(runRestart, root)).code).toBe(0);
    const second = await waitForCopy(root, 'intake', 2);
    expect((await up).code).toBe(0);

    expect(copiesOf(root, 'intake')).toEqual([first, second]);
    expect(copiesOf(root, 'watcher')).toEqual([]);
    expect(isPidAlive(second)).toBe(true);
    expect(readRuntimeState(root).processes['intake']?.pid).toBe(second);

    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
  });

  it('bare af restart counts a just-died running part under a living background af up, but not a stopping part', async () => {
    const root = checkout();
    writeFileSync(
      join(root, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, services: { web: { enabled: false }, intake: { enabled: true }, watcher: { enabled: true } } }),
      'utf8',
    );
    writePart(root, 'intake', { failTimes: 0 });
    writePart(root, 'watcher', { failTimes: 0 });
    const aliveLauncher = stranger();
    writeState(root, {
      launcher: { name: 'af up', pid: aliveLauncher.pid, startedAt: '2026-01-01T00:00:00.000Z', osStart: startOf(aliveLauncher.pid), background: true },
      intake: { pid: 999_999_991, startedAt: '2026-01-01T00:00:00.000Z', osStart: 'dead', status: 'running' },
    });

    // Bare af restart sees dead running intake under living background launcher -> restarts ONLY intake, not watcher
    expect((await run(runRestart, root)).code).toBe(0);
    await waitForCopy(root, 'intake');
    expect(copiesOf(root, 'intake')).toHaveLength(1);
    expect(copiesOf(root, 'watcher')).toEqual([]);
    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);

    // A 'stopping' entry is NOT counted as active: with watcher running and intake stopping, bare restart restarts only watcher
    const aliveLauncher2 = stranger();
    const watcherProc = stranger();
    writeFileSync(
      stateFilePath(root),
      JSON.stringify({
        version: 1,
        launcher: { name: 'af up', pid: aliveLauncher2.pid, startedAt: '2026-01-01T00:00:00.000Z', osStart: startOf(aliveLauncher2.pid), background: true },
        processes: {
          intake: { name: 'intake', pid: 999_999_991, mode: 'dist', startedAt: '2026-01-01T00:00:00.000Z', osStart: 'dead', logFile: 'i.log', status: 'stopping' },
          watcher: { name: 'watcher', pid: watcherProc.pid, mode: 'dist', startedAt: '2026-01-01T00:00:00.000Z', osStart: startOf(watcherProc.pid), logFile: 'w.log', status: 'running' },
        },
      }),
      'utf8',
    );
    expect((await run(runRestart, root)).code).toBe(0);
    await waitForCopy(root, 'watcher');
    expect(copiesOf(root, 'intake')).toHaveLength(1); // still 1 (not restarted)
    expect(copiesOf(root, 'watcher')).toHaveLength(1); // watcher restarted
    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
  });

  it('af stop whose state write fails says so, does not signal the part, and exits 1', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 0 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    const pid = await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);
    failStateWrites(root);

    const errors: string[] = [];
    const code = await runStop({ rootDir: root, log: () => {}, errorLog: (l) => errors.push(l) });

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('state.json');
    expect(isPidAlive(pid)).toBe(true);
    expect(readRuntimeState(root).processes['intake']?.pid).toBe(pid);

    rmSync(join(root, `.agentfactory/state.json.${process.pid}.tmp`), { recursive: true, force: true });
    abort.abort();
    expect(await up).toBe(0);
  });

  it('does not retry a child killed in a startAndRecord rollback and records given_up with the reason', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock();
    const lines: string[] = [];

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, log: (l) => lines.push(l), errorLog: (l) => lines.push(l) });

    const first = await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    let restartedPids: readonly number[] = [];
    mocks.read = (pids, real) => {
      if (pids.includes(process.pid)) return real(pids);
      restartedPids = pids;
      throw new Error('WMI did not answer');
    };

    clock.advance(1_000);
    expect(await up).toBe(1);
    expect(restartedPids).toHaveLength(1);
    expect(restartedPids[0]).not.toBe(first);
    expect(isPidAlive(restartedPids[0]!)).toBe(false);
    expect(lines.join('\n')).toContain('WMI did not answer');

    // Part does not vanish as stopped: recorded as given_up with reason
    const entry = readRuntimeState(root).processes['intake'];
    expect(entry?.status).toBe('given_up');
    expect(entry?.lastExit).toContain('WMI did not answer');
    const row = (await runStatus({ rootDir: root, env: {}, log: () => {} })).find((r) => r.name === 'intake');
    expect(row?.state).toBe('given_up');
    expect(row?.detail).toContain('WMI did not answer');
  });

  it('keeps an un-ended child from a failed restart in children so Ctrl-C still ends it', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock();
    const abort = new AbortController();
    const errors: string[] = [];

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: (l) => errors.push(l) });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    let leakedPid = 0;
    mocks.read = (pids, real) => {
      if (pids.includes(process.pid)) return real(pids);
      leakedPid = pids[0]!;
      throw new Error('WMI did not answer');
    };
    mocks.cannotEnd = (pid) => pid === leakedPid;

    clock.advance(1_000);
    await waitUntil(() => leakedPid > 0);
    await waitUntil(() => errors.some((l) => l.includes('could not restart')), 5_000, 'failed restart logged');
    expect(isPidAlive(leakedPid)).toBe(true);

    // Lift cannotEnd and abort (Ctrl-C) -> af up still holds the child and ends it
    mocks.cannotEnd = undefined;
    mocks.read = undefined;
    abort.abort();
    expect(await up).toBe(0);
    expect(isPidAlive(leakedPid)).toBe(false);
  });

  it('keeps waiting restarts across a transient state read failure and restarts once readable again', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock();
    const abort = new AbortController();
    const errors: string[] = [];

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: (l) => errors.push(l) });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    // Replace state.json with a directory (EISDIR -> readFailed: true)
    const sf = stateFilePath(root);
    renameSync(sf, `${sf}.kept`);
    mkdirSync(sf);

    clock.advance(1_000);
    await waitUntil(() => errors.some((l) => l.includes('Could not read state file')), 5_000, 'unreadable state poll');
    await sleep(60); // ~6 more polls while unreadable: must NOT start
    expect(copiesOf(root, 'intake')).toHaveLength(1);

    // Restore state.json -> next poll restarts intake
    rmdirSync(sf);
    renameSync(`${sf}.kept`, sf);
    const second = await waitForCopy(root, 'intake', 2);
    expect(isPidAlive(second)).toBe(true);

    abort.abort();
    expect(await up).toBe(0);
  });

  it('shows restarting in af status only while af up lives, else stopped (restart interrupted), and bare restart ignores it', async () => {
    const root = checkout();
    writeFileSync(
      join(root, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, services: { web: { enabled: false }, intake: { enabled: true }, watcher: { enabled: true } } }),
      'utf8',
    );
    writePart(root, 'intake', { failTimes: 0 });
    writePart(root, 'watcher', { failTimes: 0 });
    // Dead launcher + waiting intake
    writeState(root, {
      launcher: { name: 'af up', pid: 999_999_991, startedAt: '2026-01-01T00:00:00.000Z', osStart: 'dead' },
      intake: { pid: 0, startedAt: '2026-01-01T00:00:00.000Z', status: 'restarting', nextRestartAt: '2099-01-01T00:00:00.000Z' },
    });

    const row = (await runStatus({ rootDir: root, env: {}, log: () => {} })).find((r) => r.name === 'intake');
    expect(row?.state).toBe('stopped');
    expect(row?.detail).toContain('restart interrupted');

    // Bare af restart treats interrupted waiting intake as inactive -> starts full manifest (intake + watcher)
    expect((await run(runRestart, root)).code).toBe(0);
    await waitForCopy(root, 'intake');
    await waitForCopy(root, 'watcher');
    expect(copiesOf(root, 'intake')).toHaveLength(1);
    expect(copiesOf(root, 'watcher')).toHaveLength(1);
    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
  });

  it('stays up with healthy parts when tryLock throws once during a restart', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    writePart(root, 'watcher', { failTimes: 0 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    await waitForCopy(root, 'intake', 1);
    const watcherPid = await waitForCopy(root, 'watcher', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    let threw = false;
    mocks.lock = (r, real) => {
      if (!threw) {
        threw = true;
        throw new Error('SQLITE_IOERR');
      }
      return real(r);
    };

    clock.advance(1_000);
    const second = await waitForCopy(root, 'intake', 2);
    expect(threw).toBe(true);
    expect(isPidAlive(watcherPid)).toBe(true);
    expect(isPidAlive(second)).toBe(true);

    abort.abort();
    expect(await up).toBe(0);
  });

  it('never writes over a damaged state file when a waiting restart becomes due', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock();

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, log: () => {}, errorLog: () => {} });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    const HALF = '{ "version": 1, "processes": {';
    writeFileSync(stateFilePath(root), HALF, 'utf8');

    clock.advance(1_000);
    expect(await up).toBe(1);
    expect(copiesOf(root, 'intake')).toHaveLength(1);
    expect(() => readRuntimeState(root)).toThrow(/is not a state file of af/);
  });

  it('af stop <part> cancels a waiting part while another part keeps running under af up', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    writePart(root, 'watcher', { failTimes: 0 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    await waitForCopy(root, 'intake', 1);
    const watcherPid = await waitForCopy(root, 'watcher', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: () => {} })).toBe(0);
    await sleep(80);

    clock.advance(120_000);
    await sleep(100);
    expect(copiesOf(root, 'intake')).toHaveLength(1);
    expect(isPidAlive(watcherPid)).toBe(true);
    expect(readRuntimeState(root).processes['intake']).toBeUndefined();
    expect(readRuntimeState(root).processes['watcher']?.pid).toBe(watcherPid);

    abort.abort();
    expect(await up).toBe(0);
  });

  it('af restart <part> cancels its waiting restart and replaces it with one copy', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    writePart(root, 'watcher', { failTimes: 0 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    const firstIntake = await waitForCopy(root, 'intake', 1);
    const watcherPid = await waitForCopy(root, 'watcher', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    expect((await run(runRestart, root, 'intake')).code).toBe(0);
    const secondIntake = await waitForCopy(root, 'intake', 2);

    clock.advance(120_000);
    await sleep(100);
    expect(copiesOf(root, 'intake')).toEqual([firstIntake, secondIntake]);
    expect(isPidAlive(secondIntake)).toBe(true);
    expect(isPidAlive(watcherPid)).toBe(true);

    abort.abort();
    expect(await up).toBe(0);
    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
  });

  it('refuses a bare af restart when af up is unverified, while a named restart still works', async () => {
    const root = checkout();
    writeFileSync(
      join(root, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, services: { web: { enabled: false }, intake: { enabled: true }, watcher: { enabled: true } } }),
      'utf8',
    );
    writePart(root, 'intake', { failTimes: 0 });
    writePart(root, 'watcher', { failTimes: 0 });
    const unverifiedLauncher = stranger();
    writeState(root, {
      launcher: { name: 'af up', pid: unverifiedLauncher.pid, startedAt: '2026-01-01T00:00:00.000Z' },
    });

    const bare = await run(runRestart, root);
    expect(bare.code).toBe(1);
    expect(bare.said).toContain('bare restart is refused');
    expect(copiesOf(root, 'intake')).toEqual([]);
    expect(copiesOf(root, 'watcher')).toEqual([]);

    const named = await run(runRestart, root, 'intake');
    expect(named.code).toBe(0);
    expect(copiesOf(root, 'intake')).toHaveLength(1);
    expect(copiesOf(root, 'watcher')).toEqual([]);
    expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: () => {} })).toBe(0);
  });

  it('arms all respawned parts in one poll before polling clears so simultaneous quick exits are both tracked', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 2, exitCode: 1 });
    writePart(root, 'watcher', { failTimes: 2, exitCode: 1 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    await waitForCopy(root, 'intake', 1);
    await waitForCopy(root, 'watcher', 1);
    await waitUntil(() => {
      const p = readRuntimeState(root).processes;
      return p['intake']?.status === 'restarting' && p['watcher']?.status === 'restarting';
    });

    // Both become due in the same poll, both exit immediately on run 2
    clock.advance(1_000);
    await waitForCopy(root, 'intake', 2);
    await waitForCopy(root, 'watcher', 2);
    await waitUntil(() => {
      const p = readRuntimeState(root).processes;
      return p['intake']?.status === 'restarting' && p['intake'].restarts === 1 && p['watcher']?.status === 'restarting' && p['watcher'].restarts === 1;
    });

    // Advance 2s -> both reach run 3 and stay alive
    clock.advance(2_000);
    const i3 = await waitForCopy(root, 'intake', 3);
    const w3 = await waitForCopy(root, 'watcher', 3);
    expect(isPidAlive(i3)).toBe(true);
    expect(isPidAlive(w3)).toBe(true);

    abort.abort();
    expect(await up).toBe(0);
  });

  it('logs a persistent lock error once, drops waits after 20 consecutive failures with exit 1, and does not count busy locks', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock(undefined, 10);
    const errors: string[] = [];

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, log: () => {}, errorLog: (l) => errors.push(l) });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    // First: 25 busy locks (null) must NOT count as failures
    let busyCount = 0;
    let throwCount = 0;
    let phase: 'busy' | 'throw' = 'busy';
    mocks.lock = () => {
      if (phase === 'busy') {
        busyCount++;
        return null;
      }
      throwCount++;
      throw new Error('SQLITE_IOERR');
    };
    clock.advance(1_000);
    await waitUntil(() => busyCount >= 25, 5_000, '25 busy polls');
    phase = 'throw';

    expect(await up).toBe(1);
    // 20 poll tries + 1 cleanup forget(launcher) attempt in finally
    expect(throwCount).toBe(21);
    const lockErrLines = errors.filter((l) => l.includes('Could not lock checkout'));
    expect(lockErrLines).toHaveLength(2);
    expect(lockErrLines[0]).toContain('SQLITE_IOERR');
    expect(lockErrLines[1]).toContain('20 times');
  });

  it('restarts a part that dies while another command holds the lock across multiple polls', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 0, exitCode: 1 });
    const clock = createFakeClock(undefined, 20);
    const abort = new AbortController();

    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);

    // Hold the checkout lock across multiple poll ticks while intake dies
    let busyPolls = 0;
    let holdLock = true;
    mocks.lock = (r, real) => {
      if (holdLock) {
        busyPolls++;
        return null;
      }
      return real(r);
    };

    writeFileSync(join(root, 'intake.config.json.crash'), 'boom\n', 'utf8');
    await waitUntil(() => busyPolls >= 3, 5_000, 'at least 3 busy polls while lock is held');
    expect(busyPolls).toBeLessThan(100); // must poll on timer, never spin recursively

    // Release lock -> af up records restarting, then restarts intake when due
    holdLock = false;
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');
    clock.advance(1_000);
    const second = await waitForCopy(root, 'intake', 2);
    expect(isPidAlive(second)).toBe(true);

    abort.abort();
    expect(await up).toBe(0);
  });

  it('keeps retrying silently past 20 poll errors while another part lives, and restarts once readable again', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    writePart(root, 'watcher', { failTimes: 0 });
    const clock = createFakeClock(undefined, 10);
    const abort = new AbortController();
    const errors: string[] = [];

    const up = runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: (l) => errors.push(l) });

    await waitForCopy(root, 'intake', 1);
    const watcherPid = await waitForCopy(root, 'watcher', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    let failCount = 0;
    let failing = true;
    mocks.lock = (r, real) => {
      if (failing) {
        failCount++;
        throw new Error('SQLITE_IOERR');
      }
      return real(r);
    };

    clock.advance(1_000);
    await waitUntil(() => failCount >= 25, 5_000, '25 failed polls while watcher lives');
    expect(errors.filter((l) => l.includes('Could not lock checkout'))).toHaveLength(1);
    expect(isPidAlive(watcherPid)).toBe(true);

    failing = false;
    const second = await waitForCopy(root, 'intake', 2);
    expect(isPidAlive(second)).toBe(true);

    abort.abort();
    expect(await up).toBe(0);
  });
});
