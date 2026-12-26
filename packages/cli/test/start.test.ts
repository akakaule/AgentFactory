import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_READY_TIMEOUT_MS,
  describeStartedPart,
  runLogs,
  runRestart,
  runStart,
  runStatus,
  runStop,
  runUp,
} from '../src/commands/lifecycle.js';
import { tryLock, type CheckoutLock } from '../src/lock.js';
import { sleep, terminatePid } from '../src/runtime.js';
import { isPidAlive, judge, readRuntimeState, serviceLogPath, stateFilePath } from '../src/state.js';
import { checkout, cleanUp, copiesOf, startOf, stillRuns, stranger, waitForCopy, writeState, type Outcome } from './checkout.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const mocks = vi.hoisted(() => ({
  build: undefined as ((rootDir: string, env?: NodeJS.ProcessEnv) => Promise<void>) | undefined,
  terminate: undefined as ((args: Parameters<typeof import('../src/runtime.js').terminatePid>, real: typeof import('../src/runtime.js').terminatePid) => Promise<boolean>) | undefined,
  afterHealth: undefined as (() => void) | undefined,
  readStartTimes: undefined as ((pids: readonly number[], real: typeof import('../src/processStart.js').readStartTimes) => Map<number, string | null>) | undefined,
  lock: undefined as ((rootDir: string, real: (r: string) => CheckoutLock | null) => CheckoutLock | null) | undefined,
}));

vi.mock('../src/runtime.js', async (original) => {
  const real = await original<typeof import('../src/runtime.js')>();
  return {
    ...real,
    runBuild: (rootDir: string, env?: NodeJS.ProcessEnv) =>
      mocks.build ? mocks.build(rootDir, env) : real.runBuild(rootDir, env),
    terminatePid: (...args: Parameters<typeof real.terminatePid>) =>
      mocks.terminate ? mocks.terminate(args, real.terminatePid) : real.terminatePid(...args),
    waitForBoardHealth: async (...args: Parameters<typeof real.waitForBoardHealth>) => {
      const res = await real.waitForBoardHealth(...args);
      mocks.afterHealth?.();
      return res;
    },
  };
});

vi.mock('../src/processStart.js', async (original) => {
  const real = await original<typeof import('../src/processStart.js')>();
  return {
    ...real,
    readStartTimes: (pids: readonly number[]) =>
      mocks.readStartTimes ? mocks.readStartTimes(pids, real.readStartTimes) : real.readStartTimes(pids),
  };
});

vi.mock('../src/lock.js', async (original) => {
  const real = await original<typeof import('../src/lock.js')>();
  return {
    ...real,
    tryLock: (rootDir: string) => (mocks.lock ? mocks.lock(rootDir, real.tryLock) : real.tryLock(rootDir)),
  };
});

const startedRoots: string[] = [];

afterEach(async () => {
  mocks.build = undefined;
  mocks.terminate = undefined;
  mocks.afterHealth = undefined;
  mocks.readStartTimes = undefined;
  mocks.lock = undefined;
  for (const root of startedRoots.splice(0)) {
    await runStop({ rootDir: root, log: () => {}, errorLog: () => {} }).catch(() => {});
    // Belt-and-suspenders cleanup for any fixture launcher/part left behind (never touches this vitest process)
    try {
      const st = readRuntimeState(root);
      const entries = [...(st.launcher ? [st.launcher] : []), ...Object.values(st.processes)].filter(
        (e) => e.pid > 0 && e.pid !== process.pid,
      );
      for (const found of judge(entries)) {
        if (found.verdict === 'ours') {
          await terminatePid(found.entry.pid, 2000, () => judge([found.entry])[0]?.verdict === 'ours');
        }
      }
    } catch {
      // ignore unreadable/removed state
    }
  }
  await cleanUp();
}, 30_000);

function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => done(port));
    });
    server.on('error', reject);
  });
}

function writeCrashablePart(root: string, name: 'intake' | 'watcher', banner?: string): void {
  const say = banner ? `console.log(${JSON.stringify(banner)});\n` : '';
  const script = `import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
const cfg = process.argv[2];
appendFileSync(cfg + '.pids', process.pid + '\\n');
${say}setInterval(() => {
  if (!existsSync(cfg)) process.exit(0);
  if (existsSync(cfg + '.crash')) {
    try { unlinkSync(cfg + '.crash'); } catch {}
    process.exit(1);
  }
}, 30);
`;
  writeFileSync(join(root, `packages/${name}/dist/index.js`), script, 'utf8');
}

function writeFakeBoard(root: string, mode: 'healthy' | 'unhealthy' | 'crash'): void {
  const script =
    mode === 'crash'
      ? `console.error('FATAL_BOARD_BOOT_ERROR');\nprocess.exit(1);\n`
      : `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
appendFileSync(join(process.cwd(), 'web.config.json.pids'), process.pid + '\\n');
writeFileSync(join(process.cwd(), 'web.env.json'), JSON.stringify({
  port: process.env.PORT,
  db: process.env.AGENTFACTORY_DB,
  auth: process.env.AUTH_MODE,
}), 'utf8');
const ok = ${mode === 'healthy'};
createServer((_req, res) => {
  res.statusCode = ok ? 200 : 503;
  res.end(JSON.stringify({ ok }));
}).listen(Number(process.env.PORT), '127.0.0.1');
setInterval(() => { if (!existsSync(join(process.cwd(), 'web.config.json'))) process.exit(0); }, 50);
`;
  writeFileSync(join(root, 'packages/web/server/dist/index.js'), script, 'utf8');
}

async function waitUntil(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function inOwnProcess(command: 'runStart' | 'runStop' | 'runRestart', root: string, only: string[] = ['intake'], port?: number): Promise<Outcome> {
  const lifecycle = pathToFileURL(resolve(REPO_ROOT, 'packages/cli/src/commands/lifecycle.ts')).href;
  const portField = port !== undefined ? `, port: ${port}` : '';
  const args =
    command === 'runStop'
      ? `{ rootDir: ${JSON.stringify(root)}, log: console.log, errorLog: console.log }`
      : `{ rootDir: ${JSON.stringify(root)}, only: ${JSON.stringify(only)}${portField}, noBuild: true, env: {}, log: console.log, errorLog: console.log }`;
  const script = `const { ${command} } = await import(${JSON.stringify(lifecycle)});
process.exit(await ${command}(${args}));`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let said = '';
  child.stdout.on('data', (chunk) => (said += String(chunk)));
  return new Promise((done) => child.on('close', (code) => done({ code: code ?? -1, said })));
}

describe('af start supervises parts via a detached background af up', { timeout: 60_000 }, () => {
  it('restarts a part started by af start when it dies and stops all on af stop', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');

    const code = await runStart({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      log: () => {},
      errorLog: () => {},
    });
    expect(code).toBe(0);

    const stateAfterStart = readRuntimeState(root);
    const launcher = stateAfterStart.launcher;
    expect(launcher?.name).toBe('af up');
    expect(launcher?.background).toBe(true);
    expect(launcher?.ready).toBe(true);
    expect(launcher?.osStart).toBeTruthy();
    expect(isPidAlive(launcher!.pid)).toBe(true);

    const first = await waitForCopy(root, 'intake', 1);
    expect(stateAfterStart.processes['intake']?.pid).toBe(first);
    expect(stateAfterStart.processes['intake']?.foreground).toBe(true);

    writeFileSync(join(root, 'intake.config.json.crash'), 'boom\n', 'utf8');
    await waitUntil(() => !isPidAlive(first), 5_000, 'first intake exit');

    await waitUntil(() => copiesOf(root, 'intake').length >= 2, 5_000, 'restarted intake copy');
    const second = copiesOf(root, 'intake')[1]!;
    expect(second).not.toBe(first);
    await waitUntil(() => {
      const entry = readRuntimeState(root).processes['intake'];
      return entry?.pid === second && Boolean(entry.osStart);
    }, 5_000, 'restarted PID and osStart recorded');
    expect(isPidAlive(second)).toBe(true);
    // Wait until af up releases the checkout lock after recording the restarted part
    await waitUntil(() => {
      const l = tryLock(root);
      l?.release();
      return l !== null;
    }, 5_000, 'checkout lock released');

    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(isPidAlive(second)).toBe(false);
    expect(isPidAlive(launcher!.pid)).toBe(false);
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
  });

  it('writes launcher output to .agentfactory/logs/launcher.log, keeps part logs separate, and exposes it in af logs', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake', 'INTAKE_ONLY_OUTPUT_MARKER');

    expect(
      await runStart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} }),
    ).toBe(0);
    await waitForCopy(root, 'intake', 1);

    const launcherLog = join(root, '.agentfactory', 'logs', 'launcher.log');
    const intakeLog = serviceLogPath(root, 'intake');
    expect(existsSync(launcherLog)).toBe(true);
    await waitUntil(
      () => existsSync(intakeLog) && readFileSync(intakeLog, 'utf8').includes('INTAKE_ONLY_OUTPUT_MARKER'),
      5_000,
      'intake log line',
    );
    expect(readFileSync(launcherLog, 'utf8')).not.toContain('INTAKE_ONLY_OUTPUT_MARKER');

    const launcherLines: string[] = [];
    expect(
      await runLogs({ rootDir: root, service: 'launcher', lines: 50, log: (l) => launcherLines.push(l) }),
    ).toBe(0);
    expect(launcherLines.join('\n')).toContain('AgentFactory');

    const allLines: string[] = [];
    expect(await runLogs({ rootDir: root, lines: 50, log: (l) => allLines.push(l) })).toBe(0);
    expect(allLines.join('\n')).toContain('[launcher');
    expect(allLines.join('\n')).toContain('INTAKE_ONLY_OUTPUT_MARKER');
  });

  it('reports background launcher, foreground launcher, and old unmanaged parts in af status', async () => {
    // 1. Background launcher
    const bgRoot = checkout();
    startedRoots.push(bgRoot);
    writeCrashablePart(bgRoot, 'intake');
    expect(await runStart({ rootDir: bgRoot, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    const bgLauncher = readRuntimeState(bgRoot).launcher!;

    const bgText: string[] = [];
    const bgJson: string[] = [];
    const bgRows = await runStatus({ rootDir: bgRoot, env: {}, log: (l) => bgText.push(l) });
    await runStatus({ rootDir: bgRoot, env: {}, json: true, log: (l) => bgJson.push(l) });
    expect(bgRows.find((r) => r.name === 'intake')?.mode).toBe('dist');
    expect(bgText.join('\n')).toMatch(/background/i);
    expect(bgText.join('\n')).toContain(String(bgLauncher.pid));
    const parsedBg = JSON.parse(bgJson.join('\n')) as { launcher?: { state?: string; pid?: number; background?: boolean; ready?: boolean } };
    expect(parsedBg.launcher?.state).toBe('running');
    expect(parsedBg.launcher?.pid).toBe(bgLauncher.pid);
    expect(parsedBg.launcher?.background).toBe(true);
    expect(parsedBg.launcher?.ready).toBe(true);

    // 2. Foreground launcher
    const fgRoot = checkout();
    startedRoots.push(fgRoot);
    writeCrashablePart(fgRoot, 'intake');
    const abort = new AbortController();
    const up = runUp({ rootDir: fgRoot, only: ['intake'], noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      await waitForCopy(fgRoot, 'intake', 1);
      await waitUntil(() => readRuntimeState(fgRoot).processes['intake']?.osStart !== undefined, 5_000, 'fg intake recorded');

      const fgText: string[] = [];
      const fgRows = await runStatus({ rootDir: fgRoot, env: {}, log: (l) => fgText.push(l) });
      expect(fgRows.find((r) => r.name === 'intake')?.mode).toBe('dist (fg)');
      expect(fgText.join('\n')).toMatch(/foreground/i);
      expect(fgText.join('\n')).toContain(String(process.pid));
    } finally {
      abort.abort();
      expect(await up).toBe(0);
    }

    // 3. Old unmanaged part (no launcher) and a given_up part after a background launcher exited itself
    const oldRoot = checkout();
    startedRoots.push(oldRoot);
    const oldPart = stranger();
    writeState(oldRoot, { intake: { pid: oldPart.pid, startedAt: new Date().toISOString(), osStart: startOf(oldPart.pid) } });
    const oldText: string[] = [];
    const oldRows = await runStatus({ rootDir: oldRoot, env: {}, log: (l) => oldText.push(l) });
    expect(oldRows.find((r) => r.name === 'intake')?.state).toBe('running');
    expect(oldText.join('\n')).not.toMatch(/running in background/i);
    expect(await runStop({ rootDir: oldRoot, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(isPidAlive(oldPart.pid)).toBe(false);

    // Part with foreground:true left as given_up after its launcher exited must NOT display '(fg)'
    writeState(oldRoot, {
      intake: { pid: 0, startedAt: new Date().toISOString(), foreground: true, status: 'given_up', restarts: 10, lastExit: 'code 1' },
    });
    const givenUpRows = await runStatus({ rootDir: oldRoot, env: {}, log: () => {} });
    expect(givenUpRows.find((r) => r.name === 'intake')?.state).toBe('given_up');
    expect(givenUpRows.find((r) => r.name === 'intake')?.mode).toBe('dist');
  });

  it('af stop <part> keeps the background launcher running for remaining parts, while whole af stop ends a lingering background launcher (never unverified)', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');
    writeCrashablePart(root, 'watcher');
    expect(
      await runStart({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} }),
    ).toBe(0);
    const launcherPid = readRuntimeState(root).launcher!.pid;
    const intakePid = await waitForCopy(root, 'intake', 1);
    const watcherPid = await waitForCopy(root, 'watcher', 1);

    expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: () => {} })).toBe(0);
    expect(isPidAlive(intakePid)).toBe(false);
    expect(isPidAlive(watcherPid)).toBe(true);
    expect(isPidAlive(launcherPid)).toBe(true);

    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(isPidAlive(watcherPid)).toBe(false);
    expect(isPidAlive(launcherPid)).toBe(false);

    // Lingering verified background launcher with no parts is ended by whole af stop
    const lingerRoot = checkout();
    startedRoots.push(lingerRoot);
    const lingering = stranger();
    writeState(lingerRoot, {
      launcher: {
        name: 'af up',
        pid: lingering.pid,
        startedAt: new Date().toISOString(),
        osStart: startOf(lingering.pid),
        background: true,
      },
    });
    expect(await runStop({ rootDir: lingerRoot, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(isPidAlive(lingering.pid)).toBe(false);
    expect(readRuntimeState(lingerRoot)).toEqual({ version: 1, processes: {} });

    // Unverified background launcher (no osStart) is NEVER ended
    const unverifiedRoot = checkout();
    startedRoots.push(unverifiedRoot);
    const unverified = stranger();
    writeState(unverifiedRoot, {
      launcher: {
        name: 'af up',
        pid: unverified.pid,
        startedAt: new Date().toISOString(),
        background: true,
      },
    });
    const errors: string[] = [];
    expect(await runStop({ rootDir: unverifiedRoot, log: () => {}, errorLog: (l) => errors.push(l) })).toBe(1);
    expect(errors.join('\n')).toContain('not verified');
    expect(await stillRuns(unverified)).toBe(true);
    expect(readRuntimeState(unverifiedRoot).launcher?.pid).toBe(unverified.pid);
  });

  it('bare af restart replaces a background launcher (keeping running and waiting selection), upgrades old parts, and refuses a foreground af up', async () => {
    // 1. Background launcher with one active part (manifest enables both intake and watcher)
    const bgRoot = checkout();
    startedRoots.push(bgRoot);
    writeFileSync(
      join(bgRoot, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, services: { web: { enabled: false }, intake: { enabled: true }, watcher: { enabled: true } } }),
      'utf8',
    );
    writeCrashablePart(bgRoot, 'intake');
    writeCrashablePart(bgRoot, 'watcher');

    expect(await runStart({ rootDir: bgRoot, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    const firstLauncher = readRuntimeState(bgRoot).launcher!.pid;
    const firstIntake = await waitForCopy(bgRoot, 'intake', 1);

    expect(await runRestart({ rootDir: bgRoot, noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    const secondLauncher = readRuntimeState(bgRoot).launcher!;
    const secondIntake = await waitForCopy(bgRoot, 'intake', 2);

    expect(isPidAlive(firstLauncher)).toBe(false);
    expect(isPidAlive(firstIntake)).toBe(false);
    expect(secondLauncher.pid).not.toBe(firstLauncher);
    expect(secondLauncher.background).toBe(true);
    expect(secondLauncher.ready).toBe(true);
    expect(isPidAlive(secondLauncher.pid)).toBe(true);
    expect(isPidAlive(secondIntake)).toBe(true);
    expect(copiesOf(bgRoot, 'watcher')).toEqual([]);

    // 2. Background launcher with a waiting (restarting) part keeps only that part
    const waitRoot = checkout();
    startedRoots.push(waitRoot);
    writeFileSync(
      join(waitRoot, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, services: { web: { enabled: false }, intake: { enabled: true }, watcher: { enabled: true } } }),
      'utf8',
    );
    writeCrashablePart(waitRoot, 'intake');
    writeCrashablePart(waitRoot, 'watcher');
    const bgStandIn = stranger();
    writeState(waitRoot, {
      launcher: {
        name: 'af up',
        pid: bgStandIn.pid,
        startedAt: new Date().toISOString(),
        osStart: startOf(bgStandIn.pid),
        background: true,
      },
      intake: { pid: 0, startedAt: new Date().toISOString(), status: 'restarting', nextRestartAt: '2099-01-01T00:00:00.000Z' },
    });

    expect(await runRestart({ rootDir: waitRoot, noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(isPidAlive(bgStandIn.pid)).toBe(false);
    const waitedIntake = await waitForCopy(waitRoot, 'intake', 1);
    expect(isPidAlive(waitedIntake)).toBe(true);
    expect(copiesOf(waitRoot, 'watcher')).toEqual([]);
    expect(readRuntimeState(waitRoot).launcher?.background).toBe(true);

    // 3. Old unmanaged part (no launcher) upgrades into a supervised background launcher
    const oldRoot = checkout();
    startedRoots.push(oldRoot);
    writeFileSync(
      join(oldRoot, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, services: { web: { enabled: false }, intake: { enabled: true }, watcher: { enabled: true } } }),
      'utf8',
    );
    writeCrashablePart(oldRoot, 'intake');
    writeCrashablePart(oldRoot, 'watcher');
    const oldProc = stranger();
    writeState(oldRoot, { intake: { pid: oldProc.pid, startedAt: new Date().toISOString(), osStart: startOf(oldProc.pid) } });

    expect(await runRestart({ rootDir: oldRoot, noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(isPidAlive(oldProc.pid)).toBe(false);
    const upgradedIntake = await waitForCopy(oldRoot, 'intake', 1);
    expect(isPidAlive(upgradedIntake)).toBe(true);
    expect(copiesOf(oldRoot, 'watcher')).toEqual([]);
    expect(readRuntimeState(oldRoot).launcher?.background).toBe(true);

    // 4. Foreground af up refuses bare af restart before stopping anything
    const fgRoot = checkout();
    startedRoots.push(fgRoot);
    writeCrashablePart(fgRoot, 'intake');
    const abort = new AbortController();
    const up = runUp({ rootDir: fgRoot, only: ['intake'], noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const fgIntake = await waitForCopy(fgRoot, 'intake', 1);
      await waitUntil(() => readRuntimeState(fgRoot).processes['intake']?.osStart !== undefined, 5_000, 'fg intake recorded');

      const fgErrors: string[] = [];
      const fgCode = await runRestart({ rootDir: fgRoot, noBuild: true, env: {}, log: (l) => fgErrors.push(l), errorLog: (l) => fgErrors.push(l) });
      expect(fgCode).toBe(1);
      expect(fgErrors.join('\n')).toMatch(/foreground/i);
      expect(fgErrors.join('\n')).toContain('Ctrl+C');
      expect(isPidAlive(fgIntake)).toBe(true);
      expect(copiesOf(fgRoot, 'intake')).toEqual([fgIntake]);
    } finally {
      abort.abort();
      expect(await up).toBe(0);
    }
  });

  it('forwards --skip, --port, --db, and --auth to the detached background af up', async () => {
    const port = await freePort();
    const root = checkout(port);
    startedRoots.push(root);
    writeFileSync(
      join(root, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, services: { web: { enabled: true }, intake: { enabled: true }, watcher: { enabled: true } } }),
      'utf8',
    );
    writeFakeBoard(root, 'healthy');
    writeCrashablePart(root, 'intake');
    writeCrashablePart(root, 'watcher');
    const customDb = join(root, 'custom.db');

    expect(
      await runStart({
        rootDir: root,
        skip: ['watcher'],
        port,
        db: customDb,
        authMode: 'token',
        noBuild: true,
        env: {},
        log: () => {},
        errorLog: () => {},
      }),
    ).toBe(0);

    const webEnv = JSON.parse(readFileSync(join(root, 'web.env.json'), 'utf8')) as { port: string; db: string; auth: string };
    expect(webEnv).toEqual({ port: String(port), db: customDb, auth: 'token' });
    await waitForCopy(root, 'intake');
    expect(copiesOf(root, 'intake')).toHaveLength(1);
    expect(copiesOf(root, 'watcher')).toEqual([]);
  });

  it('two concurrent af start processes start one stack and give one clear refusal', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');

    const both = await Promise.all([inOwnProcess('runStart', root), inOwnProcess('runStart', root)]);

    expect(both.map(({ code }) => code).sort()).toEqual([0, 1]);
    expect(both.find(({ code }) => code === 1)?.said).toMatch(/Another af command is at work|Already running in/);
    const intakePid = await waitForCopy(root, 'intake');
    expect(copiesOf(root, 'intake')).toEqual([intakePid]);
    const state = readRuntimeState(root);
    expect(state.launcher?.background).toBe(true);
    expect(isPidAlive(state.launcher!.pid)).toBe(true);
    expect(isPidAlive(intakePid)).toBe(true);
  });

  it('fails cleanly with launcher log tail and leaves nothing running when startup fails', async () => {
    // 1. Port already occupied by a non-board server
    const occupiedPort = await freePort();
    const blocker = createServer();
    await new Promise<void>((done) => blocker.listen(occupiedPort, '127.0.0.1', done));
    try {
      const root = checkout(occupiedPort);
      startedRoots.push(root);
      writeFakeBoard(root, 'healthy');
      const errors: string[] = [];
      const code = await runStart({
        rootDir: root,
        only: ['web'],
        port: occupiedPort,
        noBuild: true,
        env: {},
        log: () => {},
        errorLog: (l) => errors.push(l),
      });
      expect(code).toBe(1);
      expect(errors.join('\n')).toContain(`Port ${occupiedPort} is already in use`);
      expect(errors.join('\n')).toContain('The background launcher ended before it was ready.');
      expect(errors.join('\n')).not.toContain('another command');
      expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
    } finally {
      blocker.close();
    }

    // 2. Web crashes immediately during startup
    const crashPort = await freePort();
    const crashRoot = checkout(crashPort);
    startedRoots.push(crashRoot);
    writeFakeBoard(crashRoot, 'crash');
    const crashErrors: string[] = [];
    const crashCode = await runStart({
      rootDir: crashRoot,
      only: ['web'],
      port: crashPort,
      noBuild: true,
      env: {},
      log: () => {},
      errorLog: (l) => crashErrors.push(l),
    });
    expect(crashCode).toBe(1);
    expect(crashErrors.join('\n')).toMatch(/failed to become healthy|exited before becoming ready/i);
    expect(crashErrors.join('\n')).toContain('The background launcher ended before it was ready.');
    expect(crashErrors.join('\n')).not.toContain('another command');
    expect(readRuntimeState(crashRoot)).toEqual({ version: 1, processes: {} });
  });

  it('stops the spawned launcher and half-started parts if af start is aborted while waiting', async () => {
    const port = await freePort();
    const root = checkout(port);
    startedRoots.push(root);
    writeFakeBoard(root, 'unhealthy');

    const abort = new AbortController();
    const errors: string[] = [];
    const startPromise = runStart({
      rootDir: root,
      only: ['web'],
      port,
      noBuild: true,
      env: {},
      signal: abort.signal,
      log: () => {},
      errorLog: (l) => errors.push(l),
    });

    const webPid = await waitForCopy(root, 'web', 1);
    const launcherPid = readRuntimeState(root).launcher?.pid;
    expect(launcherPid).toBeGreaterThan(0);

    abort.abort();
    expect(await startPromise).toBe(1);
    expect(isPidAlive(webPid)).toBe(false);
    expect(isPidAlive(launcherPid!)).toBe(false);
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
  });

  it('a real stop in between wins when held right at the lock handoff, and af up --background rejects mismatched osStart', async () => {
    // 1. Real stop in between: hold the real lock when runStart releases it so af stop runs before the spawned child gets it
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');

    let heldLock: CheckoutLock | null = null;
    let handedToStop = false;
    let lockCalls = 0;
    mocks.lock = (r, real) => {
      lockCalls++;
      if (lockCalls === 1) {
        const realLock = real(r);
        if (!realLock) return null;
        return { release: () => { heldLock = realLock; } };
      }
      if (!handedToStop && heldLock) {
        handedToStop = true;
        return heldLock;
      }
      return real(r);
    };

    const startOut: string[] = [];
    const startErrors: string[] = [];
    const startPromise = runStart({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      log: (l) => startOut.push(l),
      errorLog: (l) => startErrors.push(l),
    });

    await waitUntil(() => heldLock !== null, 10_000, 'start reached lock handoff');
    const recorded = readRuntimeState(root).launcher;
    expect(recorded?.background).toBe(true);
    expect(recorded?.ready).toBe(false);
    expect(isPidAlive(recorded!.pid)).toBe(true);

    // Whole stop runs right in the handoff window and ends the spawned child before it can acquire the lock
    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(handedToStop).toBe(true);
    expect(await startPromise).toBe(1);
    expect(startErrors.join('\n')).toContain('The background launcher ended before it was ready.');
    expect(startErrors.join('\n')).not.toMatch(/timed out|another command/i);
    expect(startOut.join('\n')).not.toContain('Manage with:');
    expect(isPidAlive(recorded!.pid)).toBe(false);
    expect(copiesOf(root, 'intake')).toEqual([]);
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });

    // 2. Same PID recorded, but different osStart (compares PID + osStart, never startedAt)
    mocks.lock = undefined;
    const mismatchRoot = checkout();
    startedRoots.push(mismatchRoot);
    writeCrashablePart(mismatchRoot, 'intake');
    writeState(mismatchRoot, {
      launcher: {
        name: 'af up',
        pid: process.pid,
        startedAt: new Date().toISOString(),
        osStart: 'not-my-os-start',
        background: true,
        ready: false,
      },
    });
    const abort2 = new AbortController();
    const guard2 = setTimeout(() => abort2.abort(), 3_000);
    let code2: number;
    try {
      code2 = await runUp({
        rootDir: mismatchRoot,
        only: ['intake'],
        background: true,
        noBuild: true,
        env: {},
        signal: abort2.signal,
        log: () => {},
        errorLog: () => {},
      });
    } finally {
      clearTimeout(guard2);
    }
    expect(abort2.signal.aborted).toBe(false);
    expect(code2).not.toBe(0);
    expect(copiesOf(mismatchRoot, 'intake')).toEqual([]);
  });

  it('unref after ready lets af start in its own process exit cleanly while the background launcher stays alive', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');

    const lifecycle = pathToFileURL(resolve(REPO_ROOT, 'packages/cli/src/commands/lifecycle.ts')).href;
    // Deliberately does NOT call process.exit() so a missing unref hangs the child process
    const script = `const { runStart } = await import(${JSON.stringify(lifecycle)});
process.exitCode = await runStart({ rootDir: ${JSON.stringify(root)}, only: ['intake'], noBuild: true, env: {}, log: console.log, errorLog: console.log });`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const code = await new Promise<number>((done) => child.on('close', (c) => done(c ?? -1)));

    expect(code).toBe(0);
    const state = readRuntimeState(root);
    expect(state.launcher?.background).toBe(true);
    expect(isPidAlive(state.launcher!.pid)).toBe(true);
    expect(isPidAlive(state.processes['intake']!.pid)).toBe(true);
  });

  it('failed start cleanup leaves a winning second start untouched when its own launcher already died', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');
    const port = await freePort();
    writeFakeBoard(root, 'unhealthy');

    let secondStartDone: Promise<Outcome> | undefined;
    let allowCleanupLock = false;
    let cleanupGotLock = false;
    let lockCalls = 0;
    // Call 1: initial preflight lock in runStart #1.
    // Call 2+: cleanup lock after child #1 dies — hold off #1 while #2 starts and wins, then verify #1 acquires the lock!
    mocks.lock = (r, real) => {
      lockCalls++;
      if (lockCalls >= 2) {
        if (!secondStartDone) {
          writeFakeBoard(root, 'healthy');
          secondStartDone = inOwnProcess('runStart', root, ['web'], port);
        }
        if (!allowCleanupLock) return null;
        const l = real(r);
        if (l) cleanupGotLock = true;
        return l;
      }
      return real(r);
    };

    const firstStart = runStart({
      rootDir: root,
      only: ['web'],
      port,
      noBuild: true,
      env: {},
      log: () => {},
      errorLog: () => {},
    });

    await waitUntil(() => readRuntimeState(root).launcher?.background === true, 10_000, 'first launcher recorded');
    const firstLauncher = readRuntimeState(root).launcher!;
    await waitForCopy(root, 'web', 1);
    const firstWeb = copiesOf(root, 'web')[0]!;

    // End first launcher (and its web child) so firstStart enters cleanup
    await terminatePid(firstLauncher.pid, 4_000, () => isPidAlive(firstLauncher.pid));
    await waitUntil(() => !isPidAlive(firstWeb), 5_000, 'first web exit');

    // Wait until #1 attempted cleanup lock (triggering #2), then wait for #2 to win before unblocking #1's lock
    await waitUntil(() => secondStartDone !== undefined, 10_000, 'second start triggered');
    const secondOutcome = await secondStartDone!;
    expect(secondOutcome.code).toBe(0);
    const secondLauncher = readRuntimeState(root).launcher!;
    const secondWeb = readRuntimeState(root).processes['web']!.pid;
    expect(secondLauncher.pid).not.toBe(firstLauncher.pid);

    // Unblock #1's cleanup lock so #1 acquires the lock and inspects state
    allowCleanupLock = true;
    expect(await firstStart).toBe(1);
    expect(cleanupGotLock).toBe(true);

    // Second launcher and its web part MUST still be running and recorded
    expect(isPidAlive(secondLauncher.pid)).toBe(true);
    expect(isPidAlive(secondWeb)).toBe(true);
    expect(readRuntimeState(root).launcher?.pid).toBe(secondLauncher.pid);
    expect(readRuntimeState(root).processes['web']?.pid).toBe(secondWeb);
  });

  it('failed start cleanup leaves a part started meanwhile by named af restart untouched', async () => {
    const port = await freePort();
    const root = checkout(port);
    startedRoots.push(root);
    writeFakeBoard(root, 'unhealthy');
    writeCrashablePart(root, 'intake');

    let namedRestartDone: Promise<Outcome> | undefined;
    let allowCleanupLock = false;
    let cleanupGotLock = false;
    let lockCalls = 0;
    mocks.lock = (r, real) => {
      lockCalls++;
      if (lockCalls >= 2) {
        if (!namedRestartDone) namedRestartDone = inOwnProcess('runRestart', root, ['intake']);
        if (!allowCleanupLock) return null;
        const l = real(r);
        if (l) cleanupGotLock = true;
        return l;
      }
      return real(r);
    };

    const firstStart = runStart({
      rootDir: root,
      only: ['web'],
      port,
      noBuild: true,
      env: {},
      log: () => {},
      errorLog: () => {},
    });

    await waitUntil(() => readRuntimeState(root).launcher?.background === true, 10_000, 'first launcher recorded');
    const firstLauncher = readRuntimeState(root).launcher!;
    await waitForCopy(root, 'web', 1);
    const firstWeb = copiesOf(root, 'web')[0]!;

    await terminatePid(firstLauncher.pid, 4_000, () => isPidAlive(firstLauncher.pid));
    await waitUntil(() => !isPidAlive(firstWeb), 5_000, 'first web exit');

    await waitUntil(() => namedRestartDone !== undefined, 10_000, 'named restart triggered');
    expect((await namedRestartDone!).code).toBe(0);
    const intakePid = await waitForCopy(root, 'intake', 1);
    const midState = readRuntimeState(root);
    expect(midState.launcher?.background).toBe(true);
    expect(midState.launcher?.pid).not.toBe(firstLauncher.pid);
    expect(midState.processes['intake']?.foreground).toBe(true);

    allowCleanupLock = true;
    expect(await firstStart).toBe(1);
    expect(cleanupGotLock).toBe(true);

    // New launcher and intake started by named restart stay alive and recorded
    expect(readRuntimeState(root).launcher?.pid).toBe(midState.launcher!.pid);
    expect(isPidAlive(midState.launcher!.pid)).toBe(true);
    expect(isPidAlive(intakePid)).toBe(true);
    expect(readRuntimeState(root).processes['intake']?.pid).toBe(intakePid);
  });

  it('aborting while board /health response is in flight never starts supervisors and awaits the same shutdown', async () => {
    const port = await freePort();
    const root = checkout(port);
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');
    const hitFile = join(root, 'health.hit');
    const goFile = join(root, 'health.go');
    writeFileSync(
      join(root, 'packages/web/server/dist/index.js'),
      `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
appendFileSync(join(process.cwd(), 'web.config.json.pids'), process.pid + '\\n');
createServer((_req, res) => {
  if (!existsSync(${JSON.stringify(hitFile)})) writeFileSync(${JSON.stringify(hitFile)}, '1\\n');
  const wait = setInterval(() => {
    if (existsSync(${JSON.stringify(goFile)})) {
      clearInterval(wait);
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    }
  }, 10);
}).listen(Number(process.env.PORT), '127.0.0.1');
setInterval(() => { if (!existsSync(join(process.cwd(), 'web.config.json'))) process.exit(0); }, 50);
`,
      'utf8',
    );

    // Hold terminatePid so stopAll('abort') is still in flight when /health answers 200 after the abort
    let terminateEntered = false;
    let healthProcessed = false;
    let releaseTerminate!: () => void;
    const terminateGate = new Promise<void>((r) => { releaseTerminate = r; });
    mocks.afterHealth = () => { healthProcessed = true; };
    mocks.terminate = async (args, real) => {
      terminateEntered = true;
      await terminateGate;
      return real(...args);
    };

    const abort = new AbortController();
    let upSettled = false;
    const up = runUp({
      rootDir: root,
      only: ['web', 'intake'],
      port,
      noBuild: true,
      env: {},
      signal: abort.signal,
      log: () => {},
      errorLog: () => {},
    }).finally(() => { upSettled = true; });
    try {
      const webPid = await waitForCopy(root, 'web', 1);
      await waitUntil(() => existsSync(hitFile), 5_000, '/health request in flight');
      // Abort first -> stopAll('abort') enters and blocks on terminatePid
      abort.abort();
      await waitUntil(() => terminateEntered, 5_000, 'terminatePid entered');
      // Now let /health answer 200 AFTER the abort while terminatePid is still held, and wait until waitForBoardHealth processes it
      writeFileSync(goFile, '1\n');
      await waitUntil(() => healthProcessed, 5_000, 'health answer processed');
      await new Promise<void>((r) => setImmediate(r));
      // runUp MUST still be waiting for the shared shutdown promise, and intake MUST NOT have spawned
      expect(upSettled).toBe(false);
      expect(copiesOf(root, 'intake')).toEqual([]);

      releaseTerminate();
      expect(await up).toBe(0);
      expect(copiesOf(root, 'intake')).toEqual([]);
      expect(isPidAlive(webPid)).toBe(false);
      expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
    } finally {
      releaseTerminate();
      abort.abort();
      await up.catch(() => {});
    }
  });

  it('bare af restart stops a live process marked stopping as part of its whole stop and restarts only active parts', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeFileSync(
      join(root, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, services: { web: { enabled: false }, intake: { enabled: true }, watcher: { enabled: true } } }),
      'utf8',
    );
    writeCrashablePart(root, 'intake');
    writeCrashablePart(root, 'watcher');

    const bgLauncher = stranger();
    const liveStoppingIntake = stranger();
    const liveWatcher = stranger();
    mkdirSync(join(root, '.agentfactory'), { recursive: true });
    writeFileSync(
      stateFilePath(root),
      JSON.stringify({
        version: 1,
        launcher: { name: 'af up', pid: bgLauncher.pid, startedAt: new Date().toISOString(), osStart: startOf(bgLauncher.pid), background: true, ready: true },
        processes: {
          intake: { name: 'intake', pid: liveStoppingIntake.pid, mode: 'dist', startedAt: new Date().toISOString(), osStart: startOf(liveStoppingIntake.pid), logFile: serviceLogPath(root, 'intake'), status: 'stopping' },
          watcher: { name: 'watcher', pid: liveWatcher.pid, mode: 'dist', startedAt: new Date().toISOString(), osStart: startOf(liveWatcher.pid), logFile: serviceLogPath(root, 'watcher'), status: 'running' },
        },
      }),
      'utf8',
    );

    expect(await runRestart({ rootDir: root, noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(isPidAlive(liveStoppingIntake.pid)).toBe(false);
    expect(isPidAlive(liveWatcher.pid)).toBe(false);
    expect(isPidAlive(bgLauncher.pid)).toBe(false);
    const newWatcher = await waitForCopy(root, 'watcher', 1);
    expect(isPidAlive(newWatcher)).toBe(true);
    expect(copiesOf(root, 'intake')).toEqual([]);
    expect(readRuntimeState(root).launcher?.background).toBe(true);
    expect(readRuntimeState(root).launcher?.ready).toBe(true);
  });

  it('refuses named stop and named restart when a starting background launcher is unverified, and status never claims ready early', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');

    // 1. Verified starting launcher without ready:true must report ready:false (never ready:true)
    const verifiedStarting = stranger();
    writeState(root, {
      launcher: {
        name: 'af up',
        pid: verifiedStarting.pid,
        startedAt: new Date().toISOString(),
        osStart: startOf(verifiedStarting.pid),
        background: true,
      },
    });
    const statusText: string[] = [];
    const statusJson: string[] = [];
    await runStatus({ rootDir: root, env: {}, log: (l) => statusText.push(l) });
    await runStatus({ rootDir: root, env: {}, json: true, log: (l) => statusJson.push(l) });
    expect(statusText.join('\n')).toContain('starting');
    const parsed = JSON.parse(statusJson.join('\n')) as { launcher?: { ready?: boolean } };
    expect(parsed.launcher?.ready).toBe(false);

    // 2. Unverified starting launcher (no osStart) refuses named stop and named restart
    const unverifiedStarting = stranger();
    writeState(root, {
      launcher: {
        name: 'af up',
        pid: unverifiedStarting.pid,
        startedAt: new Date().toISOString(),
        background: true,
        ready: false,
      },
    });

    const stopErrors: string[] = [];
    expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: (l) => stopErrors.push(l) })).toBe(1);
    expect(stopErrors.join('\n')).toMatch(/not verified|still starting/i);
    expect(await stillRuns(unverifiedStarting)).toBe(true);

    const restartErrors: string[] = [];
    expect(
      await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => restartErrors.push(l) }),
    ).toBe(1);
    expect(restartErrors.join('\n')).toMatch(/not verified|still starting/i);
    expect(await stillRuns(unverifiedStarting)).toBe(true);
    expect(copiesOf(root, 'intake')).toEqual([]);
  });

  it('start summary truthfully reports live, dead, restarting, given up, and stopped parts, and reports replaced launcher without timing out', async () => {
    const base = { name: 'intake' as const, mode: 'dist' as const, startedAt: '2026-01-01T00:00:00.000Z', logFile: 'i.log' };
    expect(describeStartedPart('intake', { ...base, pid: 1234, status: 'running' }, 8787, 'ours')).toContain('started');
    expect(describeStartedPart('intake', { ...base, pid: 1234, status: 'running' }, 8787, 'ours')).toContain('PID 1234');
    const unverifiedLine = describeStartedPart('intake', { ...base, pid: 1234, status: 'running' }, 8787, 'unverified');
    expect(unverifiedLine).toContain('started');
    expect(unverifiedLine).toContain('PID 1234, start time not verified');
    expect(unverifiedLine).not.toContain('exited');
    const diedLine = describeStartedPart('intake', { ...base, pid: 1234, status: 'running' }, 8787, 'gone');
    expect(diedLine).toContain('exited; af up restarts it');
    expect(diedLine).not.toContain('started');
    expect(diedLine).not.toContain('PID 1234');
    const restartingLine = describeStartedPart('intake', { ...base, pid: 0, status: 'restarting' }, 8787);
    expect(restartingLine).toContain('restarting');
    expect(restartingLine).not.toContain('started');
    expect(restartingLine).not.toContain('PID 0');
    const givenUpLine = describeStartedPart('intake', { ...base, pid: 0, status: 'given_up' }, 8787);
    expect(givenUpLine).toContain('given up');
    expect(givenUpLine).not.toContain('started');
    const stoppedLine = describeStartedPart('intake', undefined, 8787);
    expect(stoppedLine).toContain('stopped');
    expect(stoppedLine).not.toContain('started');

    // When recorded launcher is replaced by another while child still lives, say replaced (never timed out)
    const port = await freePort();
    const root = checkout(port);
    startedRoots.push(root);
    writeFakeBoard(root, 'unhealthy');

    const out: string[] = [];
    const errors: string[] = [];
    const startPromise = runStart({
      rootDir: root,
      only: ['web'],
      port,
      noBuild: true,
      env: {},
      log: (l) => out.push(l),
      errorLog: (l) => errors.push(l),
    });

    await waitForCopy(root, 'web', 1);
    await waitUntil(() => readRuntimeState(root).processes['web']?.osStart !== undefined, 5_000, 'web osStart recorded');
    const firstLauncher = readRuntimeState(root).launcher!;
    expect(isPidAlive(firstLauncher.pid)).toBe(true);
    // Replace recorded launcher with another while firstLauncher is still alive
    const replacement = stranger();
    writeState(root, {
      launcher: {
        name: 'af up',
        pid: replacement.pid,
        startedAt: new Date().toISOString(),
        osStart: startOf(replacement.pid),
        background: true,
        ready: true,
      },
    });

    expect(await startPromise).toBe(1);
    expect(errors.join('\n')).toContain('replaced by another command');
    expect(errors.join('\n')).not.toMatch(/timed out/i);
    expect(out.join('\n')).not.toContain('Manage with:');
    expect(isPidAlive(firstLauncher.pid)).toBe(false);
    expect(isPidAlive(replacement.pid)).toBe(true);
  });

  it('keeps the live stack and exits 0 when start-time lookup fails once ready is set', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');

    let reads = 0;
    mocks.readStartTimes = (pids, real) => {
      reads++;
      if (reads === 1) return real(pids); // initial recording of spawned launcher
      throw new Error('WMI did not answer'); // fails during ready summary judge()
    };

    const out: string[] = [];
    const errors: string[] = [];
    const code = await runStart({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      log: (l) => out.push(l),
      errorLog: (l) => errors.push(l),
    });

    expect(code).toBe(0);
    expect(reads).toBe(2);
    expect(errors).toEqual([]);
    const intakePid = await waitForCopy(root, 'intake', 1);
    expect(out.join('\n')).toContain(`PID ${intakePid}, start time not verified`);
    expect(out.join('\n')).not.toContain('exited');
    const state = readRuntimeState(root);
    expect(isPidAlive(state.launcher!.pid)).toBe(true);
    expect(isPidAlive(intakePid)).toBe(true);
  });

  it('never ends a ready launcher when the summary lock is busy: prints see af status and exits 0', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');

    let lockCalls = 0;
    mocks.lock = (r, real) => {
      lockCalls++;
      return lockCalls === 1 ? real(r) : null; // preflight gets lock; summary lock stays busy
    };

    const out: string[] = [];
    const errors: string[] = [];
    const code = await runStart({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      readyTimeoutMs: 10_000,
      env: {},
      log: (l) => out.push(l),
      errorLog: (l) => errors.push(l),
    });

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    const state = readRuntimeState(root);
    expect(out.join('\n')).toContain(`running in background (PID ${state.launcher!.pid}); see af status`);
    const intakePid = await waitForCopy(root, 'intake', 1);
    expect(isPidAlive(state.launcher!.pid)).toBe(true);
    expect(isPidAlive(intakePid)).toBe(true);
  });

  it('omits Board URL in the start footer when the web entry is no longer running in the fresh state', async () => {
    const port = await freePort();
    const root = checkout(port);
    startedRoots.push(root);
    writeFakeBoard(root, 'healthy');
    writeCrashablePart(root, 'intake');

    let granted = 0;
    let forcedBusy = false;
    mocks.lock = (r, real) => {
      if (granted === 1 && !forcedBusy) {
        forcedBusy = true;
        return null; // cover the retry when ready:true lands before the launcher releases the lock
      }
      const l = real(r);
      if (l && ++granted === 2) {
        // Right before af start reads the fresh state for its summary, mark web as stopped/gone
        const cur = readRuntimeState(r);
        if (cur.processes['web']) {
          cur.processes['web'] = { ...cur.processes['web'], pid: 0, osStart: undefined, status: 'restarting' };
          writeFileSync(stateFilePath(r), JSON.stringify(cur, null, 2), 'utf8');
        }
      }
      return l;
    };

    const out: string[] = [];
    const code = await runStart({
      rootDir: root,
      only: ['web', 'intake'],
      port,
      noBuild: true,
      env: {},
      log: (l) => out.push(l),
      errorLog: () => {},
    });

    expect(code).toBe(0);
    expect(out.join('\n')).toContain('restarting');
    expect(out.join('\n')).not.toContain('Board URL:');
  });

  it('bare af restart preserves dist mode via --no-dev even when agentfactory.json now sets dev: true', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeFileSync(
      join(root, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, dev: false, services: { web: { enabled: false }, intake: { enabled: true } } }),
      'utf8',
    );
    writeCrashablePart(root, 'intake');

    expect(
      await runStart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} }),
    ).toBe(0);
    await waitForCopy(root, 'intake', 1);
    expect(readRuntimeState(root).processes['intake']?.mode).toBe('dist');

    // Flip manifest to dev: true; bare restart must keep the running stack's dist mode (dev: false)
    writeFileSync(
      join(root, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, dev: true, services: { web: { enabled: false }, intake: { enabled: true } } }),
      'utf8',
    );

    expect(
      await runRestart({ rootDir: root, noBuild: true, env: {}, log: () => {}, errorLog: () => {} }),
    ).toBe(0);
    await waitForCopy(root, 'intake', 2);
    expect(readRuntimeState(root).processes['intake']?.mode).toBe('dist');
  });

  it('refuses named stop and named restart while a background launcher is starting (not ready), while whole stop ends it at once', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');
    const startingLauncher = stranger();
    writeState(root, {
      launcher: {
        name: 'af up',
        pid: startingLauncher.pid,
        startedAt: new Date().toISOString(),
        osStart: startOf(startingLauncher.pid),
        background: true,
      },
    });

    const stopErrors: string[] = [];
    expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: (l) => stopErrors.push(l) })).toBe(1);
    expect(stopErrors.join('\n')).toMatch(/still starting|not ready/i);
    expect(isPidAlive(startingLauncher.pid)).toBe(true);

    const restartErrors: string[] = [];
    expect(
      await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => restartErrors.push(l) }),
    ).toBe(1);
    expect(restartErrors.join('\n')).toMatch(/still starting|not ready/i);
    expect(isPidAlive(startingLauncher.pid)).toBe(true);
    expect(copiesOf(root, 'intake')).toEqual([]);

    // Whole stop ends the starting background launcher immediately (no 5s wait)
    const t0 = Date.now();
    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(Date.now() - t0).toBeLessThan(4_000);
    expect(isPidAlive(startingLauncher.pid)).toBe(false);
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
  });

  it('defaults readiness wait to 60s and runs --build once in af start (never again in the child)', async () => {
    expect(DEFAULT_READY_TIMEOUT_MS).toBe(60_000);

    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');

    let buildCalls = 0;
    mocks.build = async () => {
      buildCalls++;
    };

    expect(
      await runStart({ rootDir: root, only: ['intake'], build: true, env: {}, log: () => {}, errorLog: () => {} }),
    ).toBe(0);
    expect(buildCalls).toBe(1);
    const launcherLog = readFileSync(join(root, '.agentfactory', 'logs', 'launcher.log'), 'utf8');
    expect(launcherLog).not.toContain('Building workspace');
  });

  it('bare af restart --build stops the old background launcher, builds in between, then starts a new one', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');

    expect(
      await runStart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} }),
    ).toBe(0);
    const firstLauncher = readRuntimeState(root).launcher!.pid;
    const firstIntake = await waitForCopy(root, 'intake', 1);

    let launcherAliveDuringBuild: boolean | undefined;
    let intakeAliveDuringBuild: boolean | undefined;
    mocks.build = async () => {
      launcherAliveDuringBuild = isPidAlive(firstLauncher);
      intakeAliveDuringBuild = isPidAlive(firstIntake);
    };

    expect(
      await runRestart({ rootDir: root, build: true, env: {}, log: () => {}, errorLog: () => {} }),
    ).toBe(0);

    expect(launcherAliveDuringBuild).toBe(false);
    expect(intakeAliveDuringBuild).toBe(false);
    const secondLauncher = readRuntimeState(root).launcher!;
    expect(secondLauncher.background).toBe(true);
    expect(secondLauncher.pid).not.toBe(firstLauncher);
    expect(isPidAlive(secondLauncher.pid)).toBe(true);
    await waitForCopy(root, 'intake', 2);
    expect(copiesOf(root, 'intake')).toHaveLength(2);
  });

  it('bounds the readiness wait and excludes build time from it', async () => {
    const port = await freePort();
    const root = checkout(port);
    startedRoots.push(root);
    writeFakeBoard(root, 'unhealthy');

    let buildCompletedAt = 0;
    mocks.build = async () => {
      await sleep(350);
      buildCompletedAt = Date.now();
    };

    const errors: string[] = [];
    const code = await runStart({
      rootDir: root,
      only: ['web'],
      port,
      build: true,
      readyTimeoutMs: 250,
      env: {},
      log: () => {},
      errorLog: (l) => errors.push(l),
    });

    expect(code).toBe(1);
    expect(buildCompletedAt).toBeGreaterThan(0);
    // Timeout happened AFTER the 350ms build completed + ~250ms wait, proving build time did not count against the 250ms budget
    expect(Date.now() - buildCompletedAt).toBeGreaterThanOrEqual(200);
    expect(errors.join('\n')).toMatch(/timed out/i);
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
  });

  it('does not claim running in background when the launcher dies during the post-ready busy-lock wait', async () => {
    const root = checkout();
    startedRoots.push(root);
    writeCrashablePart(root, 'intake');

    let granted = 0;
    let killed = false;
    mocks.lock = (r, real) => {
      if (granted === 0) {
        const l = real(r);
        if (l) granted++;
        return l;
      }
      // Busy during post-ready summary wait; kill the launcher while start waits the 2s
      if (!killed) {
        killed = true;
        const pid = readRuntimeState(r).launcher?.pid;
        if (pid) try { process.kill(pid); } catch { /* ignore */ }
      }
      return null;
    };

    const out: string[] = [];
    const errs: string[] = [];
    const code = await runStart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: (l) => out.push(l), errorLog: (l) => errs.push(l) });

    expect(code).toBe(1);
    expect(out.join('\n')).not.toContain('running in background');
    expect(errs.join('\n')).toContain('ended before it was ready');
  });

  it('in dev mode omits Board URL in start footer when web-client is not running', async () => {
    const port = await freePort();
    const root = checkout(port);
    startedRoots.push(root);
    mkdirSync(join(root, 'node_modules/tsx/dist'), { recursive: true });
    writeFileSync(join(root, 'node_modules/tsx/dist/cli.mjs'), `import { pathToFileURL } from 'node:url';\nawait import(pathToFileURL(process.argv[2]).href);\n`, 'utf8');
    mkdirSync(join(root, 'node_modules/vite/bin'), { recursive: true });
    writeFileSync(join(root, 'node_modules/vite/bin/vite.js'), `process.exit(1);\n`, 'utf8');
    mkdirSync(join(root, 'packages/web/server'), { recursive: true });
    writeFileSync(
      join(root, 'packages/web/server/index.ts'),
      `import { createServer } from 'node:http';
createServer((_req, res) => { res.statusCode = 200; res.end(JSON.stringify({ ok: true })); }).listen(Number(process.env.PORT), '127.0.0.1');
setInterval(() => {}, 1000);
`,
      'utf8',
    );

    // Hold the summary lock until the fake Vite client has actually exited (avoids racing summary vs exit)
    let granted = 0;
    mocks.lock = (r, real) => {
      if (granted >= 1) {
        const wc = readRuntimeState(r).processes['web-client'];
        if (wc && wc.pid > 0 && isPidAlive(wc.pid)) return null;
      }
      const l = real(r);
      if (l) granted++;
      return l;
    };

    const out: string[] = [];
    const code = await runStart({ rootDir: root, only: ['web'], dev: true, port, noBuild: true, env: {}, log: (l) => out.push(l), errorLog: () => {} });

    expect(code).toBe(0);
    expect(out.join('\n')).not.toContain('Board URL:');
  });
});
