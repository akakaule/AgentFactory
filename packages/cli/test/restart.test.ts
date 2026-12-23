import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runRestart, runStatus, runStop, runUp } from '../src/commands/lifecycle.js';
import { sleep } from '../src/runtime.js';
import { isPidAlive, readRuntimeState, stateFilePath } from '../src/state.js';
import {
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
  MAX_RAPID_RESTARTS,
  PartRestartTracker,
  STABLE_MS,
  type RestartClock,
} from '../src/supervisor.js';
import { checkout, cleanUp, copiesOf, failStateWrites, run, waitForCopy } from './checkout.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Runs `af up` in its own Node process, optionally with a frozen clock so waiting restarts never fire on their own. */
function spawnUp(root: string, only: string[], frozenClock = false): Promise<{ code: number; said: string }> {
  const lifecycle = pathToFileURL(resolve(REPO_ROOT, 'packages/cli/src/commands/lifecycle.ts')).href;
  const clockExpr = frozenClock
    ? '{ now: () => 1_700_000_000_000, setTimeout: () => 1, clearTimeout: () => {} }'
    : 'undefined';
  const script = `const { runUp } = await import(${JSON.stringify(lifecycle)});
const code = await runUp({ rootDir: ${JSON.stringify(root)}, only: ${JSON.stringify(only)}, noBuild: true, env: {}, clock: ${clockExpr}, log: console.log, errorLog: console.log });
process.exit(code);`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let said = '';
  child.stdout.on('data', (chunk) => (said += String(chunk)));
  return new Promise((done) => child.on('close', (code) => done({ code: code ?? -1, said })));
}

type Starts = Map<number, string | null>;
type Read = (pids: readonly number[]) => Starts;
const system = vi.hoisted(() => ({
  read: undefined as ((pids: readonly number[], real: Read) => Starts) | undefined,
}));

vi.mock('../src/processStart.js', async (original) => {
  const real = await original<typeof import('../src/processStart.js')>();
  return {
    ...real,
    readStartTimes: (pids: readonly number[]) =>
      system.read ? system.read(pids, real.readStartTimes) : real.readStartTimes(pids),
  };
});

afterEach(async () => {
  system.read = undefined;
  await cleanUp();
});

interface FakeClock extends RestartClock {
  advance(ms: number): void;
  pendingCount(): number;
}

function createFakeClock(startMs = Date.parse('2026-12-23T12:00:00.000Z')): FakeClock {
  let current = startMs;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();

  return {
    now: () => current,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { due: current + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      const target = current + ms;
      while (true) {
        let earliestId: number | undefined;
        let earliestDue = Infinity;
        for (const [id, entry] of timers) {
          if (entry.due <= target && entry.due < earliestDue) {
            earliestDue = entry.due;
            earliestId = id;
          }
        }
        if (earliestId === undefined) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        current = entry.due;
        entry.fn();
      }
      current = target;
    },
    pendingCount: () => timers.size,
  };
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

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000, label = 'condition'): Promise<void> {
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

    const final = tracker.recordExit(tracker.startedAtMs + 500);
    expect(final).toEqual({ action: 'give_up', restarts: 10 });
  });

  it('resets backoff to 1s after a healthy run of at least 60s while keeping total restart count', () => {
    const tracker = new PartRestartTracker(0);
    const d1 = tracker.recordExit(1_000);
    expect(d1).toEqual({ action: 'restart', delayMs: 1_000, attempt: 1 });
    tracker.recordStart(2_000);

    const d2 = tracker.recordExit(3_000);
    expect(d2).toEqual({ action: 'restart', delayMs: 2_000, attempt: 2 });
    tracker.recordStart(5_000);

    // Run stays healthy for STABLE_MS (60s)
    const d3 = tracker.recordExit(5_000 + STABLE_MS);
    expect(d3).toEqual({ action: 'restart', delayMs: 1_000, attempt: 3 });
    tracker.recordStart(5_000 + STABLE_MS + 1_000);
    expect(tracker.restarts).toBe(3);
  });
});

describe('af up restarts a part that dies', { timeout: 60_000 }, () => {
  it('restarts a part that exits unexpectedly, updates PID/osStart, and reports restarts in af status', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock();
    const abort = new AbortController();
    const lines: string[] = [];

    const up = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      clock,
      signal: abort.signal,
      log: (l) => lines.push(l),
      errorLog: (l) => lines.push(l),
    });

    const first = await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting', 10_000, 'restarting state');

    // Status while waiting shows restarting
    const waitingRow = (await runStatus({ rootDir: root, env: {}, log: () => {} })).find((r) => r.name === 'intake');
    expect(waitingRow?.state).toBe('restarting');
    expect(waitingRow?.pid).toBeNull();

    // Advance fake clock 1s -> respawns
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

  it('treats an unrequested exit 0 as an exit to restart', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 0 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      clock,
      signal: abort.signal,
      log: () => {},
      errorLog: () => {},
    });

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

    const up = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      clock,
      log: (l) => lines.push(l),
      errorLog: (l) => lines.push(l),
    });

    const expectedDelays = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000];
    for (let i = 0; i < expectedDelays.length; i++) {
      await waitForCopy(root, 'intake', i + 1);
      await waitUntil(
        () =>
          readRuntimeState(root).processes['intake']?.status === 'restarting' &&
          clock.pendingCount() === 1,
        10_000,
        `waiting state before restart #${i + 1}`,
      );
      const before = copiesOf(root, 'intake').length;
      // Just before delay expires, nothing has spawned yet
      clock.advance(expectedDelays[i]! - 1);
      expect(copiesOf(root, 'intake').length).toBe(before);
      clock.advance(1);
    }

    // 11th run starts and exits -> gives up
    await waitForCopy(root, 'intake', 11);
    expect(await up).toBe(1);
    expect(copiesOf(root, 'intake')).toHaveLength(11);

    const gaveUpLines = lines.filter((l) => l.includes('gave up'));
    expect(gaveUpLines).toHaveLength(1);
    expect(gaveUpLines[0]).toContain('10');
    expect(gaveUpLines[0]).toContain('intake.log');

    // given_up stays in state.json after af up exits; launcher is removed
    const state = readRuntimeState(root);
    expect(state.launcher).toBeUndefined();
    expect(state.processes['intake']?.status).toBe('given_up');
    expect(state.processes['intake']?.restarts).toBe(10);

    // af status shows given up
    const statusLines: string[] = [];
    const rows = await runStatus({ rootDir: root, env: {}, log: (l) => statusLines.push(l) });
    const row = rows.find((r) => r.name === 'intake');
    expect(row?.state).toBe('given_up');
    expect(row?.pid).toBeNull();
    expect(row?.detail).toContain('10');
    expect(statusLines.join('\n')).toContain('given up');

    // Next start clears given_up and starts cleanly
    writePart(root, 'intake', { failTimes: 0 });
    const abort2 = new AbortController();
    const up2 = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      clock,
      signal: abort2.signal,
      log: () => {},
      errorLog: () => {},
    });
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

    const up = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      clock,
      signal: abort.signal,
      log: () => {},
      errorLog: () => {},
    });

    // Crash 1 -> wait 1s -> run 2
    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting' && clock.pendingCount() === 1);
    clock.advance(1_000);

    // Crash 2 -> wait 2s -> run 3 (stays alive)
    await waitForCopy(root, 'intake', 2);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting' && clock.pendingCount() === 1);
    clock.advance(2_000);
    await waitForCopy(root, 'intake', 3);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'running');

    // Part runs well for 60s, then crashes
    clock.advance(STABLE_MS);
    writeFileSync(join(root, 'intake.config.json.crash'), 'boom\n', 'utf8');
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting' && clock.pendingCount() === 1);

    // Should wait 1s (not 4s)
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

    const up = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      clock,
      signal: abort.signal,
      log: () => {},
      errorLog: () => {},
    });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting' && clock.pendingCount() === 1);

    abort.abort();
    expect(await up).toBe(0);
    expect(clock.pendingCount()).toBe(0);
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
    // Enable both intake and watcher in manifest
    writeFileSync(
      join(root, 'agentfactory.json'),
      JSON.stringify({
        version: 1,
        port: 1,
        services: { web: { enabled: false }, intake: { enabled: true }, watcher: { enabled: true } },
      }),
      'utf8',
    );
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    writePart(root, 'watcher', { failTimes: 0 });

    const up = spawnUp(root, ['intake'], true);
    const first = await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

    // Bare af restart (no --only) should restart ONLY intake, NOT watcher
    expect((await run(runRestart, root)).code).toBe(0);
    const second = await waitForCopy(root, 'intake', 2);
    expect((await up).code).toBe(0);

    expect(copiesOf(root, 'intake')).toEqual([first, second]);
    expect(copiesOf(root, 'watcher')).toEqual([]);
    expect(isPidAlive(second)).toBe(true);
    expect(readRuntimeState(root).processes['intake']?.pid).toBe(second);

    // Clean up detached restarted intake
    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
  });

  it('af stop whose state write fails says so, does not signal the part, and exits 1', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 0 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      clock,
      signal: abort.signal,
      log: () => {},
      errorLog: () => {},
    });

    const pid = await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);
    failStateWrites(root);

    const errors: string[] = [];
    const code = await runStop({ rootDir: root, log: () => {}, errorLog: (l) => errors.push(l) });

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('state.json');
    expect(isPidAlive(pid)).toBe(true);
    expect(readRuntimeState(root).processes['intake']?.pid).toBe(pid);

    // Allow cleanup
    rmSync(join(root, `.agentfactory/state.json.${process.pid}.tmp`), { recursive: true, force: true });
    abort.abort();
    expect(await up).toBe(0);
  });

  it('does not retry a child killed in a startAndRecord rollback during restart', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock();
    const lines: string[] = [];

    const up = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      clock,
      log: (l) => lines.push(l),
      errorLog: (l) => lines.push(l),
    });

    const first = await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting' && clock.pendingCount() === 1);

    // Next readStartTimes (on respawn) fails -> startAndRecord rolls back and kills the child
    system.read = (pids, real) => {
      if (pids.includes(process.pid)) return real(pids);
      throw new Error('WMI did not answer');
    };

    clock.advance(1_000);
    expect(await up).toBe(0);
    expect(copiesOf(root, 'intake')).toHaveLength(2);
    const second = copiesOf(root, 'intake')[1]!;
    expect(second).not.toBe(first);
    expect(isPidAlive(second)).toBe(false);
    expect(lines.join('\n')).toContain('WMI did not answer');
    expect(clock.pendingCount()).toBe(0);
  });

  it('never writes over a damaged state file when a waiting restart becomes due', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    const clock = createFakeClock();

    const up = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      clock,
      log: () => {},
      errorLog: () => {},
    });

    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting' && clock.pendingCount() === 1);

    const HALF = '{ "version": 1, "processes": {';
    writeFileSync(stateFilePath(root), HALF, 'utf8');

    clock.advance(1_000);
    expect(await up).toBe(0);
    expect(copiesOf(root, 'intake')).toHaveLength(1);
    expect(readRuntimeState).toBeDefined();
    expect(() => readRuntimeState(root)).toThrow(/is not a state file of af/);
  });

  it('af stop <part> cancels a waiting part while another part keeps running under af up', async () => {
    const root = checkout();
    writePart(root, 'intake', { failTimes: 1, exitCode: 1 });
    writePart(root, 'watcher', { failTimes: 0 });
    const clock = createFakeClock();
    const abort = new AbortController();

    const up = runUp({
      rootDir: root,
      only: ['intake', 'watcher'],
      noBuild: true,
      env: {},
      clock,
      signal: abort.signal,
      log: () => {},
      errorLog: () => {},
    });

    await waitForCopy(root, 'intake', 1);
    const watcherPid = await waitForCopy(root, 'watcher', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting' && clock.pendingCount() === 1);

    expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: () => {} })).toBe(0);
    await waitUntil(() => clock.pendingCount() === 0, 5_000, 'intake restart cancelled');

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

    const up = runUp({
      rootDir: root,
      only: ['intake', 'watcher'],
      noBuild: true,
      env: {},
      clock,
      signal: abort.signal,
      log: () => {},
      errorLog: () => {},
    });

    const firstIntake = await waitForCopy(root, 'intake', 1);
    const watcherPid = await waitForCopy(root, 'watcher', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting' && clock.pendingCount() === 1);

    expect((await run(runRestart, root, 'intake')).code).toBe(0);
    const secondIntake = await waitForCopy(root, 'intake', 2);
    await waitUntil(() => clock.pendingCount() === 0, 5_000, 'waiting restart cancelled by af restart');

    clock.advance(120_000);
    await sleep(100);
    expect(copiesOf(root, 'intake')).toEqual([firstIntake, secondIntake]);
    expect(isPidAlive(secondIntake)).toBe(true);
    expect(isPidAlive(watcherPid)).toBe(true);

    abort.abort();
    expect(await up).toBe(0);
    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
  });
});
