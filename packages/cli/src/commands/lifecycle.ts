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
import { tryLock, type CheckoutLock } from '../lock.js';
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
import { readStartTimes } from '../processStart.js';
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
  isProcessEntry,
  judge,
  readRuntimeState,
  recordedEntries,
  removeEntry,
  sameRecordedProcess,
  serviceLogPath,
  setLauncher,
  setProcessState,
  stateFilePath,
  StateFileError,
  writeRuntimeState,
  type Judged,
} from '../state.js';
import { MAX_POLL_ERRORS, PartRestartTracker, REAL_CLOCK, sameRunningEntry, sameWaitingEntry, WAIT_POLL_MS, type RestartClock } from '../supervisor.js';
import {
  ALL_MANAGED_NAMES,
  SERVICE_NAMES,
  SUPERVISOR_NAMES,
  isSupervisorName,
  type LauncherState,
  type ManagedProcessName,
  type ManagedProcessState,
  type RecordedProcess,
  type RunMode,
  type RuntimeState,
  type ServiceName,
  type ServiceSelectionOptions,
  type SupervisorName,
} from '../types.js';

export interface LifecycleOptions extends ServiceSelectionOptions {
  rootDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  clock?: RestartClock | undefined;
  signal?: AbortSignal | undefined;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
}

export interface StopOptions {
  rootDir: string;
  services?: ServiceName[] | undefined;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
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

function sayBusy(rootDir: string, errLog: (line: string) => void): void {
  errLog(`Another af command is at work in this checkout (${rootDir}). Nothing was done. Try again when it has finished, or press Ctrl+C there.`);
}

const PARTS_UNKNOWN = 'So it is not known which parts of this checkout run.';

/** The state for a command that changes it, or null, with the reason said, when it cannot be known. */
function readForChange(rootDir: string, errLog: (line: string) => void): RuntimeState | null {
  try {
    return readRuntimeState(rootDir);
  } catch (err) {
    if (!(err instanceof StateFileError)) throw err;
    errLog(err.message);
    errLog(`${PARTS_UNKNOWN} Nothing was started and nothing was stopped.`);
    errLog(`${err.readFailed ? 'Try again. If it stays so, make' : 'Make'} sure nothing of this checkout runs, then delete the file.`);
    return null;
  }
}

const LOCK_WAIT_MS = 4_000;
const LOCK_RETRY_MIN_MS = 150;
const LOCK_RETRY_SPAN_MS = 100;

/**
 * Runs a command that starts or stops parts while no other one does. Waits briefly when the lock
 * is busy (with jittered retries so two simultaneous commands do not collide repeatedly), then
 * refuses as before. It gets the state as read here: nobody else writes it while the lock is held.
 */
async function locked(rootDir: string, errLog: (line: string) => void, work: (state: RuntimeState) => Promise<number>): Promise<number> {
  const deadline = performance.now() + LOCK_WAIT_MS;
  let lock = tryLock(rootDir);
  while (!lock) {
    const left = deadline - performance.now();
    if (left <= 0) {
      sayBusy(rootDir, errLog);
      return 1;
    }
    await sleep(Math.min(Math.ceil(left), LOCK_RETRY_MIN_MS + Math.floor(Math.random() * LOCK_RETRY_SPAN_MS)));
    lock = tryLock(rootDir);
  }
  try {
    const state = readForChange(rootDir, errLog);
    return state ? await work(state) : 1;
  } finally {
    lock.release();
  }
}

function judgeOne<E extends RecordedProcess>(entry: E): Judged<E> {
  return judge([entry])[0]!;
}

/** What the state file and the system say of a process that is not verified. */
function whatWasFound({ entry, systemStart, readError }: Judged): string {
  const recorded = entry.osStart === undefined ? 'without a start time' : `with start time ${entry.osStart}`;
  if (readError !== undefined) return `recorded ${recorded}; its start time could not be read: ${readError}`;
  return `recorded ${recorded}; ${systemStart ? `the process with this id started ${systemStart}` : 'no usable start time could be obtained for it'}`;
}

/** Names what was found of processes that are neither ended nor replaced, and what a person can do. */
function sayUnverified(rootDir: string, found: readonly Judged[], errLog: (line: string) => void): void {
  errLog('Recorded for this checkout, but not verified as its process. It is not ended and not replaced:');
  for (const one of found) errLog(`  ${one.entry.name}: PID ${one.entry.pid}, entry written ${one.entry.startedAt}, ${whatWasFound(one)}`);
  errLog(`Make sure whether it is this checkout's part, and end it yourself if it is. Once nothing of this checkout runs, delete ${stateFilePath(rootDir)}.`);
}

/** Whether nothing of this checkout runs, which `up` and `start` need. Names what does. */
function nothingRuns(rootDir: string, state: RuntimeState, errLog: (line: string) => void): boolean {
  const all = recordedEntries(state);
  const judged = judge(all.filter(isProcessEntry));
  const ours = judged.filter((found) => found.verdict === 'ours');
  const unverified = judged.filter((found) => found.verdict === 'unverified');
  if (ours.length + unverified.length === 0) {
    for (const { entry } of judged) removeEntry(rootDir, state, entry);
    for (const entry of all.filter((e) => !isProcessEntry(e))) removeEntry(rootDir, state, entry);
    return true;
  }
  if (ours.length > 0) {
    errLog(`Already running in ${rootDir}:`);
    for (const { entry } of ours) errLog(`  ${entry.name}: PID ${entry.pid}, started ${entry.startedAt}`);
    errLog('To stop it: npm run stop. To replace or start one part: npm run af -- restart <part>.');
  }
  if (unverified.length > 0) sayUnverified(rootDir, unverified, errLog);
  errLog('Nothing was started.');
  return false;
}

interface StartedPart {
  child: ChildProcess;
  entry: ManagedProcessState;
}

/** Whether node still holds this child as running, so that its id cannot belong to another process. */
function lives(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/** Ends a child of this process. Returns whether it is gone. */
async function endChild(child: ChildProcess): Promise<boolean> {
  if (!child.pid || !lives(child)) return true;
  return (await terminatePid(child.pid, 4000, () => lives(child))) || !lives(child);
}

/**
 * Starts parts and records each by its id at once and then with the start time the system reports.
 * Nothing here waits in between, so node still holds the children and no id can have changed hands.
 * What cannot be recorded with a start time is ended again: no later command could stop it.
 */
async function startAndRecord(rootDir: string, state: RuntimeState, specs: readonly CommandSpec[], spawnPart: (spec: CommandSpec) => StartedPart): Promise<StartedPart[]> {
  const started: StartedPart[] = [];
  try {
    for (const spec of specs) {
      const part = spawnPart(spec);
      started.push(part);
      setProcessState(rootDir, state, part.entry);
    }
    if (started.length === 0) return started;
    const starts = readStartTimes(started.map(({ entry }) => entry.pid));
    let problem: unknown;
    for (const { entry } of started) {
      try {
        const start = starts.get(entry.pid);
        if (start === undefined && isPidAlive(entry.pid)) throw new Error(`no usable start time could be obtained for ${entry.name} (PID ${entry.pid})`);
        if (!start) continue; // it has ended already, which the caller looks for
        entry.osStart = start;
        setProcessState(rootDir, state, entry);
      } catch (err) {
        problem ??= err; // first record the others: one that cannot be ended below can then be stopped later
      }
    }
    if (problem) throw problem;
    return started;
  } catch (err) {
    const left: string[] = [];
    for (const { child, entry } of started) {
      if (!(await endChild(child))) left.push(`${entry.name} (PID ${entry.pid})`);
      else {
        try {
          removeEntry(rootDir, state, entry);
        } catch {
          // the entry of an ended process is found gone later; the next child must still be ended
        }
      }
    }
    const what = specs.map((spec) => spec.name).join(', ');
    throw new Error(`Could not start and record ${what}: ${(err as Error).message.trim()}${left.length > 0 ? ` Still running: ${left.join(', ')}.` : ''}`);
  }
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
  const errLog = opts.errorLog ?? console.error;
  const hold: { lock: CheckoutLock | null } = { lock: tryLock(opts.rootDir) };
  if (!hold.lock) {
    sayBusy(opts.rootDir, errLog);
    return 1;
  }
  try {
    const state = readForChange(opts.rootDir, errLog);
    return state && nothingRuns(opts.rootDir, state, errLog) ? await runForeground(opts, hold, state) : 1;
  } finally {
    giveBack(hold);
  }
}

/** Gives the lock back once. Whoever looks at `hold` afterwards sees that it is no longer held. */
function giveBack(hold: { lock: CheckoutLock | null }): void {
  const { lock } = hold;
  hold.lock = null;
  lock?.release();
}

/** The work of `up`. It gives the lock back as soon as every part is started and recorded. */
async function runForeground(opts: LifecycleOptions, hold: { lock: CheckoutLock | null }, state: RuntimeState): Promise<number> {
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

  const clock = opts.clock ?? REAL_CLOCK;
  const osStart = readStartTimes([process.pid]).get(process.pid);
  if (!osStart) throw new Error(`No usable start time could be obtained for this process (PID ${process.pid}).`);
  const launcher: LauncherState = { name: 'af up', pid: process.pid, startedAt: new Date(clock.now()).toISOString(), osStart };
  setLauncher(opts.rootDir, state, launcher);

  type ActivePart = StartedPart & { spec: CommandSpec; logStream: WriteStream; armed: boolean; exitedEarly?: { why: string; at: number } };
  type WaitEntry = { spec: CommandSpec; entry: ManagedProcessState; dueAt: number };
  type ExitInfo = { spec: CommandSpec; entry: ManagedProcessState; why: string; at: number };

  const children = new Map<ManagedProcessName, ActivePart>();
  const trackers = new Map<ManagedProcessName, PartRestartTracker>();
  const waiting = new Map<ManagedProcessName, WaitEntry>();
  const pendingExits = new Map<ManagedProcessName, ExitInfo>();
  const givenUp = new Set<ManagedProcessName>();
  let shuttingDown = false, startedAll = false, polling = false, pollErrors = 0, pollFailed = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let resolveDone: (() => void) | undefined;

  const stopPoll = (): void => { if (pollTimer !== undefined) { clearInterval(pollTimer); pollTimer = undefined; } };
  const dropWaits = (): ManagedProcessState[] => {
    const entries = [...waiting.values()].map((w) => w.entry);
    waiting.clear(); pendingExits.clear(); stopPoll();
    return entries;
  };
  const checkDone = (): void => {
    if (!polling && waiting.size === 0 && pendingExits.size === 0) stopPoll();
    if (startedAll && !polling && children.size === 0 && waiting.size === 0 && pendingExits.size === 0) { stopPoll(); resolveDone?.(); }
  };
  const cancelChanged = (snap: RuntimeState): boolean => {
    const stillMe = sameRecordedProcess(snap.launcher, launcher);
    for (const [name, w] of [...waiting]) if (!stillMe || !sameWaitingEntry(snap.processes[name], w.entry)) waiting.delete(name);
    for (const [name, p] of [...pendingExits]) if (!stillMe || !sameRunningEntry(snap.processes[name], p.entry)) pendingExits.delete(name);
    return stillMe;
  };
  const ensurePoll = (): void => {
    if (!shuttingDown && pollTimer === undefined && (waiting.size > 0 || pendingExits.size > 0)) {
      pollTimer = setInterval(() => void pollTick(), clock.pollMs ?? WAIT_POLL_MS);
    }
  };
  const onPollError = (what: string, err: unknown): void => {
    if (err instanceof StateFileError && !err.readFailed) { dropWaits(); pollFailed = true; errLog(`${what} (${err.message}); stopping restarts.`); return; }
    if (++pollErrors === 1) errLog(`${what} (${(err as Error).message}); retrying.`);
    if (pollErrors >= MAX_POLL_ERRORS && children.size === 0) { dropWaits(); pollFailed = true; errLog(`${what} failed ${pollErrors} times in a row with no running parts; giving up.`); }
  };
  const queueExit = (pending: ExitInfo): void => {
    if (shuttingDown) return;
    pendingExits.set(pending.spec.name, pending);
    ensurePoll();
    void pollTick();
  };

  // While another command holds the lock the state is its to write. The entry then stays, and that
  // command or the next one finds the process gone. Once this one has given the lock back, others may
  // have written since: the state is then read again, and nothing is written when that fails.
  const forget = (entry: LauncherState | ManagedProcessState): void => {
    let own: CheckoutLock | null = null;
    try {
      own = hold.lock ? null : tryLock(opts.rootDir);
      if (hold.lock || own) removeEntry(opts.rootDir, hold.lock ? state : readRuntimeState(opts.rootDir), entry);
    } catch {
      // an entry that stays is found gone later; failing here would leave the other parts alone
    } finally {
      own?.release();
    }
  };

  const armParts = (parts: readonly ActivePart[]): void => {
    for (const part of parts) {
      part.armed = true;
      if (!part.exitedEarly || shuttingDown) continue;
      const { why, at } = part.exitedEarly;
      log(`${servicePrefix(part.entry.name)} ${paint(`exited (${why})`, why === 'code 0' ? 'dim' : 'red')}`);
      queueExit({ spec: part.spec, entry: part.entry, why, at });
    }
  };

  const spawnForeground = (spec: CommandSpec, restarts = 0): ActivePart => {
    const logPath = serviceLogPath(opts.rootDir, spec.name);
    const logStream = createWriteStream(logPath, { flags: 'a' });
    logStream.on('error', () => {});
    logStream.write(`\n--- started ${new Date(clock.now()).toISOString()} (mode=${mode}, foreground) ---\n`);

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let active: ActivePart | undefined;
    let settled = false;
    const onStop = (why: string, dim: boolean): void => {
      if (settled) return;
      settled = true;
      logStream.end();
      if (children.get(spec.name)?.child === child) children.delete(spec.name);
      if (!active) return;
      if (shuttingDown) { forget(active.entry); return; }
      if (!active.armed) { active.exitedEarly = { why, at: clock.now() }; checkDone(); return; }
      log(`${servicePrefix(spec.name)} ${paint(`exited (${why})`, dim ? 'dim' : 'red')}`);
      queueExit({ spec, entry: active.entry, why, at: clock.now() });
    };
    child.on('error', (err) => onStop(`spawn error: ${err.message}`, false));

    if (!child.pid) {
      logStream.end();
      throw new Error(`Failed to spawn ${spec.name}`);
    }
    const entry: ManagedProcessState = {
      name: spec.name,
      pid: child.pid,
      mode,
      startedAt: new Date(clock.now()).toISOString(),
      logFile: logPath,
      port: spec.name === 'web' ? plan.port : undefined,
      configPath: isSupervisorName(spec.name) ? plan.configPaths[spec.name] : undefined,
      foreground: true,
      status: 'running',
      restarts: restarts > 0 ? restarts : undefined,
    };
    active = { spec, child, entry, logStream, armed: false };
    children.set(spec.name, active);
    if (!trackers.has(spec.name)) trackers.set(spec.name, new PartRestartTracker(clock.now()));

    pipePrefixed(child.stdout, spec.name, logStream, log);
    pipePrefixed(child.stderr, spec.name, logStream, errLog);

    child.on('exit', (code, signal) => onStop(signal ? `signal ${signal}` : `code ${code ?? 0}`, !signal && code === 0));

    return active;
  };

  const recordGivenUp = (curState: RuntimeState, entry: ManagedProcessState, restarts: number, lastExit: string, message: string): void => {
    try {
      setProcessState(opts.rootDir, curState, { ...entry, pid: 0, osStart: undefined, status: 'given_up', restarts, lastExit, nextRestartAt: undefined });
    } catch { /* best-effort when state cannot be written */ }
    givenUp.add(entry.name);
    log(`${servicePrefix(entry.name)} ${paint(message, 'red')}`);
  };

  const processExitLocked = (curState: RuntimeState, { spec, entry, why, at }: ExitInfo): void => {
    if (!sameRecordedProcess(curState.launcher, launcher) || !sameRunningEntry(curState.processes[spec.name], entry)) return;
    const tracker = trackers.get(spec.name) ?? new PartRestartTracker(at);
    trackers.set(spec.name, tracker);
    const decision = tracker.recordExit(at);
    if (decision.action === 'give_up') {
      recordGivenUp(curState, entry, decision.restarts, why, `gave up after ${decision.restarts} quick restarts (${why}); see ${entry.logFile}`);
      return;
    }
    const dueAt = at + decision.delayMs;
    const next: ManagedProcessState = { ...entry, pid: 0, osStart: undefined, status: 'restarting', restarts: tracker.restarts || undefined, lastExit: why, nextRestartAt: new Date(dueAt).toISOString() };
    setProcessState(opts.rootDir, curState, next);
    log(`${servicePrefix(spec.name)} ${paint(`restarting in ${formatDuration(decision.delayMs)} (attempt ${decision.attempt})`, 'yellow')}`);
    waiting.set(spec.name, { spec, entry: next, dueAt });
    ensurePoll();
  };

  const pollTick = async (): Promise<void> => {
    if (polling || shuttingDown) return;
    polling = true;
    const newlySpawned: ActivePart[] = [];
    try {
      const now = clock.now();
      const hasWork = pendingExits.size > 0 || [...waiting.values()].some((w) => now >= w.dueAt);
      if (!hasWork) {
        try { cancelChanged(readRuntimeState(opts.rootDir)); pollErrors = 0; }
        catch (err) { onPollError('Could not read state file', err); }
        return;
      }
      let lock: CheckoutLock | null = null;
      try { lock = tryLock(opts.rootDir); }
      catch (err) { onPollError('Could not lock checkout', err); return; }
      if (!lock) {
        try { cancelChanged(readRuntimeState(opts.rootDir)); } catch { /* busy lock; retry next poll */ }
        return;
      }
      try {
        let curState: RuntimeState;
        try { curState = readRuntimeState(opts.rootDir); pollErrors = 0; }
        catch (err) { onPollError('Could not read state file', err); return; }
        const stillMe = cancelChanged(curState);
        for (const [name, pending] of [...pendingExits]) {
          pendingExits.delete(name);
          if (!stillMe) continue;
          try { processExitLocked(curState, pending); }
          catch (err) { errLog(`${servicePrefix(name)} could not update state (${(err as Error).message}); not restarting`); }
        }
        for (const [name, w] of [...waiting]) {
          if (shuttingDown || !stillMe || clock.now() < w.dueAt) continue;
          waiting.delete(name);
          if (!sameWaitingEntry(curState.processes[name], w.entry)) continue;
          const tracker = trackers.get(name)!;
          const attemptSpawned: ActivePart[] = [];
          try {
            await startAndRecord(opts.rootDir, curState, [w.spec], (s) => {
              const part = spawnForeground(s, tracker.restarts + 1);
              attemptSpawned.push(part);
              return part;
            });
            tracker.recordStart(clock.now());
            newlySpawned.push(...attemptSpawned);
          } catch (err) {
            const reason = (err as Error).message;
            let stillAlive = false;
            for (const p of attemptSpawned) {
              if (lives(p.child) && p.child.pid && isPidAlive(p.child.pid)) stillAlive = true;
              else { if (children.get(name)?.child === p.child) children.delete(name); p.logStream.end(); }
            }
            if (stillAlive) errLog(`${servicePrefix(name)} ${paint(`could not restart: ${reason}`, 'red')}`);
            else recordGivenUp(curState, w.entry, tracker.restarts, `restart failed: ${reason}`, `gave up (restart failed: ${reason}); see ${w.entry.logFile}`);
          }
        }
      } finally { lock.release(); }
    } finally {
      if (newlySpawned.length > 0) armParts(newlySpawned);
      polling = false;
      ensurePoll();
      checkDone();
    }
  };

  const stopAll = async (signalName: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const waitingEntries = dropWaits();
    log(paint(`\nReceived ${signalName} — stopping ${children.size} service(s)...`, 'yellow'));
    for (const entry of waitingEntries) forget(entry);
    await Promise.all(
      [...children.values()].map(async ({ child, entry, logStream }) => {
        const ended = await endChild(child);
        logStream.end();
        if (ended) forget(entry);
        else errLog(`${servicePrefix(entry.name)} still alive (PID ${entry.pid})`);
      }),
    );
    forget(launcher);
    resolveDone?.();
  };

  const onSigint = (): void => {
    void stopAll('SIGINT').then(() => process.exit(0));
  };
  const onSigterm = (): void => {
    void stopAll('SIGTERM').then(() => process.exit(0));
  };
  const onAbort = (): void => {
    void stopAll('abort');
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (opts.signal?.aborted) { await stopAll('abort'); return 0; }
    const initialParts: ActivePart[] = [];
    const spawnInitial = (s: CommandSpec): ActivePart => { const p = spawnForeground(s); initialParts.push(p); return p; };
    // 1. Start web first (if selected) and wait for /health
    const [serverSpec, clientSpec] = plan.services.includes('web') ? expandServiceSpecs('web', plan, loadedEnv.merged) : [];
    if (serverSpec) {
      const [web] = await startAndRecord(opts.rootDir, state, [serverSpec], spawnInitial);
      const health = await waitForBoardHealth(plan.port, 15_000, () => lives(web!.child));
      if (!health.ok) {
        errLog(`Web server failed to become healthy on http://localhost:${plan.port}: ${health.error ?? 'unknown error'}`);
        await stopAll('startup-failure');
        return 1;
      }
      log(paint(`Board ready at http://localhost:${plan.port} (auth: ${plan.authMode})`, 'green'));
    }

    // 2. Start the Vite client (dev mode) and the supervisors
    const supervisorSpecs = plan.services.filter(isSupervisorName).flatMap((svc) => expandServiceSpecs(svc, plan, loadedEnv.merged));
    await startAndRecord(opts.rootDir, state, [...(clientSpec ? [clientSpec] : []), ...supervisorSpecs], spawnInitial);
    if (clientSpec) log(paint('Vite dev client starting at http://localhost:5173', 'cyan'));
    giveBack(hold);

    log(paint('All services started. Press Ctrl+C to stop.', 'dim'));

    // Keep alive until no child lives and no restart is waiting
    await new Promise<void>((resolvePromise) => {
      resolveDone = resolvePromise;
      startedAll = true;
      armParts(initialParts);
      checkDone();
    });

    return !shuttingDown && (givenUp.size > 0 || pollFailed) ? 1 : 0;
  } catch (err) {
    await stopAll('startup-failure');
    throw err;
  } finally {
    for (const entry of dropWaits()) forget(entry);
    forget(launcher);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Start selected services detached in the background, storing PIDs and logs under `.agentfactory/`.
 */
export async function runStart(opts: LifecycleOptions): Promise<number> {
  const errLog = opts.errorLog ?? console.error;
  return locked(opts.rootDir, errLog, async (state) => (nothingRuns(opts.rootDir, state, errLog) ? startDetached(opts, state) : 1));
}

/** The work of `start`, and of `restart` once it has stopped its parts. The caller holds the lock. */
async function startDetached(opts: LifecycleOptions, state: RuntimeState): Promise<number> {
  const log = opts.log ?? console.log;
  const errLog = opts.errorLog ?? console.error;
  const loadedEnv = loadDotEnv(opts.rootDir, opts.env ?? process.env);
  const loaded = loadManifest(opts.rootDir, loadedEnv.merged);
  const plan = resolveRunPlan(opts.rootDir, loaded.manifest, opts);

  if (!startable(loaded, plan, opts, log, errLog)) return 1;

  await prepareBuildIfNeeded(plan, opts, loadedEnv.merged, log);
  ensureRuntimeDirs(opts.rootDir);

  const mode: RunMode = plan.dev ? 'dev' : 'dist';
  let hadError = false;

  const spawnDetached = (spec: CommandSpec): StartedPart => {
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
      const entry: ManagedProcessState = {
        name: spec.name,
        pid: child.pid,
        mode,
        startedAt: new Date().toISOString(),
        logFile: logPath,
        port: spec.name === 'web' ? plan.port : undefined,
        configPath: isSupervisorName(spec.name) ? plan.configPaths[spec.name] : undefined,
        foreground: false,
      };
      return { child, entry };
    } finally {
      closeSync(fd);
    }
  };

  const specs: CommandSpec[] = [];

  // 1. Start web first (if selected)
  if (plan.services.includes('web')) {
    if (await isPortInUse(plan.port)) {
      const health = await probeBoardHealth(plan.port);
      if (!health.ok) {
        errLog(`Port ${plan.port} is already in use by another process. Stop it or pass "--port <port>".`);
        return 1;
      }
      log(`  ${servicePrefix('web')} ${paint(`already healthy externally at http://localhost:${plan.port}`, 'yellow')}`);
    } else {
      const [serverSpec, clientSpec] = expandServiceSpecs('web', plan, loadedEnv.merged);
      const [web] = await startAndRecord(opts.rootDir, state, [serverSpec!], spawnDetached);
      const { child, entry } = web!;
      const health = await waitForBoardHealth(plan.port, 15_000, () => lives(child));
      if (!health.ok) {
        errLog(`  ${servicePrefix('web')} ${paint('failed to become healthy', 'red')} (${health.error ?? 'unknown'})`);
        const tail = readLastLines(entry.logFile, 15);
        if (tail.length > 0) {
          errLog(tail.map((l) => `    ${l}`).join('\n'));
        }
        if (await endChild(child)) removeEntry(opts.rootDir, state, entry);
        else errLog(`  ${servicePrefix('web')} still alive (PID ${entry.pid})`);
        return 1;
      }
      log(`  ${servicePrefix('web')} ${paint('started', 'green')} (PID ${entry.pid}) → http://localhost:${plan.port}`);
      if (clientSpec) specs.push(clientSpec);
    }
  }

  // 2. Start the Vite client (dev mode) and the supervisors
  specs.push(...plan.services.filter(isSupervisorName).flatMap((svc) => expandServiceSpecs(svc, plan, loadedEnv.merged)));
  const started = await startAndRecord(opts.rootDir, state, specs, spawnDetached);

  // Brief startup verification so instant crashes surface immediately
  if (started.length > 0) {
    await sleep(500);
    for (const { child, entry } of started) {
      if (lives(child)) {
        const where = entry.name === 'web-client' ? ' → http://localhost:5173' : '';
        log(`  ${servicePrefix(entry.name)} ${paint('started', 'green')} (PID ${entry.pid})${where}`);
      } else {
        hadError = true;
        removeEntry(opts.rootDir, state, entry);
        errLog(`  ${servicePrefix(entry.name)} ${paint('exited immediately after start', 'red')}`);
        const tail = readLastLines(entry.logFile, 15);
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
  const errLog = opts.errorLog ?? console.error;
  return locked(opts.rootDir, errLog, async (state) => {
    const named = opts.services && opts.services.length > 0 ? expandStopTargets(opts.services) : undefined;
    const { launcher } = state;
    const settled = await stopParts(opts.rootDir, state, named, log, errLog);
    if (named || !launcher) return settled ? 0 : 1;

    // `af up` ends by itself when its parts have; nothing here ends it
    let found = judgeOne(launcher);
    if (found.verdict === 'ours') {
      for (let i = 0; i < 50 && isPidAlive(launcher.pid); i++) await sleep(100);
      found = judgeOne(launcher);
    }
    if (found.verdict === 'gone' || found.verdict === 'another') {
      removeEntry(opts.rootDir, state, launcher);
      return settled ? 0 : 1;
    }
    if (found.verdict === 'unverified') sayUnverified(opts.rootDir, [found], errLog);
    else errLog(`af up still runs (PID ${launcher.pid}, started ${launcher.startedAt}). It was not ended; Ctrl+C in its terminal ends it.`);
    return 1;
  });
}

/**
 * Stops the named parts, or all of them. The caller holds the lock. Each one is looked at right
 * before it is ended, and its entry goes only when it no longer runs. A write that fails is thrown
 * once all were looked at, so it keeps none of them from being ended. Returns whether none is left.
 */
async function stopParts(
  rootDir: string,
  state: RuntimeState,
  names: readonly ManagedProcessName[] | undefined,
  log: (line: string) => void,
  errLog: (line: string) => void,
): Promise<boolean> {
  const entries = Object.values(state.processes).filter((entry) => !names || names.includes(entry.name));
  if (entries.length === 0) {
    log(names ? 'No matching running services found.' : 'No AgentFactory services are currently tracked as running.');
    return true;
  }

  const nonProcs = entries.filter((entry) => !isProcessEntry(entry));
  const procs = entries.filter(isProcessEntry);
  const judged = judge(procs);
  const ours = judged.filter(({ verdict }) => verdict === 'ours');

  // Mark every verified running part as 'stopping' (and drop waiting/given_up entries) before
  // signalling anything, so a running af up never restarts a part that af stop is ending.
  if (ours.length > 0 || nonProcs.length > 0) {
    const prevStatus = ours.map(({ entry }) => [entry, entry.status] as const);
    for (const { entry } of ours) entry.status = 'stopping';
    for (const entry of nonProcs) delete state.processes[entry.name];
    try {
      writeRuntimeState(rootDir, state);
    } catch (err) {
      for (const [entry, status] of prevStatus) entry.status = status;
      for (const entry of nonProcs) state.processes[entry.name] = entry;
      errLog(`Could not update ${stateFilePath(rootDir)}: ${(err as Error).message}. Nothing was stopped.`);
      return false;
    }
    for (const entry of nonProcs) {
      const text = entry.status === 'restarting' ? `${paint('stopped', 'green')} (cancelled pending restart)` : 'cleared (was given up)';
      log(`  ${servicePrefix(entry.name)} ${text}`);
    }
  }

  const unverified: Judged[] = [];
  let writeError: unknown;
  let left = 0;

  for (let found of judged) {
    const { entry } = found;
    const say = (text: string): void => log(`  ${servicePrefix(entry.name)} ${text}`);
    if (found.verdict === 'ours') found = judgeOne(entry);
    if (found.verdict === 'gone') {
      say(`already stopped (PID ${entry.pid})`);
    } else if (found.verdict === 'another') {
      say(`not running: PID ${entry.pid} is a process that started ${found.systemStart}, the part started ${entry.osStart}. That process was left alone`);
    } else if (found.verdict === 'ours') {
      await terminatePid(entry.pid, 4000, () => judgeOne(entry).verdict === 'ours');
      found = judgeOne(entry);
      if (found.verdict === 'ours') {
        left++;
        errLog(`  ${servicePrefix(entry.name)} ${paint(`still alive (PID ${entry.pid})`, 'red')}`);
      } else if (found.verdict !== 'unverified') {
        say(`${paint('stopped', 'green')} (PID ${entry.pid})`);
      }
    }
    if (found.verdict === 'unverified') unverified.push(found);
    if (found.verdict === 'gone' || found.verdict === 'another') {
      try {
        removeEntry(rootDir, state, entry);
      } catch (err) {
        writeError ??= err;
      }
    }
  }

  if (unverified.length > 0) sayUnverified(rootDir, unverified, errLog);
  if (writeError) throw writeError;
  return left + unverified.length === 0;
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
  const errLog = opts.errorLog ?? console.error;
  return locked(opts.rootDir, errLog, (state) => restartParts(opts, state, errLog));
}

async function restartParts(opts: LifecycleOptions, state: RuntimeState, errLog: (line: string) => void): Promise<number> {
  const log = opts.log ?? console.log;
  const allEntries = Object.values(state.processes);
  const nonProcs = allEntries.filter((entry) => !isProcessEntry(entry));
  const judgedAll = judge([...(state.launcher ? [state.launcher] : []), ...allEntries.filter(isProcessEntry)]);
  const launcherJudged = state.launcher ? judgedAll[0] : undefined;
  const launcherAlive = launcherJudged?.verdict === 'ours';
  if (!(opts.only && opts.only.length > 0) && launcherJudged?.verdict === 'unverified') {
    sayUnverified(opts.rootDir, [launcherJudged], errLog);
    errLog('Cannot tell whether af up still runs, so a bare restart is refused. Nothing was stopped and nothing was started.');
    return 1;
  }
  const judgedProcs = (state.launcher ? judgedAll.slice(1) : judgedAll) as Judged<ManagedProcessState>[];
  const live = judgedProcs.filter(({ verdict }) => verdict === 'ours' || verdict === 'unverified');
  const active = [
    ...live.filter(({ entry }) => entry.status !== 'stopping').map(({ entry }) => entry),
    ...(launcherAlive
      ? [...judgedProcs.filter(({ entry, verdict }) => (entry.status ?? 'running') === 'running' && (verdict === 'gone' || verdict === 'another')).map(({ entry }) => entry), ...nonProcs.filter((e) => e.status === 'restarting')]
      : []),
  ];

  const runningServices: ServiceName[] = SERVICE_NAMES.filter((s) => active.some((entry) => expandStopTargets([s]).includes(entry.name)));
  const inferredDev = opts.dev === undefined && active.length > 0 ? active.some((entry) => entry.mode === 'dev') : opts.dev;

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
  const targets = targetServices && expandStopTargets(targetServices);
  const unverified = live.filter(({ entry, verdict }) => verdict === 'unverified' && targets?.includes(entry.name));
  if (unverified.length > 0) {
    sayUnverified(opts.rootDir, unverified, errLog);
    errLog('Nothing was stopped and nothing was started.');
    return 1;
  }
  // A restart starts only what runs, so the start it ends with names no supervisor that is left out.
  // Said here, unless nothing runs: then that start brings up the whole stack and says it itself.
  // Nothing is said for services the caller named with --only.
  if (targetServices !== undefined) noteUnconfigured(loaded, plan, opts, log);

  log(paint('Restarting AgentFactory services...', 'bold'));
  if (!(await stopParts(opts.rootDir, state, targets, log, errLog))) {
    errLog('Nothing was started.');
    return 1;
  }

  return startDetached({ ...opts, only: targetServices, dev: inferredDev }, state);
}

export interface ServiceStatusRow {
  name: ManagedProcessName;
  enabled: boolean;
  state: 'running' | 'restarting' | 'given_up' | 'external' | 'stopped' | 'crashed' | 'unverified' | 'unknown';
  pid: number | null;
  uptime: string;
  mode: string;
  detail: string;
  restarts?: number | undefined;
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
  let runtimeState: RuntimeState = { version: 1, processes: {} };
  let stateError: string | undefined;
  try {
    runtimeState = readRuntimeState(opts.rootDir);
  } catch (err) {
    if (!(err instanceof StateFileError)) throw err;
    stateError = err.message;
  }
  const allRecorded = Object.values(runtimeState.processes);
  const nonProcs = allRecorded.filter((entry) => !isProcessEntry(entry));
  const procs = allRecorded.filter(isProcessEntry);
  const judgedAll = judge([...(runtimeState.launcher ? [runtimeState.launcher] : []), ...procs]);
  const launcherAlive = runtimeState.launcher !== undefined && judgedAll[0]?.verdict === 'ours';
  const judged = (runtimeState.launcher ? judgedAll.slice(1) : judgedAll) as Judged<ManagedProcessState>[];
  const findPart = (name: ManagedProcessName): Judged<ManagedProcessState> | undefined => judged.find(({ entry }) => entry.name === name);
  const findNonProc = (name: ManagedProcessName): ManagedProcessState | undefined => nonProcs.find((entry) => entry.name === name);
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
  if (findPart('web-client') || findNonProc('web-client')) namesToShow.push('web-client');
  namesToShow.push(...SUPERVISOR_NAMES);

  for (const name of namesToShow) {
    const nonProc = findNonProc(name);
    const info = findPart(name);
    const enabled =
      name === 'web'
        ? manifest.services.web.enabled
        : name === 'web-client'
          ? Boolean(info || nonProc)
          : manifest.services[name].enabled;

    let state: ServiceStatusRow['state'] = stateError === undefined ? 'stopped' : 'unknown';
    let pid: number | null = null;
    let uptime = '-';
    let mode = '-';
    let detail = '';
    let restarts: number | undefined;

    if (nonProc?.status === 'restarting' || nonProc?.status === 'given_up') {
      const restartingLive = nonProc.status === 'restarting' && launcherAlive;
      state = nonProc.status === 'given_up' ? 'given_up' : restartingLive ? 'restarting' : 'stopped';
      mode = nonProc.foreground ? `${nonProc.mode} (fg)` : nonProc.mode;
      restarts = nonProc.restarts;
      const waitMs = nonProc.nextRestartAt ? Math.max(0, Date.parse(nonProc.nextRestartAt) - Date.now()) : 0;
      detail =
        nonProc.status === 'given_up'
          ? nonProc.lastExit?.startsWith('restart failed:')
            ? `gave up (${nonProc.lastExit})`
            : `gave up after ${restarts ?? 0} quick restarts${nonProc.lastExit ? ` (${nonProc.lastExit})` : ''}`
          : restartingLive
            ? `restart #${(restarts ?? 0) + 1} in ${formatDuration(waitMs)}${nonProc.lastExit ? ` (last exit: ${nonProc.lastExit})` : ''}`
            : 'restart interrupted';
    } else if (info?.verdict === 'ours') {
      state = 'running';
      pid = info.entry.pid;
      uptime = formatDuration(Date.now() - Date.parse(info.entry.startedAt));
      mode = info.entry.foreground ? `${info.entry.mode} (fg)` : info.entry.mode;
      restarts = info.entry.restarts;
    } else if (info && !(info.entry.status === 'stopping' && info.verdict === 'gone')) {
      state = info.verdict === 'unverified' ? 'unverified' : 'crashed';
      pid = info.entry.pid;
      mode = info.entry.mode;
      detail =
        info.verdict === 'gone'
          ? `stale PID ${pid} (check logs)`
          : info.verdict === 'another'
            ? `PID ${pid} is another process, started ${info.systemStart} (check logs)`
            : whatWasFound(info);
    }

    const runningSuffix =
      state === 'running'
        ? `${restarts ? ` · ${restarts} restart${restarts === 1 ? '' : 's'}` : ''}${info?.entry.status === 'stopping' ? ' · stopping' : ''}`
        : '';

    if (name === 'web') {
      // which build answers on the port: the one the board process loaded when it started
      const build = health.buildVersion ? ` · AgentFactory ${versionLabel(health.buildVersion)}` : '';
      if (state === 'stopped' && health.ok) {
        state = 'external';
        detail = `http://localhost:${plan.port} (healthy, started outside af)${build}`;
      } else if (state === 'unknown' && health.ok) {
        detail = `http://localhost:${plan.port} (healthy)${build}`;
      } else if (state === 'running') {
        detail = health.ok
          ? `http://localhost:${plan.port} (healthy, auth: ${plan.authMode})${build}${runningSuffix}`
          : `http://localhost:${plan.port} (starting/unhealthy)${runningSuffix}`;
      } else if (!detail) {
        detail = `port ${plan.port} (${enabled ? 'enabled' : 'disabled'})`;
      }
    } else if (name === 'web-client') {
      if (state === 'running') detail = `http://localhost:5173 (Vite dev)${runningSuffix}`;
    } else {
      const hb = heartbeats.get(name);
      const hbText = hb ? heartbeatText(hb) : '';
      if (!detail) {
        const cfg = plan.configPaths[name];
        const cfgOk = existsSync(cfg);
        detail = `${enabled ? 'enabled' : 'disabled'}${cfgOk ? '' : ' (no config)'}${hbText}${runningSuffix}`;
      } else {
        detail += hbText + runningSuffix;
      }
    }

    rows.push({ name, enabled, state, pid, uptime, mode, detail, ...(restarts !== undefined ? { restarts } : {}) });
  }

  if (opts.json) {
    log(JSON.stringify({ port: plan.port, db: plan.dbPath, stateError, health, services: rows }, null, 2));
    return rows;
  }

  const colorState = (s: ServiceStatusRow['state']): string => {
    switch (s) {
      case 'running':
        return paint('running', 'green');
      case 'restarting':
        return paint('restarting', 'yellow');
      case 'given_up':
        return paint('given up', 'red');
      case 'external':
        return paint('external', 'cyan');
      case 'crashed':
        return paint('crashed', 'red');
      case 'unverified':
        return paint('unverified', 'yellow');
      case 'unknown':
        return paint('unknown', 'yellow');
      case 'stopped':
        return paint('stopped', 'dim');
    }
  };

  log('');
  if (stateError !== undefined) log(`${stateError}\n${PARTS_UNKNOWN}\n`);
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
