import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildVersion, versionLabel } from '@agentfactory/core';
import { heartbeatText, readLastLines, runLogs, runRestart, runStart, runStatus, runStop, runUp } from '../src/commands/lifecycle.js';
import { checkBuildState, probeBoardHealth } from '../src/runtime.js';
import { isPidAlive, readRuntimeState, reconcileState, setProcessState } from '../src/state.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolvePort(port));
    });
    server.on('error', reject);
  });
}

describe('state, build check, and logs helpers', () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('reconciles live and dead PIDs cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-state-'));
    temps.push(dir);

    setProcessState(dir, {
      name: 'web',
      pid: process.pid,
      mode: 'dist',
      startedAt: new Date().toISOString(),
      logFile: join(dir, 'web.log'),
      port: 8787,
    });
    setProcessState(dir, {
      name: 'dispatcher',
      pid: 999_999_991,
      mode: 'dist',
      startedAt: new Date().toISOString(),
      logFile: join(dir, 'dispatcher.log'),
    });

    const reconciled = reconcileState(dir);
    expect(reconciled['web']?.alive).toBe(true);
    expect(reconciled['dispatcher']?.alive).toBe(false);
  });

  it('detects missing, ready, and stale build artifacts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-build-'));
    temps.push(dir);

    const missing = checkBuildState(dir, ['web']);
    expect(missing.ready).toBe(false);
    expect(missing.missing).toContain('core');
    expect(missing.missing).toContain('web-server');
    expect(missing.missing).toContain('web-client');

    // Create src + dist files
    const paths = [
      'packages/core/src/index.ts',
      'packages/core/dist/index.js',
      'packages/web/server/index.ts',
      'packages/web/server/dist/index.js',
      'packages/web/client/src/main.tsx',
      'packages/web/client/dist/index.html',
    ];
    for (const rel of paths) {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, '// stub\n', 'utf8');
    }

    const now = new Date();
    const older = new Date(now.getTime() - 10_000);
    const newer = new Date(now.getTime() + 10_000);
    // Make dist newer than src => clean
    for (const rel of paths) {
      const full = join(dir, rel);
      const t = rel.includes('/dist/') ? newer : older;
      utimesSync(full, t, t);
    }
    const clean = checkBuildState(dir, ['web']);
    expect(clean.ready).toBe(true);
    expect(clean.stale).toBe(false);

    // Touch core src newer than dist => stale
    const future = new Date(now.getTime() + 30_000);
    utimesSync(join(dir, 'packages/core/src/index.ts'), future, future);
    const stale = checkBuildState(dir, ['web']);
    expect(stale.ready).toBe(true);
    expect(stale.stale).toBe(true);
    expect(stale.stalePackages).toContain('core');
  });

  it('reads the last N lines from a log file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-logs-'));
    temps.push(dir);
    const file = join(dir, 'web.log');
    writeFileSync(file, 'line1\nline2\nline3\nline4\n', 'utf8');
    expect(readLastLines(file, 2)).toEqual(['line3', 'line4']);
    expect(readLastLines(file, 10)).toEqual(['line1', 'line2', 'line3', 'line4']);
    expect(readLastLines(join(dir, 'missing.log'), 5)).toEqual([]);
  });
});

describe('a supervisor heartbeat in af status', () => {
  const now = Date.parse('2026-01-01T12:00:30Z');
  const beat = { lastSeenAt: '2026-01-01T12:00:00Z', inFlight: 1, capacity: 2, healthy: true };

  it('names the build the supervisor reported', () => {
    expect(heartbeatText({ ...beat, version: '0.3.0-2-g1a2b3c4d5e6f' }, now)).toBe(' · heartbeat 30s ago, busy 1/2 · 0.3.0-2-g1a2b3c4d5e6f');
    expect(heartbeatText({ ...beat, version: '0.0.0' }, now)).toContain(' · unversioned build');
  });

  it('says so when a running supervisor reports no build, as one started before builds had a version does', () => {
    expect(heartbeatText({ ...beat, version: null }, now)).toBe(' · heartbeat 30s ago, busy 1/2 · build not reported');
  });

  it('says nothing about the build of a supervisor that is no longer beating', () => {
    expect(heartbeatText({ ...beat, version: null, healthy: false }, now)).toBe(' · heartbeat 30s ago, busy 1/2');
  });
});

describe('starting a supervisor whose config file is not there', () => {
  const temps: string[] = [];
  const standIns: ChildProcess[] = [];
  afterEach(() => {
    for (const child of standIns.splice(0)) child.kill();
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const stackWithWatcher = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-noconfig-'));
    temps.push(dir);
    writeFileSync(
      join(dir, 'agentfactory.json'),
      JSON.stringify({ version: 1, services: { web: { enabled: false }, watcher: { enabled: true, config: 'watcher.config.json' } } }),
      'utf8',
    );
    return dir;
  };

  for (const [name, run] of [['af up', runUp], ['af start', runStart]] as const) {
    it(`${name} starts nothing, names the file and says how to get one`, async () => {
      const dir = stackWithWatcher();
      const errors: string[] = [];

      const code = await run({ rootDir: dir, env: {}, log: () => {}, errorLog: (l) => errors.push(l) });

      expect(code).toBe(1);
      const said = errors.join('\n');
      expect(said).toContain(join(dir, 'watcher.config.json'));
      expect(said).toContain('npm run init');
      expect(said).toContain('packages/watcher/watcher.config.example.json');
      // a machine that lost its file in a pull is told where the way back is written down
      expect(said).toContain('docs/versioning.md');
      expect(existsSync(join(dir, '.agentfactory'))).toBe(false);
    });
  }

  it('af restart stops nothing when the stack could not start again', async () => {
    const dir = stackWithWatcher();
    // a stand-in for the watcher that is still running on the config it read when it started
    const running = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    standIns.push(running);
    setProcessState(dir, {
      name: 'watcher',
      pid: running.pid!,
      mode: 'dist',
      startedAt: new Date().toISOString(),
      logFile: join(dir, 'watcher.log'),
      foreground: false,
    });
    const errors: string[] = [];

    const code = await runRestart({ rootDir: dir, env: {}, log: () => {}, errorLog: (l) => errors.push(l) });

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain(join(dir, 'watcher.config.json'));
    expect(errors.join('\n')).toContain('Nothing was stopped');
    expect(isPidAlive(running.pid!)).toBe(true);
    expect(reconcileState(dir)['watcher']?.alive).toBe(true);
  });
});

describe('background service lifecycle integration (web)', () => {
  const temps: string[] = [];
  const stateDirsToClean: string[] = [];

  afterEach(async () => {
    for (const root of stateDirsToClean.splice(0)) {
      await runStop({ rootDir: root, log: () => {} });
    }
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('starts web in background, reports status & logs, restarts, and stops cleanly', async () => {
    const webDist = join(REPO_ROOT, 'packages/web/server/dist/index.js');
    if (!existsSync(webDist)) {
      // Skip only if dist has not been built yet (CI always runs build before test)
      return;
    }

    const tempDir = mkdtempSync(join(tmpdir(), 'af-cli-e2e-'));
    temps.push(tempDir);
    const dbPath = join(tempDir, 'test-board.db');
    const port = await getFreePort();

    // Create a minimal fake root that links to real packages/web/server/dist/index.js?
    // Even cleaner: run against REPO_ROOT with a temp DB and isolated port, cleaning up
    // via a dedicated state root only? No, state lives in rootDir/.agentfactory, so let's
    // test against a temp root with a symlink to REPO_ROOT/packages!
    const fakeRoot = join(tempDir, 'root');
    mkdirSync(join(fakeRoot, 'packages/web/server/dist'), { recursive: true });
    mkdirSync(join(fakeRoot, 'packages/web/client/dist'), { recursive: true });
    mkdirSync(join(fakeRoot, 'packages/core/dist'), { recursive: true });

    // Point a tiny shim at the real built web server so state/logs stay 100% isolated in tempDir
    writeFileSync(
      join(fakeRoot, 'packages/web/server/dist/index.js'),
      `import ${JSON.stringify('file://' + webDist.replace(/\\/g, '/'))};\n`,
      'utf8',
    );
    writeFileSync(join(fakeRoot, 'packages/web/client/dist/index.html'), '<html></html>\n', 'utf8');
    writeFileSync(join(fakeRoot, 'packages/core/dist/index.js'), '// stub\n', 'utf8');
    stateDirsToClean.push(fakeRoot);

    const startLogs: string[] = [];
    const code = await runStart({
      rootDir: fakeRoot,
      only: ['web'],
      port,
      db: dbPath,
      authMode: 'none',
      noBuild: true,
      env: {},
      log: (l) => startLogs.push(l),
      errorLog: (l) => startLogs.push(l),
    });
    expect(code).toBe(0);

    const health = await probeBoardHealth(port);
    expect(health.ok).toBe(true);
    // the board says which build it runs, beside the change signal
    expect(health.buildVersion).toBe(buildVersion());

    const stateAfterStart = readRuntimeState(fakeRoot);
    const firstPid = stateAfterStart.processes['web']?.pid;
    expect(firstPid).toBeGreaterThan(0);

    // Idempotent second start does not spawn a duplicate
    const secondLogs: string[] = [];
    const secondCode = await runStart({
      rootDir: fakeRoot,
      only: ['web'],
      port,
      db: dbPath,
      authMode: 'none',
      noBuild: true,
      env: {},
      log: (l) => secondLogs.push(l),
      errorLog: (l) => secondLogs.push(l),
    });
    expect(secondCode).toBe(0);
    expect(secondLogs.join('\n')).toContain('already running');

    // Status sees web as running
    const statusRows = await runStatus({
      rootDir: fakeRoot,
      env: { PORT: String(port), AGENTFACTORY_DB: dbPath },
      log: () => {},
    });
    expect(statusRows.find((r) => r.name === 'web')?.state).toBe('running');
    expect(statusRows.find((r) => r.name === 'web')?.detail).toContain(`AgentFactory ${versionLabel(buildVersion())}`);

    // Logs contain the server startup line
    const logLines: string[] = [];
    await runLogs({ rootDir: fakeRoot, service: 'web', lines: 20, log: (l) => logLines.push(l) });
    expect(logLines.join('\n')).toContain('[agentfactory-web]');

    // Restart spawns a fresh PID and remains healthy
    const restartCode = await runRestart({
      rootDir: fakeRoot,
      only: ['web'],
      port,
      db: dbPath,
      authMode: 'none',
      noBuild: true,
      env: {},
      log: () => {},
      errorLog: () => {},
    });
    expect(restartCode).toBe(0);
    const secondPid = readRuntimeState(fakeRoot).processes['web']?.pid;
    expect(secondPid).toBeGreaterThan(0);
    expect(secondPid).not.toBe(firstPid);
    expect((await probeBoardHealth(port)).ok).toBe(true);

    // Stop terminates the server and frees the port
    await runStop({ rootDir: fakeRoot, log: () => {} });
    expect(readRuntimeState(fakeRoot).processes['web']).toBeUndefined();
    expect((await probeBoardHealth(port)).ok).toBe(false);
  }, 20_000);
});
