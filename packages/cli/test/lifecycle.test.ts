import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildVersion, versionLabel } from '@agentfactory/core';
import { heartbeatText, readLastLines, runLogs, runRestart, runStart, runStatus, runStop, runUp } from '../src/commands/lifecycle.js';
import { checkBuildState, probeBoardHealth } from '../src/runtime.js';
import { isPidAlive, judge, readRuntimeState, setProcessState } from '../src/state.js';
import { startOf } from './checkout.js';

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

  it('knows a recorded process by its id and start time, and a dead id as gone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-state-'));
    temps.push(dir);

    setProcessState(dir, readRuntimeState(dir), {
      name: 'web',
      pid: process.pid,
      mode: 'dist',
      startedAt: new Date().toISOString(),
      osStart: startOf(process.pid),
      logFile: join(dir, 'web.log'),
      port: 8787,
    });
    setProcessState(dir, readRuntimeState(dir), {
      name: 'dispatcher',
      pid: 999_999_991,
      mode: 'dist',
      startedAt: new Date().toISOString(),
      logFile: join(dir, 'dispatcher.log'),
    });

    const judged = judge(Object.values(readRuntimeState(dir).processes));
    expect(judged.map(({ entry, verdict }) => [entry.name, verdict])).toEqual([['web', 'ours'], ['dispatcher', 'gone']]);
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
      // and before it is sent to setup, whose starter config is not the one it ran on
      expect(said.indexOf('docs/versioning.md')).toBeLessThan(said.indexOf('npm run init'));
      expect(said).toContain('serves every workspace');
      // the lock's file is all that is left: nothing was started, recorded or logged
      expect(readdirSync(join(dir, '.agentfactory'), { recursive: true }).sort()).toEqual(['lock.db', 'logs']);
    });
  }

  it('says nothing of a removed watcher config when another supervisor is the one without a file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-noconfig-'));
    temps.push(dir);
    // the watcher is turned off here: one that agentfactory.json does not name is left out, and named
    writeFileSync(
      join(dir, 'agentfactory.json'),
      JSON.stringify({ version: 1, services: { web: { enabled: false }, intake: { enabled: true }, watcher: { enabled: false } } }),
      'utf8',
    );
    const said: string[] = [];

    const code = await runStart({ rootDir: dir, env: {}, log: (l) => said.push(l), errorLog: (l) => said.push(l) });

    expect(code).toBe(1);
    expect(said.join('\n')).toContain(join(dir, 'intake.config.json'));
    expect(said.join('\n')).toContain('npm run init');
    expect(said.join('\n')).not.toContain('docs/versioning.md');
  });

  it('af restart stops nothing when the stack could not start again', async () => {
    const dir = stackWithWatcher();
    // a stand-in for the watcher that is still running on the config it read when it started
    const running = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    standIns.push(running);
    setProcessState(dir, readRuntimeState(dir), {
      name: 'watcher',
      pid: running.pid!,
      mode: 'dist',
      startedAt: new Date().toISOString(),
      osStart: startOf(running.pid!),
      logFile: join(dir, 'watcher.log'),
      foreground: false,
    });
    const errors: string[] = [];

    const code = await runRestart({ rootDir: dir, env: {}, log: () => {}, errorLog: (l) => errors.push(l) });

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain(join(dir, 'watcher.config.json'));
    expect(errors.join('\n')).toContain('Nothing was stopped');
    expect(isPidAlive(running.pid!)).toBe(true);
    expect(judge(Object.values(readRuntimeState(dir).processes))[0]?.verdict).toBe('ours');
  });
});

describe('a supervisor that is left out because it has no config file', () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const stack = (manifest: unknown | null): string => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-leftout-'));
    temps.push(dir);
    if (manifest !== null) writeFileSync(join(dir, 'agentfactory.json'), JSON.stringify(manifest), 'utf8');
    return dir;
  };

  /** What a start says up to its build step. The temp root has no build, so `--no-build` ends it there. */
  const saidBeforeBuild = async (run: typeof runUp, dir: string): Promise<string> => {
    const said: string[] = [];
    await expect(
      run({ rootDir: dir, env: {}, noBuild: true, log: (l) => said.push(l), errorLog: (l) => said.push(l) }),
    ).rejects.toThrow(/Missing build artifacts/);
    return said.join('\n');
  };

  for (const [name, run] of [['af up', runUp], ['af start', runStart]] as const) {
    it(`${name} names a watcher that agentfactory.json does not mention, and where its settings come back from`, async () => {
      // the stack config sets the port only: its watcher ran for as long as watcher.config.json was found
      const said = await saidBeforeBuild(run, stack({ version: 1, port: 8790, services: { web: { enabled: true } } }));

      expect(said).toContain('Not starting dispatcher, reviewer, watcher, intake: no config file');
      expect(said).toContain('docs/versioning.md');
      expect(said.indexOf('docs/versioning.md')).toBeLessThan(said.indexOf('npm run init'));
    });

    it(`${name} says the same without agentfactory.json`, async () => {
      const said = await saidBeforeBuild(run, stack(null));

      expect(said).toContain('Not starting dispatcher, reviewer, watcher, intake: no config file');
      expect(said).toContain('docs/versioning.md');
    });
  }

  it('does not name a watcher that agentfactory.json turned off, and then points at no way back', async () => {
    const said = await saidBeforeBuild(runStart, stack({ version: 1, services: { web: { enabled: true }, watcher: { enabled: false } } }));

    expect(said).toContain('Not starting dispatcher, reviewer, intake: no config file');
    expect(said).toContain('npm run init');
    // setup turns on none of them by itself on a stack that is set up: the note says what it does
    expect(said).toContain('names the others as off');
    expect(said).not.toContain('docs/versioning.md');
  });

  it('af restart names it too: it starts only what runs, so a watcher that dropped out earlier would go unsaid', async () => {
    const dir = stack({ version: 1, services: { web: { enabled: false }, dispatcher: { enabled: true } } });
    writeFileSync(join(dir, 'dispatcher.config.json'), '{"db":"./agentfactory.db"}\n', 'utf8');
    // a stand-in for the one supervisor that still runs
    const running = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      setProcessState(dir, readRuntimeState(dir), {
        name: 'dispatcher',
        pid: running.pid!,
        mode: 'dist',
        startedAt: new Date().toISOString(),
        osStart: startOf(running.pid!),
        logFile: join(dir, 'dispatcher.log'),
        foreground: false,
      });

      const said = await saidBeforeBuild(runRestart, dir);

      expect(said).toContain('Not starting reviewer, watcher, intake: no config file');
      expect(said).toContain('docs/versioning.md');
      // said once, not again by the start that the restart ends with
      expect(said.split('Not starting').length - 1).toBe(1);
    } finally {
      running.kill();
    }
  });

  it('af restart names it once when nothing runs and it starts the whole stack', async () => {
    const said = await saidBeforeBuild(runRestart, stack({ version: 1, services: { web: { enabled: true } } }));

    expect(said.split('Not starting').length - 1).toBe(1);
  });

  /** What a command that is refused says on its error stream, which is what shows why it failed. */
  const refused = async (run: typeof runUp, dir: string): Promise<string> => {
    const errors: string[] = [];
    const code = await run({ rootDir: dir, env: {}, log: () => {}, errorLog: (l) => errors.push(l) });
    expect(code).toBe(1);
    return errors.join('\n');
  };

  for (const [name, run] of [['af up', runUp], ['af start', runStart], ['af restart', runRestart]] as const) {
    it(`${name} names a watcher that was all the stack ran, before it says that nothing is selected`, async () => {
      // supervisors only, and agentfactory.json names none: the watcher ran for as long as its file was found
      const said = await refused(run, stack({ version: 1, services: { web: { enabled: false } } }));

      expect(said).toContain('Not starting dispatcher, reviewer, watcher, intake: no config file');
      expect(said).toContain('No services selected');
      expect(said.indexOf('docs/versioning.md')).toBeGreaterThan(-1);
      expect(said.indexOf('docs/versioning.md')).toBeLessThan(said.indexOf('No services selected'));
      expect(said.split('Not starting').length - 1).toBe(1);
    });

    it(`${name} names it also when the missing file of another supervisor stops the start`, async () => {
      const dir = stack({ version: 1, services: { web: { enabled: true }, dispatcher: { enabled: true } } });

      const said = await refused(run, dir);

      expect(said).toContain(join(dir, 'dispatcher.config.json'));
      expect(said).toContain('Not starting reviewer, watcher, intake: no config file');
      expect(said).toContain('docs/versioning.md');
      // the way back to the watcher's settings comes before the first word of setup, whose starter is another config
      expect(said.indexOf('docs/versioning.md')).toBeLessThan(said.indexOf('npm run init'));
      expect(said.split('Not starting').length - 1).toBe(1);
    });
  }

  it('af restart names it also when a supervisor that runs has lost its file, and stops nothing', async () => {
    const dir = stack({ version: 1, services: { web: { enabled: false }, dispatcher: { enabled: true } } });
    const running = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      setProcessState(dir, readRuntimeState(dir), {
        name: 'dispatcher',
        pid: running.pid!,
        mode: 'dist',
        startedAt: new Date().toISOString(),
        osStart: startOf(running.pid!),
        logFile: join(dir, 'dispatcher.log'),
        foreground: false,
      });

      const said = await refused(runRestart, dir);

      expect(said).toContain(join(dir, 'dispatcher.config.json'));
      expect(said).toContain('Not starting reviewer, watcher, intake: no config file');
      expect(said).toContain('Nothing was stopped');
      expect(said.indexOf('docs/versioning.md')).toBeLessThan(said.indexOf('npm run init'));
      expect(said.split('Not starting').length - 1).toBe(1);
      expect(isPidAlive(running.pid!)).toBe(true);
    } finally {
      running.kill();
    }
  });

  // Setup goes by the stack, not by what one command selects: it writes a watcher starter wherever
  // the watcher is on or not named and has no file. So the way back comes before every word of setup
  // in those stacks, also when this command leaves the watcher out itself.
  it('gives the way back before setup when a start that skips the watcher is refused for another file', async () => {
    const dir = stack({ version: 1, services: { web: { enabled: true }, dispatcher: { enabled: true } } });
    const errors: string[] = [];

    const code = await runStart({ rootDir: dir, env: {}, skip: ['watcher'], log: () => {}, errorLog: (l) => errors.push(l) });

    const said = errors.join('\n');
    expect(code).toBe(1);
    expect(said).toContain(join(dir, 'dispatcher.config.json'));
    expect(said).toContain('Not starting reviewer, intake: no config file');
    // setup writes a starter at the default file names only, so the refusal does not promise more
    expect(said).toContain('at a default file name');
    expect(said).toContain('docs/versioning.md');
    expect(said.indexOf('docs/versioning.md')).toBeLessThan(said.indexOf('npm run init'));
  });

  it('gives the way back before setup when a start that skips the watcher goes on without other supervisors', async () => {
    const dir = stack({ version: 1, services: { web: { enabled: true } } });
    const lines: string[] = [];

    await expect(
      runStart({ rootDir: dir, env: {}, noBuild: true, skip: ['watcher'], log: (l) => lines.push(l), errorLog: (l) => lines.push(l) }),
    ).rejects.toThrow(/Missing build artifacts/);

    const said = lines.join('\n');
    expect(said).toContain('Not starting dispatcher, reviewer, intake: no config file');
    expect(said).toContain('docs/versioning.md');
    expect(said.indexOf('docs/versioning.md')).toBeLessThan(said.indexOf('npm run init'));
  });

  it('gives the way back before setup when everything is skipped and the watcher that is on has no file', async () => {
    const off = { enabled: false };
    const dir = stack({ version: 1, services: { web: { enabled: true }, dispatcher: off, reviewer: off, watcher: { enabled: true }, intake: off } });
    const errors: string[] = [];

    const code = await runStart({ rootDir: dir, env: {}, skip: ['web', 'watcher'], log: () => {}, errorLog: (l) => errors.push(l) });

    const said = errors.join('\n');
    expect(code).toBe(1);
    expect(said).toContain('No services selected');
    expect(said).toContain('docs/versioning.md');
    expect(said.indexOf('docs/versioning.md')).toBeLessThan(said.indexOf('npm run init'));
  });

  it('promises no starter from setup for a watcher config at a path of the machine\'s own', async () => {
    // setup writes the default file names only, so it puts nothing in the place of this file
    const dir = stack({ version: 1, services: { web: { enabled: true }, watcher: { enabled: true, config: 'conf/watcher.json' } } });
    const errors: string[] = [];

    const code = await runStart({ rootDir: dir, env: {}, log: () => {}, errorLog: (l) => errors.push(l) });

    const said = errors.join('\n');
    expect(code).toBe(1);
    expect(said).toContain(join(dir, 'conf', 'watcher.json'));
    expect(said).toContain('docs/versioning.md');
    expect(said).toContain('serves every workspace');
    expect(said).not.toContain('in its place');
  });

  it('points at no way back where the watcher has its config file', async () => {
    const dir = stack({ version: 1, services: { web: { enabled: true } } });
    writeFileSync(join(dir, 'watcher.config.json'), '{"db":"./agentfactory.db"}\n', 'utf8');

    const said = await saidBeforeBuild(runStart, dir);

    expect(said).toContain('Not starting dispatcher, reviewer, intake: no config file');
    expect(said).toContain('npm run init');
    expect(said).not.toContain('docs/versioning.md');
  });

  it('says nothing when agentfactory.json names every supervisor', async () => {
    const off = { enabled: false };
    const said = await saidBeforeBuild(
      runStart,
      stack({ version: 1, services: { web: { enabled: true }, dispatcher: off, reviewer: off, watcher: off, intake: off } }),
    );

    expect(said).not.toContain('Not starting');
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

    // A second start is refused, names what runs and spawns no duplicate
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
    expect(secondCode).toBe(1);
    expect(secondLogs.join('\n')).toContain(`web: PID ${firstPid}, started `);
    expect(readRuntimeState(fakeRoot).processes['web']?.pid).toBe(firstPid);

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
  }, 45_000); // starts and stops the real board twice
});
