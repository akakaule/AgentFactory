import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runRestart, runStart, runStop, runUp } from '../src/commands/lifecycle.js';
import { tryLock, type CheckoutLock } from '../src/lock.js';
import { sleep, terminatePid } from '../src/runtime.js';
import { isPidAlive, judge, readRuntimeState, stateFilePath, writeRuntimeState } from '../src/state.js';
import type { RestartClock } from '../src/supervisor.js';
import type { RestartRequest } from '../src/types.js';
import { checkout, cleanUp, copiesOf, failStateWrites, startOf, stranger, waitForCopy, writeState } from './checkout.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function spawnUp(root: string, only: string[]): Promise<{ code: number; said: string }> {
  const lifecycle = pathToFileURL(resolve(REPO_ROOT, 'packages/cli/src/commands/lifecycle.ts')).href;
  const script = `const { runUp } = await import(${JSON.stringify(lifecycle)});
process.exitCode = await runUp({ rootDir: ${JSON.stringify(root)}, only: ${JSON.stringify(only)}, noBuild: true, env: {}, log: console.log, errorLog: console.log });`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (c) => (said += String(c)));
  return new Promise((done) => child.on('close', (code) => done({ code: code ?? -1, said })));
}

const mocks = vi.hoisted(() => ({
  build: undefined as ((rootDir: string, env?: NodeJS.ProcessEnv) => Promise<void>) | undefined,
  terminate: undefined as ((args: Parameters<typeof import('../src/runtime.js').terminatePid>, real: typeof import('../src/runtime.js').terminatePid) => Promise<boolean>) | undefined,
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
  mocks.readStartTimes = undefined;
  mocks.lock = undefined;
  for (const root of startedRoots.splice(0)) {
    await runStop({ rootDir: root, log: () => {}, errorLog: () => {} }).catch(() => {});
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
      // ignore
    }
  }
  await cleanUp();
}, 30_000);

function createFakeClock(startMs = Date.parse('2026-12-26T10:00:00.000Z'), pollMs?: number): RestartClock & { advance(ms: number): void } {
  let current = startMs;
  return { now: () => current, pollMs, advance(ms: number) { current += ms; } };
}

function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createNetServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => done(port));
    });
    server.on('error', reject);
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function writePart(
  root: string,
  name: 'intake' | 'watcher',
  opts: { failTimes?: number; crashMarker?: string; recordEnv?: string } = {},
): void {
  const failTimes = opts.failTimes ?? 0;
  const crashMarker = opts.crashMarker ? `console.error(${JSON.stringify(opts.crashMarker)});` : '';
  const recordEnv = opts.recordEnv
    ? `writeFileSync(join(process.cwd(), ${JSON.stringify(`${name}.env.json`)}), JSON.stringify({ cfg: process.argv[2], val: process.env[${JSON.stringify(opts.recordEnv)}] ?? null }), 'utf8');`
    : '';
  const script = `import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const cfg = process.argv[2];
const pidsFile = join(process.cwd(), ${JSON.stringify(`${name}.config.json.pids`)});
appendFileSync(pidsFile, process.pid + '\\n');
${recordEnv}
const runs = readFileSync(pidsFile, 'utf8').trim().split('\\n').length;
if (runs <= ${failTimes}) { ${crashMarker} process.exit(1); }
setInterval(() => {
  if (!existsSync(cfg)) process.exit(0);
  if (existsSync(cfg + '.crash')) {
    try { unlinkSync(cfg + '.crash'); } catch {}
    ${crashMarker}
    process.exit(1);
  }
}, 30);
`;
  writeFileSync(join(root, `packages/${name}/dist/index.js`), script, 'utf8');
}

function writeBoard(root: string, mode: 'healthy' | 'unhealthy' | 'slow-unhealthy', file = 'packages/web/server/dist/index.js'): void {
  const script = `import { appendFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
appendFileSync(join(process.cwd(), 'web.config.json.pids'), process.pid + '\\n');
${mode === 'unhealthy' ? "console.error('BOARD_HEALTH_FAIL_MARKER');" : ''}
createServer((_req, res) => {
  res.statusCode = ${mode === 'healthy' ? 200 : 503};
  res.end(JSON.stringify({ ok: ${mode === 'healthy'} }));
}).listen(Number(process.env.PORT), '127.0.0.1');
setInterval(() => { if (!existsSync(join(process.cwd(), 'web.config.json'))) process.exit(0); }, 50);
`;
  mkdirSync(join(root, file, '..'), { recursive: true });
  writeFileSync(join(root, file), script, 'utf8');
}

function writeDevShims(root: string): void {
  mkdirSync(join(root, 'node_modules/tsx/dist'), { recursive: true });
  writeFileSync(
    join(root, 'node_modules/tsx/dist/cli.mjs'),
    `import { pathToFileURL } from 'node:url';\nawait import(pathToFileURL(process.argv[2]).href);\n`,
    'utf8',
  );
  mkdirSync(join(root, 'node_modules/vite/bin'), { recursive: true });
  mkdirSync(join(root, 'packages/web'), { recursive: true });
  writeFileSync(
    join(root, 'node_modules/vite/bin/vite.js'),
    `import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
appendFileSync(join(process.cwd(), '..', '..', 'web-client.pids'), process.pid + '\\n');
setInterval(() => {}, 1000);
`,
    'utf8',
  );
}

describe('af restart <part> through the living launcher', { timeout: 60_000 }, () => {
  it('preserves RuntimeState.request in readRuntimeState and omits it when absent', () => {
    const root = checkout();
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
    const req: RestartRequest = {
      id: 'req-1',
      launcher: { pid: process.pid, startedAt: '2026-12-26T00:00:00.000Z', osStart: 's' },
      services: ['intake'],
      status: 'pending',
    };
    writeRuntimeState(root, { version: 1, processes: {}, request: req });
    expect(readRuntimeState(root).request).toEqual(req);
  });

  it('restarts and starts parts through foreground and background launchers and keeps supervising them on later crashes', async () => {
    // 1. Foreground af up
    const fgRoot = checkout();
    startedRoots.push(fgRoot);
    writePart(fgRoot, 'intake');
    writePart(fgRoot, 'watcher');
    const clock = createFakeClock(undefined, 50);
    const abort = new AbortController();
    const up = runUp({ rootDir: fgRoot, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const firstIntake = await waitForCopy(fgRoot, 'intake', 1);
      await waitUntil(() => readRuntimeState(fgRoot).processes['intake']?.osStart !== undefined);

      const fgOut: string[] = [];
      const fgErr: string[] = [];
      const code = await runRestart({ rootDir: fgRoot, only: ['intake'], noBuild: true, env: {}, log: (l) => fgOut.push(l), errorLog: (l) => fgErr.push(l) });
      expect(code).toBe(0);
      expect(fgErr).toEqual([]);
      const secondIntake = await waitForCopy(fgRoot, 'intake', 2);
      expect(secondIntake).not.toBe(firstIntake);
      expect(isPidAlive(firstIntake)).toBe(false);
      expect(isPidAlive(secondIntake)).toBe(true);
      expect(fgOut.join('\n')).toContain(`PID ${secondIntake}`);

      // Crash the restarted part -> foreground launcher MUST automatically restart it
      writeFileSync(join(fgRoot, 'intake.config.json.crash'), 'boom\n', 'utf8');
      await waitUntil(() => readRuntimeState(fgRoot).processes['intake']?.status === 'restarting');
      clock.advance(1_000);
      const thirdIntake = await waitForCopy(fgRoot, 'intake', 3);
      expect(isPidAlive(thirdIntake)).toBe(true);
    } finally {
      abort.abort();
      expect(await up).toBe(0);
    }

    // 2. Background af start: replace running intake AND start initially absent watcher
    const bgRoot = checkout();
    startedRoots.push(bgRoot);
    writePart(bgRoot, 'intake');
    writePart(bgRoot, 'watcher');
    expect(await runStart({ rootDir: bgRoot, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    const launcherPid = readRuntimeState(bgRoot).launcher!.pid;
    const firstBgIntake = await waitForCopy(bgRoot, 'intake', 1);

    expect(await runRestart({ rootDir: bgRoot, only: ['intake', 'watcher'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    const secondBgIntake = await waitForCopy(bgRoot, 'intake', 2);
    const firstBgWatcher = await waitForCopy(bgRoot, 'watcher', 1);
    expect(isPidAlive(firstBgIntake)).toBe(false);
    expect(isPidAlive(secondBgIntake)).toBe(true);
    expect(isPidAlive(firstBgWatcher)).toBe(true);
    expect(readRuntimeState(bgRoot).launcher?.pid).toBe(launcherPid);

    // Crash the newly added watcher -> background launcher supervises and restarts it
    writeFileSync(join(bgRoot, 'watcher.config.json.crash'), 'boom\n', 'utf8');
    await waitUntil(() => copiesOf(bgRoot, 'watcher').length >= 2, 10_000, 'background launcher restarts watcher');
    expect(isPidAlive(copiesOf(bgRoot, 'watcher')[1]!)).toBe(true);
  });

  it('restarts a part in backoff wait and after given_up with a fresh retry budget and no duplicate', async () => {
    const root = checkout();
    startedRoots.push(root);
    writePart(root, 'intake', { failTimes: 1 });
    writePart(root, 'watcher');
    const clock = createFakeClock(undefined, 50);
    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      await waitForCopy(root, 'intake', 1);
      await waitForCopy(root, 'watcher', 1);
      await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');

      expect(await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
      const second = await waitForCopy(root, 'intake', 2);
      expect(readRuntimeState(root).processes['intake']?.restarts).toBeUndefined();

      // Advancing clock past old backoff produces no duplicate
      clock.advance(120_000);
      await sleep(200);
      expect(copiesOf(root, 'intake')).toHaveLength(2);
      expect(isPidAlive(second)).toBe(true);

      // Drive intake to given_up (11 quick crashes)
      writePart(root, 'intake', { failTimes: 50 });
      writeFileSync(join(root, 'intake.config.json.crash'), 'boom\n', 'utf8');
      for (let i = 0; i < 10; i++) {
        await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');
        clock.advance(60_000);
        await waitForCopy(root, 'intake', 3 + i);
      }
      await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'given_up');

      // Manual restart clears given_up and starts a healthy supervised copy with fresh retry budget
      writePart(root, 'intake', { failTimes: 0 });
      expect(await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
      const recovered = copiesOf(root, 'intake').at(-1)!;
      expect(isPidAlive(recovered)).toBe(true);
      expect(readRuntimeState(root).processes['intake']?.status).toBe('running');
      expect(readRuntimeState(root).processes['intake']?.restarts).toBeUndefined();

      // Verify fresh 1s initial backoff after crash
      writeFileSync(join(root, 'intake.config.json.crash'), 'boom\n', 'utf8');
      await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');
      clock.advance(1_000);
      await waitForCopy(root, 'intake', copiesOf(root, 'intake').length + 1);
    } finally {
      abort.abort();
      expect(await up).toBe(0);
    }
  });

  it('refuses conflicting explicit flags, accepts matching flags, and reloads .env and supervisor config paths', async () => {
    const port = await freePort();
    const root = checkout(port);
    startedRoots.push(root);
    writePart(root, 'intake', { recordEnv: 'CUSTOM_FLAG' });
    writeFileSync(join(root, '.env'), 'CUSTOM_FLAG=first\n', 'utf8');
    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['intake'], port, db: './agentfactory.db', authMode: 'none', noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const firstPid = await waitForCopy(root, 'intake', 1);
      await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);
      expect(JSON.parse(readFileSync(join(root, 'intake.env.json'), 'utf8'))).toEqual({ cfg: join(root, 'intake.config.json'), val: 'first' });

      let buildCalls = 0;
      mocks.build = async () => { buildCalls++; };

      // Conflicting --port, --dev, --db, --auth are each refused before building or stopping
      for (const bad of [{ port: port + 1 }, { dev: true }, { db: './other.db' }, { authMode: 'token' as const }]) {
        const errs: string[] = [];
        const code = await runRestart({ rootDir: root, only: ['intake'], build: true, env: {}, ...bad, log: () => {}, errorLog: (l) => errs.push(l) });
        expect(code).toBe(1);
        expect(errs.join('\n')).toMatch(/differs|conflict|change stack settings/i);
      }
      expect(buildCalls).toBe(0);
      expect(isPidAlive(firstPid)).toBe(true);
      expect(copiesOf(root, 'intake')).toEqual([firstPid]);

      // Edit .env and move intake config path in agentfactory.json, then pass matching flags
      writeFileSync(join(root, '.env'), 'CUSTOM_FLAG=second\n', 'utf8');
      writeFileSync(join(root, 'alt-intake.config.json'), '{}\n', 'utf8');
      writeFileSync(
        join(root, 'agentfactory.json'),
        JSON.stringify({ version: 1, port: port + 50, dev: true, services: { web: { enabled: false }, intake: { enabled: true, config: 'alt-intake.config.json' } } }),
        'utf8',
      );

      mocks.build = undefined;
      expect(
        await runRestart({ rootDir: root, only: ['intake'], port, db: './agentfactory.db', authMode: 'none', dev: false, noBuild: true, env: {}, log: () => {}, errorLog: () => {} }),
      ).toBe(0);
      await waitForCopy(root, 'intake', 2);
      expect(JSON.parse(readFileSync(join(root, 'intake.env.json'), 'utf8'))).toEqual({ cfg: join(root, 'alt-intake.config.json'), val: 'second' });
      expect(readRuntimeState(root).processes['intake']?.configPath).toBe(join(root, 'alt-intake.config.json'));
      // Pinned launcher stack settings stay unchanged despite manifest edits
      expect(readRuntimeState(root).processes['intake']?.mode).toBe('dist');

      // Automatic retry after crash preserves the refreshed config path
      writeFileSync(join(root, 'alt-intake.config.json.crash'), 'boom\n', 'utf8');
      await waitForCopy(root, 'intake', 3);
      await waitUntil(() => readRuntimeState(root).processes['intake']?.restarts === 1);
      expect(readRuntimeState(root).processes['intake']?.configPath).toBe(join(root, 'alt-intake.config.json'));
    } finally {
      abort.abort();
      expect(await up).toBe(0);
    }
  });

  it('handles web restart (dist, dev pair, occupied external board, unhealthy server) truthfully', async () => {
    // 1. Occupied port (even by a healthy external board) is rejected
    const busyPort = await freePort();
    const external = createServer((_req, res) => { res.statusCode = 200; res.end(JSON.stringify({ ok: true })); });
    await new Promise<void>((r) => external.listen(busyPort, '127.0.0.1', r));
    try {
      const root = checkout(busyPort);
      writePart(root, 'intake');
      writeBoard(root, 'healthy');
      const abort = new AbortController();
      const up = runUp({ rootDir: root, only: ['intake'], port: busyPort, noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
      try {
        await waitForCopy(root, 'intake', 1);
        await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);
        const errs: string[] = [];
        expect(await runRestart({ rootDir: root, only: ['web'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => errs.push(l) })).toBe(1);
        expect(errs.join('\n')).toMatch(/already running|already in use/i);
        expect(readRuntimeState(root).processes['web']).toBeUndefined();
      } finally {
        abort.abort();
        expect(await up).toBe(0);
      }
    } finally {
      external.close();
    }

    // 2. Dev mode web restarts BOTH web and web-client
    const devPort = await freePort();
    const devRoot = checkout(devPort);
    writeDevShims(devRoot);
    writeBoard(devRoot, 'healthy', 'packages/web/server/index.ts');
    const abortDev = new AbortController();
    const upDev = runUp({ rootDir: devRoot, only: ['web'], dev: true, port: devPort, noBuild: true, env: {}, signal: abortDev.signal, log: () => {}, errorLog: () => {} });
    try {
      const web1 = await waitForCopy(devRoot, 'web', 1);
      await waitUntil(() => existsSync(join(devRoot, 'web-client.pids')));
      const client1 = Number(readFileSync(join(devRoot, 'web-client.pids'), 'utf8').trim().split('\n')[0]);

      const out: string[] = [];
      expect(await runRestart({ rootDir: devRoot, only: ['web'], noBuild: true, env: {}, log: (l) => out.push(l), errorLog: () => {} })).toBe(0);
      const web2 = await waitForCopy(devRoot, 'web', 2);
      const clientPids = readFileSync(join(devRoot, 'web-client.pids'), 'utf8').trim().split('\n').map(Number);
      expect(clientPids).toHaveLength(2);
      expect(isPidAlive(web1)).toBe(false);
      expect(isPidAlive(client1)).toBe(false);
      expect(isPidAlive(web2)).toBe(true);
      expect(isPidAlive(clientPids[1]!)).toBe(true);
      expect(out.join('\n')).toContain('http://localhost:5173');
    } finally {
      abortDev.abort();
      expect(await upDev).toBe(0);
    }
  });

  it('reports unhealthy replacement board with log tail and preserves failure after launcher exits', async () => {
    const badPort = await freePort();
    const badRoot = checkout(badPort);
    writeBoard(badRoot, 'healthy');
    const abortBad = new AbortController();
    const upBad = runUp({ rootDir: badRoot, only: ['web'], port: badPort, noBuild: true, env: {}, signal: abortBad.signal, log: () => {}, errorLog: () => {} });
    try {
      await waitForCopy(badRoot, 'web', 1);
      await waitUntil(() => readRuntimeState(badRoot).processes['web']?.osStart !== undefined);
      writeBoard(badRoot, 'unhealthy');
      const errs: string[] = [];
      const code = await runRestart({ rootDir: badRoot, only: ['web'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => errs.push(l) });
      expect(code).toBe(1);
      expect(errs.join('\n')).toContain('failed to become healthy');
      expect(errs.join('\n')).toContain('BOARD_HEALTH_FAIL_MARKER');
    } finally {
      abortBad.abort();
      await upBad;
    }
  });

  it('reports immediate crash as failure with log tail while launcher still supervises and retries it', async () => {
    const root = checkout();
    startedRoots.push(root);
    writePart(root, 'intake');
    const clock = createFakeClock(undefined, 50);
    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      await waitForCopy(root, 'intake', 1);
      await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);

      // Run 2 crashes immediately; run 3 stays alive once supervision retries it
      writePart(root, 'intake', { failTimes: 2, crashMarker: 'IMMEDIATE_CRASH_MARKER' });
      const errs: string[] = [];
      const code = await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => errs.push(l) });
      expect(code).toBe(1);
      expect(errs.join('\n')).toContain('exited immediately');
      expect(errs.join('\n')).toContain('IMMEDIATE_CRASH_MARKER');

      // Supervision still arms and retries it
      await waitUntil(() => readRuntimeState(root).processes['intake']?.status === 'restarting');
      clock.advance(1_000);
      const third = await waitForCopy(root, 'intake', 3);
      expect(isPidAlive(third)).toBe(true);
    } finally {
      abort.abort();
      expect(await up).toBe(0);
    }
  });

  it('refuses replacement when old child cannot be ended, keeps its entry and ownership intact', async () => {
    const root = checkout();
    startedRoots.push(root);
    writePart(root, 'intake');
    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const first = await waitForCopy(root, 'intake', 1);
      await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);

      mocks.terminate = async () => false;
      const errs: string[] = [];
      const code = await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => errs.push(l) });
      expect(code).toBe(1);
      expect(errs.join('\n')).toContain(`still alive (PID ${first})`);
      expect(copiesOf(root, 'intake')).toEqual([first]);
      expect(readRuntimeState(root).processes['intake']?.pid).toBe(first);

      // Lift block -> launcher still owns first and ends it on abort
      mocks.terminate = undefined;
      abort.abort();
      expect(await up).toBe(0);
      expect(isPidAlive(first)).toBe(false);
    } finally {
      mocks.terminate = undefined;
      abort.abort();
      await up;
    }
  });

  it('builds once in requester while parts keep running; failed build leaves everything running', async () => {
    const root = checkout();
    startedRoots.push(root);
    writePart(root, 'intake');
    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const first = await waitForCopy(root, 'intake', 1);
      await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);

      // 1. Failed build leaves intake running
      mocks.build = async () => { throw new Error('tsc failed'); };
      await expect(
        runRestart({ rootDir: root, only: ['intake'], build: true, env: {}, log: () => {}, errorLog: () => {} }),
      ).rejects.toThrow('tsc failed');
      expect(isPidAlive(first)).toBe(true);
      expect(copiesOf(root, 'intake')).toEqual([first]);

      // 2. Successful build runs once while intake stays alive, then replaces intake
      let buildCalls = 0;
      let aliveDuringBuild = false;
      mocks.build = async () => {
        buildCalls++;
        aliveDuringBuild = isPidAlive(first);
      };
      expect(await runRestart({ rootDir: root, only: ['intake'], build: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
      expect(buildCalls).toBe(1);
      expect(aliveDuringBuild).toBe(true);
      const second = await waitForCopy(root, 'intake', 2);
      expect(isPidAlive(first)).toBe(false);
      expect(isPidAlive(second)).toBe(true);
    } finally {
      abort.abort();
      expect(await up).toBe(0);
    }
  });

  it('refuses older launchers without requests support, unverified launchers, and concurrent pending requests', async () => {
    // 1. Older launcher (no requests: true)
    const oldRoot = checkout();
    const oldLauncher = stranger();
    writeState(oldRoot, {
      launcher: { name: 'af up', pid: oldLauncher.pid, startedAt: new Date().toISOString(), osStart: startOf(oldLauncher.pid), background: true, ready: true },
    });
    const oldErr: string[] = [];
    expect(await runRestart({ rootDir: oldRoot, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => oldErr.push(l) })).toBe(1);
    expect(oldErr.join('\n')).toMatch(/older build|cannot restart/i);
    expect(readRuntimeState(oldRoot).request).toBeUndefined();

    // 2. Unverified launcher
    const unvRoot = checkout();
    const unvLauncher = stranger();
    writeState(unvRoot, { launcher: { name: 'af up', pid: unvLauncher.pid, startedAt: new Date().toISOString() } });
    const unvErr: string[] = [];
    expect(await runRestart({ rootDir: unvRoot, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => unvErr.push(l) })).toBe(1);
    expect(unvErr.join('\n')).toContain('not verified');

    // 3. Pending request already exists for this launcher
    const pendRoot = checkout();
    const standIn = stranger();
    const lEntry = { name: 'af up' as const, pid: standIn.pid, startedAt: new Date().toISOString(), osStart: startOf(standIn.pid), background: true, ready: true, requests: true, mode: 'dist' as const, port: 1, dbPath: join(pendRoot, 'agentfactory.db'), authMode: 'none' as const };
    writeRuntimeState(pendRoot, {
      version: 1,
      launcher: lEntry,
      processes: {},
      request: { id: 'existing', launcher: { pid: standIn.pid, startedAt: lEntry.startedAt, osStart: lEntry.osStart }, services: ['intake'], status: 'pending' },
    });
    const pendErr: string[] = [];
    expect(await runRestart({ rootDir: pendRoot, only: ['watcher'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => pendErr.push(l) })).toBe(1);
    expect(pendErr.join('\n')).toMatch(/already pending|in progress/i);
  });

  it('handles superseded waiter, requester interrupt/timeout, launcher death, and avoids WMI while polling', async () => {
    const root = checkout();
    const standIn = stranger();
    const lEntry = { name: 'af up' as const, pid: standIn.pid, startedAt: new Date().toISOString(), osStart: startOf(standIn.pid), background: true, ready: true, requests: true, mode: 'dist' as const, port: 1, dbPath: join(root, 'agentfactory.db'), authMode: 'none' as const };
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {} });

    // 1. Timeout bounds wait and uses zero readStartTimes calls during polling
    let startTimeReads = 0;
    mocks.readStartTimes = (pids, real) => { startTimeReads++; return real(pids); };
    const timeoutErr: string[] = [];
    const timeoutCode = await runRestart({ rootDir: root, only: ['intake'], noBuild: true, readyTimeoutMs: 350, env: {}, log: () => {}, errorLog: (l) => timeoutErr.push(l) });
    expect(timeoutCode).toBe(1);
    expect(startTimeReads).toBe(1); // preflight judge only; none during poll
    expect(timeoutErr.join('\n')).toMatch(/accepted, still working|af status/i);
    mocks.readStartTimes = undefined;

    // 2. Superseded waiter exits 1
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {} });
    const supErr: string[] = [];
    const supWait = runRestart({ rootDir: root, only: ['intake'], noBuild: true, readyTimeoutMs: 5_000, env: {}, log: () => {}, errorLog: (l) => supErr.push(l) });
    await waitUntil(() => readRuntimeState(root).request?.status === 'pending');
    writeRuntimeState(root, {
      version: 1,
      launcher: lEntry,
      processes: {},
      request: { id: 'other-req', launcher: { pid: standIn.pid, startedAt: lEntry.startedAt, osStart: lEntry.osStart }, services: ['watcher'], status: 'pending' },
    });
    expect(await supWait).toBe(1);
    expect(supErr.join('\n')).toMatch(/cancelled|superseded/i);

    // 3. Requester abort after publication ends wait only and exits 1
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {} });
    const reqAbort = new AbortController();
    const abortErr: string[] = [];
    const abortWait = runRestart({ rootDir: root, only: ['intake'], noBuild: true, readyTimeoutMs: 5_000, signal: reqAbort.signal, env: {}, log: () => {}, errorLog: (l) => abortErr.push(l) });
    await waitUntil(() => readRuntimeState(root).request?.status === 'pending');
    reqAbort.abort();
    expect(await abortWait).toBe(1);
    expect(abortErr.join('\n')).toMatch(/interrupted|af status/i);
    expect(readRuntimeState(root).request?.status).toBe('pending'); // left intact for launcher

    // 4. Launcher dies before pickup -> exits 1
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {} });
    const deadErr: string[] = [];
    const deadWait = runRestart({ rootDir: root, only: ['intake'], noBuild: true, readyTimeoutMs: 5_000, env: {}, log: () => {}, errorLog: (l) => deadErr.push(l) });
    await waitUntil(() => readRuntimeState(root).request?.status === 'pending');
    standIn.kill();
    expect(await deadWait).toBe(1);
    expect(deadErr.join('\n')).toMatch(/ended before/i);

    // 5. Requester interrupted before publication writes no request and skips build
    const standIn2 = stranger();
    const lEntry2 = { ...lEntry, pid: standIn2.pid, osStart: startOf(standIn2.pid) };
    writeRuntimeState(root, { version: 1, launcher: lEntry2, processes: {} });
    let buildRan = false;
    mocks.build = async () => { buildRan = true; };
    const preAbort = new AbortController();
    preAbort.abort();
    expect(await runRestart({ rootDir: root, only: ['intake'], build: true, signal: preAbort.signal, env: {}, log: () => {}, errorLog: () => {} })).toBe(1);
    expect(buildRan).toBe(false);
    expect(readRuntimeState(root).request).toBeUndefined();
    mocks.build = undefined;

    // 6. Launcher dies during execution ('running') -> exits 1 pointing to af status
    writeRuntimeState(root, { version: 1, launcher: lEntry2, processes: {} });
    const midErr: string[] = [];
    const midWait = runRestart({ rootDir: root, only: ['intake'], noBuild: true, readyTimeoutMs: 5_000, env: {}, log: () => {}, errorLog: (l) => midErr.push(l) });
    await waitUntil(() => readRuntimeState(root).request?.status === 'pending');
    const midReq = readRuntimeState(root).request!;
    writeRuntimeState(root, { version: 1, launcher: lEntry2, processes: {}, request: { ...midReq, status: 'running' } });
    await sleep(150);
    standIn2.kill();
    expect(await midWait).toBe(1);
    expect(midErr.join('\n')).toMatch(/ended while restarting/i);
  });

  it('handles failed recording in launcher and launcher Ctrl-C during health wait cleanly', async () => {
    // 1. Failed readStartTimes recording inside launcher
    const recRoot = checkout();
    startedRoots.push(recRoot);
    writePart(recRoot, 'intake');
    writePart(recRoot, 'watcher');
    const abortRec = new AbortController();
    const upRec = runUp({ rootDir: recRoot, only: ['intake'], noBuild: true, env: {}, signal: abortRec.signal, log: () => {}, errorLog: () => {} });
    try {
      await waitForCopy(recRoot, 'intake', 1);
      await waitUntil(() => readRuntimeState(recRoot).processes['intake']?.osStart !== undefined);
      let spawnedWatcherPid = 0;
      mocks.readStartTimes = (pids, real) => {
        if (pids.length === 1 && !pids.includes(process.pid) && pids[0] !== readRuntimeState(recRoot).processes['intake']?.pid) {
          spawnedWatcherPid = pids[0]!;
          throw new Error('WMI unavailable');
        }
        return real(pids);
      };
      const errs: string[] = [];
      expect(await runRestart({ rootDir: recRoot, only: ['watcher'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => errs.push(l) })).toBe(1);
      expect(errs.join('\n')).toContain('WMI unavailable');
      expect(spawnedWatcherPid).toBeGreaterThan(0);
      expect(isPidAlive(spawnedWatcherPid)).toBe(false);
    } finally {
      mocks.readStartTimes = undefined;
      abortRec.abort();
      expect(await upRec).toBe(0);
    }

    // 2. Launcher Ctrl-C during web health wait aborts health check and stops cleanly
    const port = await freePort();
    const root = checkout(port);
    startedRoots.push(root);
    writePart(root, 'intake');
    writeBoard(root, 'unhealthy');
    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['intake'], port, noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
    await waitForCopy(root, 'intake', 1);
    await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);

    const restartPromise = runRestart({ rootDir: root, only: ['web'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} });
    const webPid = await waitForCopy(root, 'web', 1);
    abort.abort();
    expect(await up).toBe(0);
    expect(await restartPromise).toBe(1);
    expect(isPidAlive(webPid)).toBe(false);
  });

  it('requires a still-verified launcher for success even when request status is done', async () => {
    const root = checkout();
    const standIn = stranger();
    const lEntry = { name: 'af up' as const, pid: standIn.pid, startedAt: new Date().toISOString(), osStart: startOf(standIn.pid), background: true, ready: true, requests: true, mode: 'dist' as const, port: 1, dbPath: join(root, 'agentfactory.db'), authMode: 'none' as const };
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {} });

    const errs: string[] = [];
    const wait = runRestart({ rootDir: root, only: ['intake'], noBuild: true, readyTimeoutMs: 5_000, env: {}, log: () => {}, errorLog: (l) => errs.push(l) });
    await waitUntil(() => readRuntimeState(root).request?.status === 'pending');
    const req = readRuntimeState(root).request!;
    standIn.kill();
    await waitUntil(() => !isPidAlive(standIn.pid));
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {}, request: { ...req, status: 'done' } });

    expect(await wait).toBe(1);
    expect(errs.join('\n')).toMatch(/launcher ended/i);
  });

  it('checks for pending requests under the lock before exiting and exits cleanly on whole stop without deadlock', async () => {
    const root = checkout();
    writePart(root, 'intake');
    writePart(root, 'watcher');
    const clock = createFakeClock(undefined, 50);
    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const intakePid = await waitForCopy(root, 'intake', 1);
      await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);

      // Hold the checkout lock while the last child (intake) is stopped and a restart request for watcher is published
      const lock = tryLock(root);
      expect(lock).not.toBeNull();
      try {
        const cur = readRuntimeState(root);
        // Mark intake stopping so af up won't auto-restart it, then end intake so children becomes empty while lock is held
        cur.processes['intake']!.status = 'stopping';
        writeRuntimeState(root, cur);
        await terminatePid(intakePid, 4_000, () => isPidAlive(intakePid));
        delete cur.processes['intake'];
        // Give af up several poll ticks while empty & lock busy — it MUST NOT exit!
        writeRuntimeState(root, cur);
        await sleep(250);
        // Publish pending request for watcher before releasing the lock
        const req: RestartRequest = {
          id: 'last-look-req',
          launcher: { pid: cur.launcher!.pid, startedAt: cur.launcher!.startedAt, osStart: cur.launcher!.osStart },
          services: ['watcher'],
          status: 'pending',
        };
        cur.request = req;
        writeRuntimeState(root, cur);
      } finally {
        lock!.release();
      }

      // Launcher picks up the watcher request instead of exiting!
      const watcherPid = await waitForCopy(root, 'watcher', 1);
      await waitUntil(() => readRuntimeState(root).request?.status === 'done');
      expect(isPidAlive(watcherPid)).toBe(true);
    } finally {
      abort.abort();
      expect(await up).toBe(0);
    }

    // 2. Whole af stop on a foreground af up in its own process sets launcher.stopping and exits cleanly without deadlock
    const fgRoot = checkout();
    writePart(fgRoot, 'intake');
    const fgUp = spawnUp(fgRoot, ['intake']);
    const fgIntake = await waitForCopy(fgRoot, 'intake', 1);
    await waitUntil(() => readRuntimeState(fgRoot).processes['intake']?.osStart !== undefined);
    await waitUntil(() => { const l = tryLock(fgRoot); l?.release(); return l !== null; });

    let sawStopping = false;
    const stopPromise = runStop({ rootDir: fgRoot, log: () => {}, errorLog: () => {} });
    const watchStopping = (async () => {
      for (let i = 0; i < 200; i++) {
        try { if (readRuntimeState(fgRoot).launcher?.stopping) { sawStopping = true; break; } } catch { /* ignore */ }
        await sleep(20);
      }
    })();
    expect(await stopPromise).toBe(0);
    await watchStopping;
    expect((await fgUp).code).toBe(0);
    expect(sawStopping).toBe(true);
    expect(isPidAlive(fgIntake)).toBe(false);
    expect(readRuntimeState(fgRoot)).toEqual({ version: 1, processes: {} });
  });

  it('named stop cancels overlapping pending requests (even without process entries), while keeping non-overlapping ones', async () => {
    const root = checkout();
    const standIn = stranger();
    const lEntry = { name: 'af up' as const, pid: standIn.pid, startedAt: new Date().toISOString(), osStart: startOf(standIn.pid), background: true, ready: true, requests: true, mode: 'dist' as const, port: 1, dbPath: join(root, 'agentfactory.db'), authMode: 'none' as const };
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {} });

    // Start a pending restart for watcher (watcher has NO process entry in state.processes)
    const waitErr: string[] = [];
    const waiter = runRestart({ rootDir: root, only: ['watcher'], noBuild: true, readyTimeoutMs: 5_000, env: {}, log: () => {}, errorLog: (l) => waitErr.push(l) });
    await waitUntil(() => readRuntimeState(root).request?.status === 'pending');

    // Non-overlapping named stop (intake) leaves watcher's pending request intact
    expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: () => {} })).toBe(0);
    expect(readRuntimeState(root).request?.status).toBe('pending');

    // Overlapping named stop (watcher) cancels the pending request even with no watcher entry -> waiter exits 1
    const stopLog: string[] = [];
    expect(await runStop({ rootDir: root, services: ['watcher'], log: (l) => stopLog.push(l), errorLog: () => {} })).toBe(0);
    expect(readRuntimeState(root).request).toBeUndefined();
    expect(stopLog.join('\n')).toMatch(/cancelled pending restart/i);
    expect(await waiter).toBe(1);
    expect(waitErr.join('\n')).toMatch(/cancelled/i);

    // Multi-service batch ['intake', 'watcher']: named stop of 'watcher' cancels the overlapping batch
    const batchWait = runRestart({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, readyTimeoutMs: 5_000, env: {}, log: () => {}, errorLog: () => {} });
    await waitUntil(() => readRuntimeState(root).request?.status === 'pending');
    expect(await runStop({ rootDir: root, services: ['watcher'], log: () => {}, errorLog: () => {} })).toBe(0);
    expect(readRuntimeState(root).request).toBeUndefined();
    expect(await batchWait).toBe(1);
  });

  it('whole af stop and bare af restart cancel pending work', async () => {
    // 1. Whole af stop cancels pending request and ends background launcher
    const stopRoot = checkout();
    const standIn1 = stranger();
    const lEntry1 = { name: 'af up' as const, pid: standIn1.pid, startedAt: new Date().toISOString(), osStart: startOf(standIn1.pid), background: true, ready: true, requests: true, mode: 'dist' as const, port: 1, dbPath: join(stopRoot, 'agentfactory.db'), authMode: 'none' as const };
    writeRuntimeState(stopRoot, { version: 1, launcher: lEntry1, processes: {} });

    const stopWaiter = runRestart({ rootDir: stopRoot, only: ['intake'], noBuild: true, readyTimeoutMs: 10_000, env: {}, log: () => {}, errorLog: () => {} });
    await waitUntil(() => readRuntimeState(stopRoot).request?.status === 'pending');
    expect(await runStop({ rootDir: stopRoot, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(await stopWaiter).toBe(1);
    expect(isPidAlive(standIn1.pid)).toBe(false);
    expect(readRuntimeState(stopRoot)).toEqual({ version: 1, processes: {} });

    // 2. Bare af restart cancels pending request and starts a fresh background launcher
    const bareRoot = checkout();
    startedRoots.push(bareRoot);
    writePart(bareRoot, 'intake');
    writeFileSync(
      join(bareRoot, 'agentfactory.json'),
      JSON.stringify({ version: 1, port: 1, services: { web: { enabled: false }, intake: { enabled: true } } }),
      'utf8',
    );
    const standIn2 = stranger();
    const lEntry2 = { name: 'af up' as const, pid: standIn2.pid, startedAt: new Date().toISOString(), osStart: startOf(standIn2.pid), background: true, ready: true, requests: true, mode: 'dist' as const, port: 1, dbPath: join(bareRoot, 'agentfactory.db'), authMode: 'none' as const };
    writeRuntimeState(bareRoot, { version: 1, launcher: lEntry2, processes: {} });

    const bareWaiter = runRestart({ rootDir: bareRoot, only: ['watcher'], noBuild: true, readyTimeoutMs: 15_000, env: {}, log: () => {}, errorLog: () => {} });
    await waitUntil(() => readRuntimeState(bareRoot).request?.status === 'pending');
    expect(await runRestart({ rootDir: bareRoot, noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(await bareWaiter).toBe(1);
    expect(isPidAlive(standIn2.pid)).toBe(false);
    expect(readRuntimeState(bareRoot).request).toBeUndefined();
    expect(readRuntimeState(bareRoot).launcher?.pid).not.toBe(standIn2.pid);
    await waitForCopy(bareRoot, 'intake', 1);
  });

  it('upgrades empty checkout or exclusively verified legacy targets to a background launcher, and refuses other live/unverified parts or failed stop', async () => {
    // 1. Empty checkout -> named restart starts a supervised background launcher
    const emptyRoot = checkout();
    startedRoots.push(emptyRoot);
    writePart(emptyRoot, 'intake');
    expect(await runRestart({ rootDir: emptyRoot, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    const emptyIntake = await waitForCopy(emptyRoot, 'intake', 1);
    expect(readRuntimeState(emptyRoot).launcher?.background).toBe(true);
    expect(readRuntimeState(emptyRoot).launcher?.requests).toBe(true);
    expect(isPidAlive(emptyIntake)).toBe(true);

    // 2. Exclusively verified legacy target -> stops old process and upgrades to a supervised background launcher
    const singleRoot = checkout();
    startedRoots.push(singleRoot);
    writePart(singleRoot, 'intake');
    const legacyIntake = stranger();
    writeState(singleRoot, { intake: { pid: legacyIntake.pid, startedAt: new Date().toISOString(), osStart: startOf(legacyIntake.pid) } });
    expect(await runRestart({ rootDir: singleRoot, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(isPidAlive(legacyIntake.pid)).toBe(false);
    const upgraded = await waitForCopy(singleRoot, 'intake', 1);
    expect(isPidAlive(upgraded)).toBe(true);
    expect(readRuntimeState(singleRoot).launcher?.background).toBe(true);

    // 3. Other live legacy part -> refuses BEFORE stopping anything
    const multiRoot = checkout();
    const leg1 = stranger();
    const leg2 = stranger();
    writeRuntimeState(multiRoot, {
      version: 1,
      processes: {
        intake: { name: 'intake', pid: leg1.pid, mode: 'dist', startedAt: new Date().toISOString(), osStart: startOf(leg1.pid), logFile: join(multiRoot, 'intake.log'), foreground: false },
        watcher: { name: 'watcher', pid: leg2.pid, mode: 'dist', startedAt: new Date().toISOString(), osStart: startOf(leg2.pid), logFile: join(multiRoot, 'watcher.log'), foreground: false },
      },
    });
    const multiErr: string[] = [];
    expect(await runRestart({ rootDir: multiRoot, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => multiErr.push(l) })).toBe(1);
    expect(multiErr.join('\n')).toMatch(/without one|bare/i);
    expect(isPidAlive(leg1.pid)).toBe(true);
    expect(isPidAlive(leg2.pid)).toBe(true);

    // 4. Other unverified part -> refuses BEFORE stopping verified target
    const unvRoot = checkout();
    const legOk = stranger();
    const legUnv = stranger();
    writeRuntimeState(unvRoot, {
      version: 1,
      processes: {
        intake: { name: 'intake', pid: legOk.pid, mode: 'dist', startedAt: new Date().toISOString(), osStart: startOf(legOk.pid), logFile: join(unvRoot, 'intake.log'), foreground: false },
        watcher: { name: 'watcher', pid: legUnv.pid, mode: 'dist', startedAt: new Date().toISOString(), logFile: join(unvRoot, 'watcher.log'), foreground: false },
      },
    });
    const unvErr: string[] = [];
    expect(await runRestart({ rootDir: unvRoot, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => unvErr.push(l) })).toBe(1);
    expect(unvErr.join('\n')).toContain('not verified');
    expect(isPidAlive(legOk.pid)).toBe(true);
    expect(isPidAlive(legUnv.pid)).toBe(true);

    // 5. Failed process-tree termination on legacy target -> starts nothing
    const stuckRoot = checkout();
    writePart(stuckRoot, 'intake');
    const stuck = stranger();
    writeState(stuckRoot, { intake: { pid: stuck.pid, startedAt: new Date().toISOString(), osStart: startOf(stuck.pid) } });
    mocks.terminate = async () => false;
    const stuckErr: string[] = [];
    expect(await runRestart({ rootDir: stuckRoot, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => stuckErr.push(l) })).toBe(1);
    expect(stuckErr.join('\n')).toContain('Nothing was started.');
    expect(copiesOf(stuckRoot, 'intake')).toEqual([]);
    expect(isPidAlive(stuck.pid)).toBe(true);
  });

  it('legacy named restart builds before stopping (failed build or missing dist with --no-build stops nothing; success builds once)', async () => {
    const root = checkout();
    startedRoots.push(root);
    writePart(root, 'intake');
    const leg = stranger();
    writeState(root, { intake: { pid: leg.pid, startedAt: new Date().toISOString(), osStart: startOf(leg.pid) } });

    // Failed build leaves legacy intake alive
    mocks.build = async () => { throw new Error('build broke'); };
    await expect(runRestart({ rootDir: root, only: ['intake'], build: true, env: {}, log: () => {}, errorLog: () => {} })).rejects.toThrow('build broke');
    expect(isPidAlive(leg.pid)).toBe(true);

    // Missing dist with --no-build leaves legacy intake alive
    mocks.build = undefined;
    rmSync(join(root, 'packages/intake/dist/index.js'), { force: true });
    await expect(runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).rejects.toThrow(/Missing build artifacts/);
    expect(isPidAlive(leg.pid)).toBe(true);

    // Successful --build runs once while legacy intake is still alive, then stops and upgrades it
    writePart(root, 'intake');
    let builds = 0;
    let aliveDuringBuild = false;
    mocks.build = async () => { builds++; aliveDuringBuild = isPidAlive(leg.pid); };
    expect(await runRestart({ rootDir: root, only: ['intake'], build: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(builds).toBe(1);
    expect(aliveDuringBuild).toBe(true);
    expect(isPidAlive(leg.pid)).toBe(false);
    expect(isPidAlive(await waitForCopy(root, 'intake', 1))).toBe(true);
  });

  it('refuses publication after an unlocked build when a target was stopped or replaced during the build', async () => {
    const root = checkout();
    writePart(root, 'intake');
    writePart(root, 'watcher');
    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const intake1 = await waitForCopy(root, 'intake', 1);
      await waitForCopy(root, 'watcher', 1);
      await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined && readRuntimeState(root).processes['watcher']?.osStart !== undefined);

      // 1. Target replaced by another restart during the build -> refuses without restarting again
      mocks.build = async () => {
        expect(await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
      };
      const errs1: string[] = [];
      expect(await runRestart({ rootDir: root, only: ['intake'], build: true, env: {}, log: () => {}, errorLog: (l) => errs1.push(l) })).toBe(1);
      expect(errs1.join('\n')).toContain('changed during the build; nothing was restarted');
      const intake2 = await waitForCopy(root, 'intake', 2);
      expect(isPidAlive(intake1)).toBe(false);
      expect(isPidAlive(intake2)).toBe(true);
      expect(copiesOf(root, 'intake')).toEqual([intake1, intake2]);

      // 2. Target stopped during the build -> refuses and does NOT resurrect intake
      mocks.build = async () => {
        expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: () => {} })).toBe(0);
      };
      const errs2: string[] = [];
      expect(await runRestart({ rootDir: root, only: ['intake'], build: true, env: {}, log: () => {}, errorLog: (l) => errs2.push(l) })).toBe(1);
      expect(errs2.join('\n')).toContain('changed during the build; nothing was restarted');
      expect(isPidAlive(intake2)).toBe(false);
      expect(readRuntimeState(root).processes['intake']).toBeUndefined();
      expect(copiesOf(root, 'intake')).toEqual([intake1, intake2]);
    } finally {
      mocks.build = undefined;
      abort.abort();
      expect(await up).toBe(0);
    }
  });

  it('rejects occupied port before stopping siblings, and names every stopped part when a replacement board is unhealthy', async () => {
    // 1. Occupied port + no live web of ours -> refuses 'restart web intake' BEFORE stopping intake
    const busyPort = await freePort();
    const blocker = createServer((_req, res) => { res.statusCode = 200; res.end(JSON.stringify({ ok: true })); });
    await new Promise<void>((r) => blocker.listen(busyPort, '127.0.0.1', r));
    try {
      const root = checkout(busyPort);
      writePart(root, 'intake');
      writeBoard(root, 'healthy');
      const abort = new AbortController();
      const up = runUp({ rootDir: root, only: ['intake'], port: busyPort, noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
      try {
        const intakePid = await waitForCopy(root, 'intake', 1);
        await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);
        const errs: string[] = [];
        expect(await runRestart({ rootDir: root, only: ['web', 'intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => errs.push(l) })).toBe(1);
        expect(errs.join('\n')).toMatch(/Nothing was stopped/i);
        expect(isPidAlive(intakePid)).toBe(true);
        expect(copiesOf(root, 'intake')).toEqual([intakePid]);
      } finally {
        abort.abort();
        expect(await up).toBe(0);
      }
    } finally {
      blocker.close();
    }

    // 2. Unhealthy replacement board in 'restart web intake' names both downed parts and how to start them
    const badPort = await freePort();
    const badRoot = checkout(badPort);
    writePart(badRoot, 'intake');
    writeBoard(badRoot, 'healthy');
    const abortBad = new AbortController();
    const upBad = runUp({ rootDir: badRoot, only: ['web', 'intake'], port: badPort, noBuild: true, env: {}, signal: abortBad.signal, log: () => {}, errorLog: () => {} });
    try {
      await waitForCopy(badRoot, 'web', 1);
      await waitForCopy(badRoot, 'intake', 1);
      await waitUntil(() => readRuntimeState(badRoot).processes['intake']?.osStart !== undefined);
      writeBoard(badRoot, 'unhealthy');
      const errs: string[] = [];
      expect(await runRestart({ rootDir: badRoot, only: ['web', 'intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => errs.push(l) })).toBe(1);
      expect(errs.join('\n')).toContain('Now stopped: web, intake');
      expect(errs.join('\n')).toContain('npm run af -- restart web intake');
    } finally {
      abortBad.abort();
      await upBad;
    }
  });

  it('survives a state write failure inside request handling without ending supervision, and refuses replacing a live untracked child', async () => {
    // 1. State write failure during request handling keeps launcher and children supervised
    const root = checkout();
    writePart(root, 'intake');
    const clock = createFakeClock(undefined, 50);
    const abort = new AbortController();
    const launcherErrs: string[] = [];
    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: (l) => launcherErrs.push(l) });
    try {
      const intake1 = await waitForCopy(root, 'intake', 1);
      await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);
      const cur = readRuntimeState(root);
      // Publish pending request, then block state writes so launcher's claim write throws
      writeRuntimeState(root, {
        ...cur,
        request: { id: 'fail-write-req', launcher: { pid: cur.launcher!.pid, startedAt: cur.launcher!.startedAt, osStart: cur.launcher!.osStart }, services: ['intake'], status: 'pending' },
      });
      failStateWrites(root);
      await waitUntil(() => launcherErrs.some((l) => l.includes('Could not handle restart request')));
      await sleep(150);
      expect(launcherErrs.filter((l) => l.includes('Could not handle restart request'))).toHaveLength(1);
      // Restore state writability: owed 'failed' answer is flushed and the thrown request is NEVER run a second time
      rmSync(join(root, `.agentfactory/state.json.${process.pid}.tmp`), { recursive: true, force: true });
      await waitUntil(() => readRuntimeState(root).request?.status === 'failed');
      expect(isPidAlive(intake1)).toBe(true);
      expect(copiesOf(root, 'intake')).toEqual([intake1]);
    } finally {
      rmSync(join(root, `.agentfactory/state.json.${process.pid}.tmp`), { recursive: true, force: true });
      abort.abort();
      expect(await up).toBe(0);
    }

    // 1b. Claimed request where stopParts throws writeError after stopping intake while watcher survives as 'stopping':
    //     watcher is restored to 'running' (still auto-restarted on crash) and the request ends as 'failed' once writable
    const throwRoot = checkout();
    writePart(throwRoot, 'intake');
    writePart(throwRoot, 'watcher');
    const clock2 = createFakeClock(undefined, 50);
    const abort2 = new AbortController();
    const errs2: string[] = [];
    const up2 = runUp({ rootDir: throwRoot, only: ['intake', 'watcher'], noBuild: true, env: {}, clock: clock2, signal: abort2.signal, log: () => {}, errorLog: (l) => errs2.push(l) });
    try {
      const intakePid = await waitForCopy(throwRoot, 'intake', 1);
      const watcherPid = await waitForCopy(throwRoot, 'watcher', 1);
      await waitUntil(() => readRuntimeState(throwRoot).processes['intake']?.osStart !== undefined && readRuntimeState(throwRoot).processes['watcher']?.osStart !== undefined);
      let blocked = false;
      mocks.terminate = async (args, real) => {
        if (args[0] === watcherPid) return false;
        const ok = await real(...args);
        if (args[0] === intakePid && !blocked) { blocked = true; failStateWrites(throwRoot); }
        return ok;
      };
      const restartErrs: string[] = [];
      const restartWait = runRestart({ rootDir: throwRoot, only: ['intake', 'watcher'], noBuild: true, readyTimeoutMs: 10_000, env: {}, log: () => {}, errorLog: (l) => restartErrs.push(l) });
      await waitUntil(() => errs2.some((l) => l.includes('Could not handle restart request')));
      // Restore writability -> launcher writes owed failure (with Now stopped list) and restores surviving watcher to 'running'
      mocks.terminate = undefined;
      rmSync(join(throwRoot, `.agentfactory/state.json.${process.pid}.tmp`), { recursive: true, force: true });
      expect(await restartWait).toBe(1);
      expect(restartErrs.join('\n')).toContain('Now stopped: intake.');
      expect(restartErrs.join('\n')).toContain('npm run af -- restart intake.');
      expect(readRuntimeState(throwRoot).request?.status).toBe('failed');
      expect(readRuntimeState(throwRoot).processes['watcher']?.status).toBe('running');
      expect(isPidAlive(watcherPid)).toBe(true);
      // Surviving watcher is still supervised and auto-restarts on crash
      writeFileSync(join(throwRoot, 'watcher.config.json.crash'), 'boom\n', 'utf8');
      await waitUntil(() => readRuntimeState(throwRoot).processes['watcher']?.status === 'restarting');
      clock2.advance(1_000);
      expect(isPidAlive(await waitForCopy(throwRoot, 'watcher', 2))).toBe(true);
    } finally {
      mocks.terminate = undefined;
      rmSync(join(throwRoot, `.agentfactory/state.json.${process.pid}.tmp`), { recursive: true, force: true });
      abort2.abort();
      expect(await up2).toBe(0);
    }

    // 2. Live child without a matching state entry (failed recording + failed termination) is refused with its PID and never dropped from children
    const orphanRoot = checkout();
    writePart(orphanRoot, 'intake');
    writePart(orphanRoot, 'watcher');
    const abortOrphan = new AbortController();
    const upOrphan = runUp({ rootDir: orphanRoot, only: ['intake'], noBuild: true, env: {}, signal: abortOrphan.signal, log: () => {}, errorLog: () => {} });
    try {
      const intakePid = await waitForCopy(orphanRoot, 'intake', 1);
      await waitUntil(() => readRuntimeState(orphanRoot).processes['intake']?.osStart !== undefined);

      // Cause watcher's startAndRecord to fail AND fail to terminate watcher, then drop watcher's unverified entry so it lives in children without a state entry
      let leakedWatcherPid = 0;
      mocks.readStartTimes = (pids, real) => {
        if (pids.length === 1 && !pids.includes(process.pid) && pids[0] !== intakePid) {
          leakedWatcherPid = pids[0]!;
          throw new Error('WMI unavailable');
        }
        return real(pids);
      };
      mocks.terminate = async (args, real) => (args[0] === leakedWatcherPid ? false : real(...args));
      expect(await runRestart({ rootDir: orphanRoot, only: ['watcher'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(1);
      expect(leakedWatcherPid).toBeGreaterThan(0);
      expect(isPidAlive(leakedWatcherPid)).toBe(true);

      // Remove watcher's state entry so children holds leakedWatcherPid without any state entry
      mocks.readStartTimes = undefined;
      mocks.terminate = undefined;
      const st = readRuntimeState(orphanRoot);
      delete st.processes['watcher'];
      writeRuntimeState(orphanRoot, st);

      const errs: string[] = [];
      expect(await runRestart({ rootDir: orphanRoot, only: ['watcher'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => errs.push(l) })).toBe(1);
      expect(errs.join('\n')).toContain(`watcher (PID ${leakedWatcherPid})`);
      expect(copiesOf(orphanRoot, 'watcher')).toEqual([leakedWatcherPid]);
      expect(isPidAlive(leakedWatcherPid)).toBe(true);

      // Launcher still holds leakedWatcherPid in children and ends it on abort
      abortOrphan.abort();
      expect(await upOrphan).toBe(0);
      expect(isPidAlive(leakedWatcherPid)).toBe(false);
    } finally {
      mocks.readStartTimes = undefined;
      mocks.terminate = undefined;
      abortOrphan.abort();
      await upOrphan;
    }
  });

  it('distinguishes unverified completion from an ended launcher and catches supersession during slow completion verification', async () => {
    const root = checkout();
    const standIn = stranger();
    const lEntry = { name: 'af up' as const, pid: standIn.pid, startedAt: new Date().toISOString(), osStart: startOf(standIn.pid), background: true, ready: true, requests: true, mode: 'dist' as const, port: 1, dbPath: join(root, 'agentfactory.db'), authMode: 'none' as const };
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {} });

    // 1. Completion judge throws -> unverified (NOT "ended")
    let calls = 0;
    mocks.readStartTimes = (pids, real) => {
      if (++calls === 2) throw new Error('WMI timed out');
      return real(pids);
    };
    const errs1: string[] = [];
    const wait1 = runRestart({ rootDir: root, only: ['intake'], noBuild: true, readyTimeoutMs: 5_000, env: {}, log: () => {}, errorLog: (l) => errs1.push(l) });
    await waitUntil(() => readRuntimeState(root).request?.status === 'pending');
    const req1 = readRuntimeState(root).request!;
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {}, request: { ...req1, status: 'done' } });
    expect(await wait1).toBe(1);
    expect(errs1.join('\n')).toMatch(/cannot verify/i);
    expect(errs1.join('\n')).toContain('af status');
    expect(errs1.join('\n')).not.toMatch(/ended/i);

    // 2. Request superseded DURING slow completion readStartTimes -> refuses with exit 1
    calls = 0;
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {} });
    mocks.readStartTimes = (pids, real) => {
      const res = real(pids);
      if (++calls === 2) {
        writeRuntimeState(root, {
          version: 1,
          launcher: lEntry,
          processes: {},
          request: { id: 'newer-req', launcher: { pid: standIn.pid, startedAt: lEntry.startedAt, osStart: lEntry.osStart }, services: ['watcher'], status: 'pending' },
        });
      }
      return res;
    };
    const errs2: string[] = [];
    const wait2 = runRestart({ rootDir: root, only: ['intake'], noBuild: true, readyTimeoutMs: 5_000, env: {}, log: () => {}, errorLog: (l) => errs2.push(l) });
    await waitUntil(() => readRuntimeState(root).request?.status === 'pending');
    const req2 = readRuntimeState(root).request!;
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {}, request: { ...req2, status: 'done' } });
    expect(await wait2).toBe(1);
    expect(errs2.join('\n')).toMatch(/superseded|changed/i);
    expect(errs2.join('\n')).toContain('af status');
  });

  it('names every now-stopped service (excluding live survivors) on startup recording failure and partial stop failure', async () => {
    // 1. Failed readStartTimes while recording replacement web in 'restart web intake' names both web and intake
    const port = await freePort();
    const root = checkout(port);
    writeBoard(root, 'healthy');
    writePart(root, 'intake');
    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['web', 'intake'], port, noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const web1 = await waitForCopy(root, 'web', 1);
      const intake1 = await waitForCopy(root, 'intake', 1);
      await waitUntil(() => readRuntimeState(root).processes['intake']?.osStart !== undefined);
      mocks.readStartTimes = (pids, real) => {
        if (pids.length === 1 && !pids.includes(process.pid) && pids[0] !== web1 && pids[0] !== intake1) throw new Error('WMI recording failed');
        return real(pids);
      };
      const errs: string[] = [];
      expect(await runRestart({ rootDir: root, only: ['web', 'intake'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => errs.push(l) })).toBe(1);
      expect(errs.join('\n')).toContain('Now stopped: web, intake.');
      expect(errs.join('\n')).toContain('npm run af -- restart web intake');
    } finally {
      mocks.readStartTimes = undefined;
      abort.abort();
      await up;
    }

    // 2. Partial termination in 'restart intake watcher' (intake stops, watcher unkillable) names ONLY intake as stopped
    const pRoot = checkout();
    writePart(pRoot, 'intake');
    writePart(pRoot, 'watcher');
    const abortP = new AbortController();
    const upP = runUp({ rootDir: pRoot, only: ['intake', 'watcher'], noBuild: true, env: {}, signal: abortP.signal, log: () => {}, errorLog: () => {} });
    try {
      await waitForCopy(pRoot, 'intake', 1);
      const watcherPid = await waitForCopy(pRoot, 'watcher', 1);
      await waitUntil(() => readRuntimeState(pRoot).processes['watcher']?.osStart !== undefined);
      mocks.terminate = async (args, real) => (args[0] === watcherPid ? false : real(...args));
      const errs: string[] = [];
      expect(await runRestart({ rootDir: pRoot, only: ['intake', 'watcher'], noBuild: true, env: {}, log: () => {}, errorLog: (l) => errs.push(l) })).toBe(1);
      expect(errs.join('\n')).toContain('Now stopped: intake.');
      expect(errs.join('\n')).toContain('npm run af -- restart intake.');
      expect(errs.join('\n')).not.toContain('Now stopped: intake, watcher');
    } finally {
      mocks.terminate = undefined;
      abortP.abort();
      expect(await upP).toBe(0);
    }
  });

  it('reports state changed while checking and omits Board URL when target entries change during slow completion verification', async () => {
    const root = checkout(8787);
    const standIn = stranger();
    const lEntry = { name: 'af up' as const, pid: standIn.pid, startedAt: new Date().toISOString(), osStart: startOf(standIn.pid), background: true, ready: true, requests: true, mode: 'dist' as const, port: 8787, dbPath: join(root, 'agentfactory.db'), authMode: 'none' as const };
    writeRuntimeState(root, { version: 1, launcher: lEntry, processes: {} });

    const newIntake = stranger();
    const newWeb = stranger();
    const newIntakeStart = startOf(newIntake.pid);
    const newWebStart = startOf(newWeb.pid);
    let calls = 0;
    let savedReq: RestartRequest | undefined;
    mocks.readStartTimes = (pids, real) => {
      const res = real(pids);
      if (++calls === 2 && savedReq) {
        // While completion judge runs on old dead PIDs, automatic recovery replaces both entries
        writeRuntimeState(root, {
          version: 1,
          launcher: lEntry,
          processes: {
            web: { name: 'web', pid: newWeb.pid, mode: 'dist', startedAt: new Date().toISOString(), osStart: newWebStart, logFile: join(root, 'web.log'), port: 8787, foreground: true, status: 'running' },
            intake: { name: 'intake', pid: newIntake.pid, mode: 'dist', startedAt: new Date().toISOString(), osStart: newIntakeStart, logFile: join(root, 'intake.log'), foreground: true, status: 'running' },
          },
          request: { ...savedReq, status: 'done' },
        });
      }
      return res;
    };

    const out: string[] = [];
    const wait = runRestart({ rootDir: root, only: ['web', 'intake'], noBuild: true, readyTimeoutMs: 5_000, env: {}, log: (l) => out.push(l), errorLog: () => {} });
    await waitUntil(() => readRuntimeState(root).request?.status === 'pending');
    savedReq = readRuntimeState(root).request!;
    writeRuntimeState(root, {
      version: 1,
      launcher: lEntry,
      processes: {
        web: { name: 'web', pid: 999_999_991, mode: 'dist', startedAt: new Date().toISOString(), osStart: 'old-web', logFile: join(root, 'web.log'), port: 8787, foreground: true, status: 'running' },
        intake: { name: 'intake', pid: 999_999_992, mode: 'dist', startedAt: new Date().toISOString(), osStart: 'old-intake', logFile: join(root, 'intake.log'), foreground: true, status: 'running' },
      },
      request: { ...savedReq, status: 'done' },
    });

    expect(await wait).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('state changed while checking; see af status');
    expect(text).not.toContain('exited; af up restarts it');
    expect(text).not.toContain('Board URL:');
  });
});
