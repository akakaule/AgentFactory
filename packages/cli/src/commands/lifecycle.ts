import { spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  createWriteStream,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeSync,
  type WriteStream,
} from 'node:fs';
import { openCore, versionLabel } from '@agentfactory/core';
import { loadDotEnv } from '../env.js';
import { formatDuration, formatTable, paint, servicePrefix } from '../format.js';
import {
  WATCHER_CONFIG_WAY_BACK,
  loadManifest,
  resolveRunPlan,
  LEFT_OUT_SETUP,
  unconfiguredSupervisors,
  watcherConfigLost,
  type LoadedManifest,
  type ResolvedRunPlan,
} from '../manifest.js';
import {
  buildServiceCommands,
  checkBuildState,
  closeCore,
  isPortInUse,
  probeBoardHealth,
  runBuild,
  sleep,
  terminatePid,
  waitForBoardHealth,
  type CommandSpec,
} from '../runtime.js';
import {
  ensureRuntimeDirs,
  isPidAlive,
  reconcileState,
  removeProcessState,
  serviceLogPath,
  setProcessState,
} from '../state.js';
import {
  ALL_MANAGED_NAMES,
  SERVICE_NAMES,
  SUPERVISOR_NAMES,
  isSupervisorName,
  type ManagedProcessName,
  type RunMode,
  type ServiceName,
  type ServiceSelectionOptions,
  type SupervisorName,
} from '../types.js';

export interface LifecycleOptions extends ServiceSelectionOptions {
  rootDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
}

export interface StopOptions {
  rootDir: string;
  services?: ServiceName[] | undefined;
  log?: (line: string) => void;
}

export interface StatusOptions {
  rootDir: string;
  json?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  log?: (line: string) => void;
}

export interface LogsOptions {
  rootDir: string;
  service?: ManagedProcessName | undefined;
  lines?: number | undefined;
  follow?: boolean | undefined;
  log?: (line: string) => void;
}

/**
 * The selected supervisors whose config file is not there. One of them stops the start: nothing
 * runs on settings nobody chose.
 */
function missingConfigs(plan: ResolvedRunPlan): SupervisorName[] {
  return plan.services.filter(isSupervisorName).filter((svc) => !existsSync(plan.configPaths[svc]));
}

/**
 * The lines that send to setup. Where the watcher of this stack has no config file, the way back to
 * its settings comes first, whichever list the watcher is in and whatever this command selected.
 */
function setupLines(loaded: LoadedManifest, plan: ResolvedRunPlan, rest: string): string[] {
  return watcherConfigLost(loaded, plan) ? [WATCHER_CONFIG_WAY_BACK, `Otherwise run ${rest}`] : [`Run ${rest}`];
}

/**
 * Says why a start is refused: which config files are missing, which supervisors are left out
 * besides, and how to get a config. Both lists share one word of setup.
 */
function sayRefused(
  loaded: LoadedManifest,
  plan: ResolvedRunPlan,
  missing: SupervisorName[],
  opts: LifecycleOptions,
  errLog: (line: string) => void,
): void {
  const leftOut = unconfiguredSupervisors(loaded, opts);
  if (leftOut.length > 0) errLog(`Not starting ${leftOut.join(', ')}: no config file.`);
  const lines = missing.map((svc) => `${svc}: ${plan.configPaths[svc]} (example: packages/${svc}/${svc}.config.example.json)`);
  errLog(`Missing supervisor config file(s):\n  - ${lines.join('\n  - ')}`);
  // setup writes a starter at the default file names and at no other path
  for (const line of setupLines(loaded, plan, '"npm run init" for a starter config at a default file name, copy the example to the path above, or pass "--skip <service>".')) errLog(line);
}

/**
 * Say which supervisors are left out because they have no config file and `agentfactory.json` does
 * not name them. The start goes on, so this note is all that tells a machine it lost one. Returns
 * whether there was anything to say.
 */
function noteUnconfigured(loaded: LoadedManifest, plan: ResolvedRunPlan, opts: LifecycleOptions, log: (line: string) => void): boolean {
  const leftOut = unconfiguredSupervisors(loaded, opts);
  if (leftOut.length === 0) return false;
  log(paint(`Not starting ${leftOut.join(', ')}: no config file.`, 'yellow'));
  for (const line of setupLines(loaded, plan, LEFT_OUT_SETUP)) log(paint(line, 'yellow'));
  return true;
}

/**
 * Whether the selected services can start. Says what stops them, and names the supervisors that
 * are left out either way. A start that is refused names them on the error stream: a stack that ran
 * nothing but such a supervisor ends here once its config file is gone, with nothing else to say why.
 */
function startable(
  loaded: LoadedManifest,
  plan: ResolvedRunPlan,
  opts: LifecycleOptions,
  log: (line: string) => void,
  errLog: (line: string) => void,
): boolean {
  if (plan.services.length === 0) {
    const noted = noteUnconfigured(loaded, plan, opts, errLog);
    if (!noted && watcherConfigLost(loaded, plan)) errLog(WATCHER_CONFIG_WAY_BACK);
    errLog('No services selected. Run "npm run init" or pass "--only web,dispatcher".');
    return false;
  }
  const missing = missingConfigs(plan);
  if (missing.length > 0) {
    sayRefused(loaded, plan, missing, opts, errLog);
    return false;
  }
  noteUnconfigured(loaded, plan, opts, log);
  return true;
}

async function prepareBuildIfNeeded(
  plan: ResolvedRunPlan,
  opts: LifecycleOptions,
  mergedEnv: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<void> {
  if (plan.dev) return;

  const buildState = checkBuildState(plan.rootDir, plan.services);
  if (opts.build) {
    log(paint('Building workspace (--build)...', 'cyan'));
    await runBuild(plan.rootDir, mergedEnv);
    return;
  }
  if (!buildState.ready) {
    if (opts.noBuild) {
      throw new Error(
        `Missing build artifacts for [${buildState.missing.join(', ')}] and --no-build was set. Run "npm run build" first.`,
      );
    }
    log(paint(`Build output missing for [${buildState.missing.join(', ')}] — running "npm run build"...`, 'cyan'));
    await runBuild(plan.rootDir, mergedEnv);
    return;
  }
  if (buildState.stale) {
    log(
      paint(
        `Note: dist/ is older than source in [${buildState.stalePackages.join(', ')}]. Pass --build (or run "npm run af -- restart --build") to rebuild.`,
        'yellow',
      ),
    );
  }
}

export function readLastLines(filePath: string, count: number): string[] {
  if (!existsSync(filePath)) return [];
  try {
    const content = readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return count <= 0 ? [] : lines.slice(-count);
  } catch {
    return [];
  }
}

function pipePrefixed(
  stream: NodeJS.ReadableStream | null,
  name: ManagedProcessName,
  logFile: WriteStream,
  writeOut: (line: string) => void,
): void {
  if (!stream) return;
  let buffer = '';
  const prefix = servicePrefix(name);
  stream.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    logFile.write(text);
    buffer += text;
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      writeOut(`${prefix} ${line}`);
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf('\n');
    }
  });
  stream.on('end', () => {
    if (buffer.length > 0) {
      writeOut(`${prefix} ${buffer.replace(/\r$/, '')}`);
      buffer = '';
    }
  });
}

function expandServiceSpecs(
  service: ServiceName,
  plan: ResolvedRunPlan,
  mergedEnv: NodeJS.ProcessEnv,
): CommandSpec[] {
  return buildServiceCommands(service, {
    rootDir: plan.rootDir,
    mode: plan.dev ? 'dev' : 'dist',
    port: plan.port,
    dbPath: plan.dbPath,
    authMode: plan.authMode,
    env: mergedEnv,
    configPath: isSupervisorName(service) ? plan.configPaths[service] : undefined,
  });
}

/**
 * Start selected services in the foreground with colour-tagged logs and clean Ctrl+C shutdown.
 */
export async function runUp(opts: LifecycleOptions): Promise<number> {
  const log = opts.log ?? console.log;
  const errLog = opts.errorLog ?? console.error;
  const loadedEnv = loadDotEnv(opts.rootDir, opts.env ?? process.env);
  const loaded = loadManifest(opts.rootDir, loadedEnv.merged);
  const plan = resolveRunPlan(opts.rootDir, loaded.manifest, opts);

  if (!startable(loaded, plan, opts, log, errLog)) return 1;

  await prepareBuildIfNeeded(plan, opts, loadedEnv.merged, log);

  // Guard port before spawning web
  if (plan.services.includes('web')) {
    const portBusy = await isPortInUse(plan.port);
    if (portBusy) {
      const health = await probeBoardHealth(plan.port);
      if (health.ok) {
        errLog(
          `An AgentFactory board is already running at http://localhost:${plan.port}. ` +
            'Run "npm run stop" first, or pass "--skip web" to start only supervisors.',
        );
      } else {
        errLog(
          `Port ${plan.port} is already in use by another process. ` +
            'Stop that process or choose another port with "--port <port>".',
        );
      }
      return 1;
    }
  }

  ensureRuntimeDirs(opts.rootDir);
  const mode: RunMode = plan.dev ? 'dev' : 'dist';
  log(
    paint(
      `Starting AgentFactory (${mode} mode) — services: [${plan.services.join(', ')}], db: ${plan.dbPath}`,
      'bold',
    ),
  );

  const children = new Map<ManagedProcessName, { child: ChildProcess; logStream: WriteStream }>();
  let shuttingDown = false;

  const spawnForeground = (spec: CommandSpec, configPath?: string): ChildProcess => {
    const logPath = serviceLogPath(opts.rootDir, spec.name);
    const logStream = createWriteStream(logPath, { flags: 'a' });
    logStream.write(`\n--- started ${new Date().toISOString()} (mode=${mode}, foreground) ---\n`);

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    children.set(spec.name, { child, logStream });
    if (child.pid) {
      setProcessState(opts.rootDir, {
        name: spec.name,
        pid: child.pid,
        mode,
        startedAt: new Date().toISOString(),
        logFile: logPath,
        port: spec.name === 'web' ? plan.port : undefined,
        configPath,
        foreground: true,
      });
    }

    pipePrefixed(child.stdout, spec.name, logStream, log);
    pipePrefixed(child.stderr, spec.name, logStream, errLog);

    child.on('exit', (code, signal) => {
      logStream.end();
      children.delete(spec.name);
      removeProcessState(opts.rootDir, spec.name);
      if (!shuttingDown) {
        const why = signal ? `signal ${signal}` : `code ${code ?? 0}`;
        log(`${servicePrefix(spec.name)} ${paint(`exited (${why})`, code === 0 ? 'dim' : 'red')}`);
      }
    });

    return child;
  };

  const stopAll = async (signalName: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(paint(`\nReceived ${signalName} — stopping ${children.size} service(s)...`, 'yellow'));
    const pids = [...children.entries()];
    await Promise.all(
      pids.map(async ([name, { child, logStream }]) => {
        if (child.pid) await terminatePid(child.pid, 4000);
        logStream.end();
        removeProcessState(opts.rootDir, name);
      }),
    );
  };

  const onSigint = (): void => {
    void stopAll('SIGINT').then(() => process.exit(0));
  };
  const onSigterm = (): void => {
    void stopAll('SIGTERM').then(() => process.exit(0));
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    // 1. Start web first (if selected) and wait for /health
    if (plan.services.includes('web')) {
      const webSpecs = expandServiceSpecs('web', plan, loadedEnv.merged);
      const serverSpec = webSpecs.find((s) => s.name === 'web')!;
      const webChild = spawnForeground(serverSpec);
      const health = await waitForBoardHealth(plan.port, 15_000, () => webChild.exitCode === null);
      if (!health.ok) {
        errLog(`Web server failed to become healthy on http://localhost:${plan.port}: ${health.error ?? 'unknown error'}`);
        await stopAll('startup-failure');
        return 1;
      }
      log(paint(`Board ready at http://localhost:${plan.port} (auth: ${plan.authMode})`, 'green'));

      // Start Vite dev client if in dev mode
      const clientSpec = webSpecs.find((s) => s.name === 'web-client');
      if (clientSpec) {
        spawnForeground(clientSpec);
        log(paint('Vite dev client starting at http://localhost:5173', 'cyan'));
      }
    }

    // 2. Start supervisors
    for (const svc of plan.services) {
      if (!isSupervisorName(svc)) continue;
      for (const spec of expandServiceSpecs(svc, plan, loadedEnv.merged)) {
        spawnForeground(spec, plan.configPaths[svc]);
      }
    }

    log(paint('All services started. Press Ctrl+C to stop.', 'dim'));

    // Keep alive until all children exit
    await new Promise<void>((resolvePromise) => {
      const checkDone = (): void => {
        if (children.size === 0) resolvePromise();
      };
      for (const { child } of children.values()) {
        child.once('exit', checkDone);
      }
      checkDone();
    });

    return 0;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
}

/**
 * Start selected services detached in the background, storing PIDs and logs under `.agentfactory/`.
 */
export async function runStart(opts: LifecycleOptions): Promise<number> {
  const log = opts.log ?? console.log;
  const errLog = opts.errorLog ?? console.error;
  const loadedEnv = loadDotEnv(opts.rootDir, opts.env ?? process.env);
  const loaded = loadManifest(opts.rootDir, loadedEnv.merged);
  const plan = resolveRunPlan(opts.rootDir, loaded.manifest, opts);

  if (!startable(loaded, plan, opts, log, errLog)) return 1;

  await prepareBuildIfNeeded(plan, opts, loadedEnv.merged, log);
  ensureRuntimeDirs(opts.rootDir);

  const reconciled = reconcileState(opts.rootDir);
  const mode: RunMode = plan.dev ? 'dev' : 'dist';
  let hadError = false;

  const spawnDetached = (spec: CommandSpec, configPath?: string): { pid: number; logPath: string } => {
    const logPath = serviceLogPath(opts.rootDir, spec.name);
    const fd = openSync(logPath, 'a');
    try {
      writeSync(fd, `\n--- started ${new Date().toISOString()} (mode=${mode}, background) ---\n`);
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        detached: true,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      });
      child.unref();
      if (!child.pid) {
        throw new Error(`Failed to spawn ${spec.name}`);
      }
      setProcessState(opts.rootDir, {
        name: spec.name,
        pid: child.pid,
        mode,
        startedAt: new Date().toISOString(),
        logFile: logPath,
        port: spec.name === 'web' ? plan.port : undefined,
        configPath,
        foreground: false,
      });
      return { pid: child.pid, logPath };
    } finally {
      closeSync(fd);
    }
  };

  // 1. Start web first (if selected)
  if (plan.services.includes('web')) {
    const existingWeb = reconciled['web'];
    if (existingWeb?.alive) {
      log(`  ${servicePrefix('web')} already running (PID ${existingWeb.entry.pid})`);
    } else {
      const portBusy = await isPortInUse(plan.port);
      if (portBusy) {
        const health = await probeBoardHealth(plan.port);
        if (health.ok) {
          log(
            `  ${servicePrefix('web')} ${paint(`already healthy externally at http://localhost:${plan.port}`, 'yellow')}`,
          );
        } else {
          errLog(
            `Port ${plan.port} is already in use by another process. Stop it or pass "--port <port>".`,
          );
          return 1;
        }
      } else {
        const webSpecs = expandServiceSpecs('web', plan, loadedEnv.merged);
        const serverSpec = webSpecs.find((s) => s.name === 'web')!;
        const { pid, logPath } = spawnDetached(serverSpec);
        const health = await waitForBoardHealth(plan.port, 15_000, () => isPidAlive(pid));
        if (!health.ok) {
          hadError = true;
          errLog(`  ${servicePrefix('web')} ${paint('failed to become healthy', 'red')} (${health.error ?? 'unknown'})`);
          const tail = readLastLines(logPath, 15);
          if (tail.length > 0) {
            errLog(tail.map((l) => `    ${l}`).join('\n'));
          }
          if (isPidAlive(pid)) await terminatePid(pid, 2000);
          removeProcessState(opts.rootDir, 'web');
          return 1;
        }
        log(`  ${servicePrefix('web')} ${paint('started', 'green')} (PID ${pid}) → http://localhost:${plan.port}`);

        const clientSpec = webSpecs.find((s) => s.name === 'web-client');
        if (clientSpec) {
          const existingClient = reconciled['web-client'];
          if (existingClient?.alive) {
            log(`  ${servicePrefix('web-client')} already running (PID ${existingClient.entry.pid})`);
          } else {
            const clientProc = spawnDetached(clientSpec);
            log(`  ${servicePrefix('web-client')} ${paint('started', 'green')} (PID ${clientProc.pid}) → http://localhost:5173`);
          }
        }
      }
    }
  }

  // 2. Start supervisors
  const startedSupervisors: Array<{ name: ManagedProcessName; pid: number; logPath: string }> = [];
  for (const svc of plan.services) {
    if (!isSupervisorName(svc)) continue;
    const existing = reconciled[svc];
    if (existing?.alive) {
      log(`  ${servicePrefix(svc)} already running (PID ${existing.entry.pid})`);
      continue;
    }
    for (const spec of expandServiceSpecs(svc, plan, loadedEnv.merged)) {
      const { pid, logPath } = spawnDetached(spec, plan.configPaths[svc]);
      startedSupervisors.push({ name: spec.name, pid, logPath });
    }
  }

  // Brief startup verification so instant crashes surface immediately
  if (startedSupervisors.length > 0) {
    await sleep(500);
    for (const proc of startedSupervisors) {
      if (isPidAlive(proc.pid)) {
        log(`  ${servicePrefix(proc.name)} ${paint('started', 'green')} (PID ${proc.pid})`);
      } else {
        hadError = true;
        removeProcessState(opts.rootDir, proc.name);
        errLog(`  ${servicePrefix(proc.name)} ${paint('exited immediately after start', 'red')}`);
        const tail = readLastLines(proc.logPath, 15);
        if (tail.length > 0) {
          errLog(tail.map((l) => `    ${l}`).join('\n'));
        }
      }
    }
  }

  log('');
  if (plan.services.includes('web')) {
    const url = plan.dev ? 'http://localhost:5173' : `http://localhost:${plan.port}`;
    log(`Board URL: ${paint(url, 'green')}  (auth: ${plan.authMode}, db: ${plan.dbPath})`);
  }
  log(paint('Manage with: npm run status  |  npm run logs -- -f  |  npm run stop', 'dim'));

  return hadError ? 1 : 0;
}

/**
 * Stop all (or specified) running managed services.
 */
export async function runStop(opts: StopOptions): Promise<number> {
  const log = opts.log ?? console.log;
  const reconciled = reconcileState(opts.rootDir);

  const targets: ManagedProcessName[] = opts.services && opts.services.length > 0
    ? expandStopTargets(opts.services)
    : (Object.keys(reconciled) as ManagedProcessName[]);

  if (targets.length === 0) {
    log('No AgentFactory services are currently tracked as running.');
    return 0;
  }

  let stoppedCount = 0;
  let cleanedCount = 0;

  for (const name of targets) {
    const info = reconciled[name];
    if (!info) continue;
    if (!info.alive) {
      removeProcessState(opts.rootDir, name);
      cleanedCount++;
      log(`  ${servicePrefix(name)} already stopped (cleaned stale PID ${info.entry.pid})`);
      continue;
    }
    const stopped = await terminatePid(info.entry.pid, 4000);
    removeProcessState(opts.rootDir, name);
    if (stopped) {
      stoppedCount++;
      log(`  ${servicePrefix(name)} ${paint('stopped', 'green')} (PID ${info.entry.pid})`);
    } else {
      log(`  ${servicePrefix(name)} ${paint(`still alive (PID ${info.entry.pid})`, 'red')}`);
    }
  }

  if (stoppedCount === 0 && cleanedCount === 0) {
    log('No matching running services found.');
  }
  return 0;
}

function expandStopTargets(services: ServiceName[]): ManagedProcessName[] {
  const out: ManagedProcessName[] = [];
  for (const svc of services) {
    out.push(svc);
    if (svc === 'web') out.push('web-client');
  }
  return [...new Set(out)];
}

/**
 * Stop target services, optionally rebuild, and start them back up in background mode.
 */
export async function runRestart(opts: LifecycleOptions): Promise<number> {
  const log = opts.log ?? console.log;
  const errLog = opts.errorLog ?? console.error;
  const reconciled = reconcileState(opts.rootDir);

  const runningServices: ServiceName[] = SERVICE_NAMES.filter((s) => reconciled[s]?.alive);
  const inferredDev =
    opts.dev === undefined && runningServices.length > 0
      ? runningServices.some((s) => reconciled[s]?.entry.mode === 'dev')
      : opts.dev;

  const targetServices =
    opts.only && opts.only.length > 0
      ? opts.only
      : runningServices.length > 0
        ? runningServices
        : undefined;

  // Checked before anything is stopped: a restart that could not start again would only take the
  // stack down. What runs keeps running on the config it read when it started.
  const loadedEnv = loadDotEnv(opts.rootDir, opts.env ?? process.env);
  const loaded = loadManifest(opts.rootDir, loadedEnv.merged);
  const plan = resolveRunPlan(opts.rootDir, loaded.manifest, { ...opts, only: targetServices, dev: inferredDev });
  const missing = missingConfigs(plan);
  if (missing.length > 0) {
    sayRefused(loaded, plan, missing, opts, errLog);
    errLog('Nothing was stopped.');
    return 1;
  }
  // A restart starts only what runs, so the start it ends with names no supervisor that is left out.
  // Said here, unless nothing runs: then that start brings up the whole stack and says it itself.
  // Nothing is said for services the caller named with --only.
  if (targetServices !== undefined) noteUnconfigured(loaded, plan, opts, log);

  log(paint('Restarting AgentFactory services...', 'bold'));
  await runStop({ rootDir: opts.rootDir, services: targetServices, log });

  return runStart({
    ...opts,
    only: targetServices,
    dev: inferredDev,
  });
}

export interface ServiceStatusRow {
  name: ManagedProcessName;
  enabled: boolean;
  state: 'running' | 'external' | 'stopped' | 'crashed';
  pid: number | null;
  uptime: string;
  mode: string;
  detail: string;
}

/** What `af status` knows of a supervisor from its last heartbeat. */
export interface HeartbeatSummary { lastSeenAt: string; inFlight: number; capacity: number; version: string | null; healthy: boolean; }

/**
 * A supervisor's heartbeat on its status line, ending with the build it reported. A supervisor that
 * is beating and reports none runs a build from before builds had a version, so that is said too.
 */
export function heartbeatText(hb: HeartbeatSummary, now: number = Date.now()): string {
  const build = hb.version ? ` · ${versionLabel(hb.version)}` : hb.healthy ? ' · build not reported' : '';
  return ` · heartbeat ${formatDuration(now - Date.parse(hb.lastSeenAt))} ago, busy ${hb.inFlight}/${hb.capacity}${build}`;
}

/**
 * Show live status of all AgentFactory services, board /health, and supervisor heartbeats.
 */
export async function runStatus(opts: StatusOptions): Promise<ServiceStatusRow[]> {
  const log = opts.log ?? console.log;
  const loadedEnv = loadDotEnv(opts.rootDir, opts.env ?? process.env);
  const { manifest } = loadManifest(opts.rootDir, loadedEnv.merged);
  const plan = resolveRunPlan(opts.rootDir, manifest, {});
  const reconciled = reconcileState(opts.rootDir);
  const health = await probeBoardHealth(plan.port);

  // Best-effort read of supervisor heartbeats from local DB
  const heartbeats = new Map<string, HeartbeatSummary>();
  if (existsSync(plan.dbPath)) {
    try {
      const core = openCore(plan.dbPath);
      try {
        for (const s of core.listSupervisors()) {
          heartbeats.set(s.name, { lastSeenAt: s.lastSeenAt, inFlight: s.inFlight, capacity: s.capacity, version: s.version, healthy: s.healthy });
        }
      } finally {
        closeCore(core);
      }
    } catch {
      // ignore if DB cannot be queried right now
    }
  }

  const rows: ServiceStatusRow[] = [];
  const namesToShow: ManagedProcessName[] = ['web'];
  if (reconciled['web-client']) namesToShow.push('web-client');
  namesToShow.push(...SUPERVISOR_NAMES);

  for (const name of namesToShow) {
    const info = reconciled[name];
    const enabled =
      name === 'web'
        ? manifest.services.web.enabled
        : name === 'web-client'
          ? Boolean(info)
          : manifest.services[name].enabled;

    let state: ServiceStatusRow['state'] = 'stopped';
    let pid: number | null = null;
    let uptime = '-';
    let mode = '-';
    let detail = '';

    if (info?.alive) {
      state = 'running';
      pid = info.entry.pid;
      uptime = formatDuration(Date.now() - Date.parse(info.entry.startedAt));
      mode = info.entry.foreground ? `${info.entry.mode} (fg)` : info.entry.mode;
    } else if (info && !info.alive) {
      state = 'crashed';
      pid = info.entry.pid;
      mode = info.entry.mode;
      detail = `stale PID ${info.entry.pid} (check logs)`;
    }

    if (name === 'web') {
      // which build answers on the port: the one the board process loaded when it started
      const build = health.buildVersion ? ` · AgentFactory ${versionLabel(health.buildVersion)}` : '';
      if (state === 'stopped' && health.ok) {
        state = 'external';
        detail = `http://localhost:${plan.port} (healthy, started outside af)${build}`;
      } else if (state === 'running') {
        detail = health.ok
          ? `http://localhost:${plan.port} (healthy, auth: ${plan.authMode})${build}`
          : `http://localhost:${plan.port} (starting/unhealthy)`;
      } else if (!detail) {
        detail = `port ${plan.port} (${enabled ? 'enabled' : 'disabled'})`;
      }
    } else if (name === 'web-client') {
      detail = state === 'running' ? 'http://localhost:5173 (Vite dev)' : 'stopped';
    } else {
      const hb = heartbeats.get(name);
      const hbText = hb ? heartbeatText(hb) : '';
      if (!detail) {
        const cfg = plan.configPaths[name];
        const cfgOk = existsSync(cfg);
        detail = `${enabled ? 'enabled' : 'disabled'}${cfgOk ? '' : ' (no config)'}${hbText}`;
      } else {
        detail += hbText;
      }
    }

    rows.push({ name, enabled, state, pid, uptime, mode, detail });
  }

  if (opts.json) {
    log(JSON.stringify({ port: plan.port, db: plan.dbPath, health, services: rows }, null, 2));
    return rows;
  }

  const colorState = (s: ServiceStatusRow['state']): string => {
    switch (s) {
      case 'running':
        return paint('running', 'green');
      case 'external':
        return paint('external', 'cyan');
      case 'crashed':
        return paint('crashed', 'red');
      case 'stopped':
        return paint('stopped', 'dim');
    }
  };

  log('');
  log(
    formatTable(
      ['SERVICE', 'STATE', 'PID', 'UPTIME', 'MODE', 'DETAIL'],
      rows.map((r) => [
        r.name,
        colorState(r.state),
        r.pid ? String(r.pid) : '-',
        r.uptime,
        r.mode,
        r.detail,
      ]),
    ),
  );
  log('');
  return rows;
}

/**
 * Show (and optionally follow) log output for one or all services.
 */
export async function runLogs(opts: LogsOptions): Promise<number> {
  const log = opts.log ?? console.log;
  const lineCount = opts.lines ?? 50;

  const targets: ManagedProcessName[] = opts.service
    ? [opts.service]
    : ALL_MANAGED_NAMES.filter((name) => existsSync(serviceLogPath(opts.rootDir, name)));

  if (targets.length === 0) {
    log('No log files found yet under .agentfactory/logs/. Start services with "npm start" or "npm run af -- start".');
    return 0;
  }

  const multi = targets.length > 1;
  const offsets = new Map<ManagedProcessName, number>();

  for (const name of targets) {
    const filePath = serviceLogPath(opts.rootDir, name);
    if (!existsSync(filePath)) {
      log(`No log file yet for ${name} (${filePath}).`);
      offsets.set(name, 0);
      continue;
    }
    const tail = readLastLines(filePath, lineCount);
    const prefix = multi ? `${servicePrefix(name)} ` : '';
    for (const line of tail) {
      log(`${prefix}${line}`);
    }
    try {
      offsets.set(name, statSync(filePath).size);
    } catch {
      offsets.set(name, 0);
    }
  }

  if (!opts.follow) return 0;

  log(paint('--- following logs (Ctrl+C to exit) ---', 'dim'));
  let running = true;
  const stopFollow = (): void => {
    running = false;
  };
  process.on('SIGINT', stopFollow);
  process.on('SIGTERM', stopFollow);

  const partialBuffers = new Map<ManagedProcessName, string>();

  try {
    while (running) {
      for (const name of targets) {
        const filePath = serviceLogPath(opts.rootDir, name);
        if (!existsSync(filePath)) continue;
        let size: number;
        try {
          size = statSync(filePath).size;
        } catch {
          continue;
        }
        let offset = offsets.get(name) ?? 0;
        if (size < offset) offset = 0; // log truncated/rotated
        if (size > offset) {
          const fd = openSync(filePath, 'r');
          try {
            const len = size - offset;
            const buf = Buffer.allocUnsafe(len);
            const bytesRead = readSync(fd, buf, 0, len, offset);
            offsets.set(name, offset + bytesRead);
            const text = (partialBuffers.get(name) ?? '') + buf.subarray(0, bytesRead).toString('utf8');
            const lines = text.split(/\r?\n/);
            const rem = lines.pop() ?? '';
            partialBuffers.set(name, rem);
            const prefix = multi ? `${servicePrefix(name)} ` : '';
            for (const line of lines) {
              log(`${prefix}${line}`);
            }
          } finally {
            closeSync(fd);
          }
        }
      }
      await sleep(300);
    }
  } finally {
    process.off('SIGINT', stopFollow);
    process.off('SIGTERM', stopFollow);
  }

  return 0;
}
