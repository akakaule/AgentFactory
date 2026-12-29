import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  createWriteStream,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
  type WriteStream,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  type Verdict,
} from '../state.js';
import { MAX_POLL_ERRORS, PartRestartTracker, REAL_CLOCK, sameRunningEntry, sameWaitingEntry, WAIT_POLL_MS, type RestartClock } from '../supervisor.js';
import { appendLogonOutcome } from '../windowsLogon.js';
import {
  LOG_TARGETS,
  SERVICE_NAMES,
  SUPERVISOR_NAMES,
  isSupervisorName,
  type LauncherState,
  type LogTarget,
  type ManagedProcessName,
  type ManagedProcessState,
  type RecordedProcess,
  type RestartRequest,
  type RunMode,
  type RuntimeState,
  type ServiceName,
  type ServiceSelectionOptions,
  type SupervisorName,
} from '../types.js';

export const DEFAULT_READY_TIMEOUT_MS = 60_000;

export interface LifecycleOptions extends ServiceSelectionOptions {
  rootDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  clock?: RestartClock | undefined;
  signal?: AbortSignal | undefined;
  background?: boolean | undefined;
  logon?: boolean | undefined;
  readyTimeoutMs?: number | undefined;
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
  service?: LogTarget | undefined;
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

async function waitForLock(rootDir: string, timeoutMs: number): Promise<CheckoutLock | null> {
  const deadline = performance.now() + timeoutMs;
  let lock = tryLock(rootDir);
  while (!lock) {
    const left = deadline - performance.now();
    if (left <= 0) return null;
    await sleep(Math.min(Math.ceil(left), LOCK_RETRY_MIN_MS + Math.floor(Math.random() * LOCK_RETRY_SPAN_MS)));
    lock = tryLock(rootDir);
  }
  return lock;
}

/** Gives the lock back once. Whoever looks at `hold` afterwards sees that it is no longer held. */
function giveBack(hold: { lock: CheckoutLock | null }): void { const { lock } = hold; hold.lock = null; lock?.release(); }

/** Runs a command while no other one holds the checkout lock; waits briefly with jittered retries before refusing. */
async function locked(rootDir: string, errLog: (line: string) => void, work: (state: RuntimeState, hold: { lock: CheckoutLock | null }) => Promise<number>, waitMs = LOCK_WAIT_MS): Promise<number> {
  const hold: { lock: CheckoutLock | null } = { lock: await waitForLock(rootDir, waitMs) };
  if (!hold.lock) { sayBusy(rootDir, errLog); return 1; }
  try { const state = readForChange(rootDir, errLog); return state ? await work(state, hold) : 1; }
  finally { giveBack(hold); }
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
function nothingRuns(rootDir: string, state: RuntimeState, errLog: (line: string) => void, ignoreLauncher = false): boolean {
  const all = ignoreLauncher ? Object.values(state.processes) : recordedEntries(state);
  const judged = judge(all.filter(isProcessEntry));
  const ours = judged.filter((found) => found.verdict === 'ours');
  const unverified = judged.filter((found) => found.verdict === 'unverified');
  if (ours.length + unverified.length === 0) {
    for (const { entry } of judged) removeEntry(rootDir, state, entry);
    for (const entry of all.filter((e) => !isProcessEntry(e))) removeEntry(rootDir, state, entry);
    if (state.request) { delete state.request; writeRuntimeState(rootDir, state); }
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

const LOG_DRAIN_TIMEOUT_MS = 500;
const logOpenMarker = (rootDir: string, name: ManagedProcessName, pid: number): string => `${serviceLogPath(rootDir, name)}.${pid}.open`;
async function waitForLogMarkers(markers: readonly string[], launcherPid: number): Promise<void> {
  const deadline = Date.now() + LOG_DRAIN_TIMEOUT_MS + 1_000;
  while (markers.some((m) => existsSync(m)) && isPidAlive(launcherPid) && Date.now() < deadline) await sleep(25);
}

export interface PipeHandle {
  done: Promise<void>;
  flush: () => void;
}

function endWriteStream(stream: WriteStream): Promise<void> {
  if (stream.closed || stream.destroyed || stream.errored) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      stream.off('close', done);
      stream.off('error', done);
      resolve();
    };
    stream.once('close', done);
    stream.once('error', done);
    if (!stream.writableEnded) stream.end();
  });
}

export function pipePrefixed(
  stream: NodeJS.ReadableStream | null,
  name: ManagedProcessName,
  logFile: WriteStream,
  writeOut?: (line: string) => void,
  now: () => number = () => Date.now(),
): PipeHandle {
  if (!stream) return { done: Promise.resolve(), flush: () => {} };
  const decoder = new StringDecoder('utf8');
  const prefix = servicePrefix(name);
  let buffer = '';
  let lineTime: string | undefined;
  let closed = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });

  const emit = (line: string, ts: string): void => {
    logFile.write(`${ts} ${line}\n`);
    writeOut?.(`${prefix} ${line}`);
  };

  const onData = (chunk: Buffer | string): void => {
    if (closed) return;
    const stamp = new Date(now()).toISOString();
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (lineTime === undefined && (text.length > 0 || chunk.length > 0)) lineTime = stamp;
    if (text.length === 0) return;
    buffer += text;
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      emit(line, lineTime ?? stamp);
      lineTime = undefined;
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf('\n');
    }
    if (lineTime === undefined && (buffer.length > 0 || (typeof chunk !== 'string' && chunk.length > 0 && chunk[chunk.length - 1]! >= 0x80))) {
      lineTime = stamp;
    }
  };

  const flush = (): void => {
    if (closed) return;
    closed = true;
    stream.off('data', onData);
    stream.off('end', flush);
    stream.off('close', flush);
    stream.off('error', flush);
    const tail = decoder.end();
    if (tail.length > 0) {
      buffer += tail;
      lineTime ??= new Date(now()).toISOString();
    }
    if (buffer.length > 0) {
      emit(buffer.replace(/\r$/, ''), lineTime ?? new Date(now()).toISOString());
      buffer = '';
    }
    lineTime = undefined;
    resolveDone();
  };

  stream.on('data', onData);
  stream.once('end', flush);
  stream.once('close', flush);
  stream.once('error', flush);
  return { done, flush };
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

async function preparePlan(opts: LifecycleOptions, log: (line: string) => void, errLog: (line: string) => void, skipBuild = false): Promise<{ plan: ResolvedRunPlan; mergedEnv: NodeJS.ProcessEnv } | null> {
  const { merged } = loadDotEnv(opts.rootDir, opts.env ?? process.env);
  const loaded = loadManifest(opts.rootDir, merged);
  const plan = resolveRunPlan(opts.rootDir, loaded.manifest, opts);
  if (!startable(loaded, plan, opts, log, errLog)) return null;
  if (!skipBuild) await prepareBuildIfNeeded(plan, opts, merged, log);
  ensureRuntimeDirs(opts.rootDir);
  return { plan, mergedEnv: merged };
}

function printStartFooter(plan: ResolvedRunPlan, log: (line: string) => void, boardUrl?: string): void {
  log('');
  if (boardUrl) log(`Board URL: ${paint(boardUrl, 'green')}  (auth: ${plan.authMode}, db: ${plan.dbPath})`);
  log(paint('Manage with: npm run status  |  npm run logs -- -f  |  npm run stop', 'dim'));
}

/** Start selected services in the foreground (or detached background when spawned by `af start`). */
export async function runUp(opts: LifecycleOptions): Promise<number> {
  const errLog = opts.errorLog ?? console.error;
  return locked(opts.rootDir, errLog, async (state, hold) => {
    if (!opts.background) return nothingRuns(opts.rootDir, state, errLog) ? runForeground(opts, hold, state) : 1;
    const osStart = readStartTimes([process.pid]).get(process.pid);
    if (!osStart) throw new Error(`No usable start time could be obtained for this process (PID ${process.pid}).`);
    const me: LauncherState = { name: 'af up', pid: process.pid, startedAt: state.launcher?.startedAt ?? new Date((opts.clock ?? REAL_CLOCK).now()).toISOString(), osStart, background: true, logFile: serviceLogPath(opts.rootDir, 'launcher') };
    if (!state.launcher?.background || !sameRecordedProcess(state.launcher, me)) { errLog('Background launcher entry no longer matches this process; exiting without starting.'); return 1; }
    if (!nothingRuns(opts.rootDir, state, errLog, true)) { removeEntry(opts.rootDir, state, me); return 1; }
    return runForeground(opts, hold, state, me);
  }, opts.background ? 30_000 : LOCK_WAIT_MS);
}

async function checkWebPort(port: number): Promise<string | null> {
  if (!(await isPortInUse(port))) return null;
  return (await probeBoardHealth(port)).ok
    ? `An AgentFactory board is already running at http://localhost:${port}. Run "npm run stop" first, or pass "--skip web" to start only supervisors.`
    : `Port ${port} is already in use by another process. Stop that process or choose another port with "--port <port>".`;
}

function boardUrlFor(processes: RuntimeState['processes'], verdicts: Map<ManagedProcessName, Verdict>, fallbackPort: number): string | undefined {
  const live = (n: ManagedProcessName): ManagedProcessState | undefined => {
    const e = processes[n], v = verdicts.get(n);
    return e && (e.status ?? 'running') === 'running' && e.pid > 0 && (v === 'ours' || v === 'unverified') ? e : undefined;
  };
  const w = live('web');
  if (!w) return undefined;
  return w.mode === 'dev' ? (live('web-client') ? 'http://localhost:5173' : undefined) : `http://localhost:${w.port ?? fallbackPort}`;
}

/** The work of `up`. It gives the lock back as soon as every part is started and recorded. */
async function runForeground(opts: LifecycleOptions, hold: { lock: CheckoutLock | null }, state: RuntimeState, presetLauncher?: LauncherState): Promise<number> {
  const log = opts.log ?? console.log;
  const errLog = opts.errorLog ?? console.error;
  const background = Boolean(presetLauncher);
  const dropPreset = (): void => { if (presetLauncher) removeEntry(opts.rootDir, state, presetLauncher); };
  const ready = await preparePlan(opts, log, errLog);
  if (!ready) { dropPreset(); return 1; }
  const { plan, mergedEnv } = ready;

  if (plan.services.includes('web')) {
    const portErr = await checkWebPort(plan.port);
    if (portErr) { errLog(portErr); dropPreset(); return 1; }
  }

  const mode: RunMode = plan.dev ? 'dev' : 'dist';
  log(
    paint(
      `Starting AgentFactory (${mode} mode${background ? ', background' : ''}) — services: [${plan.services.join(', ')}], db: ${plan.dbPath}`,
      'bold',
    ),
  );

  const clock = opts.clock ?? REAL_CLOCK;
  const stackMeta = { requests: true, mode, port: plan.port, dbPath: plan.dbPath, authMode: plan.authMode };
  let launcher = presetLauncher;
  if (!launcher) {
    const osStart = readStartTimes([process.pid]).get(process.pid);
    if (!osStart) throw new Error(`No usable start time could be obtained for this process (PID ${process.pid}).`);
    launcher = { name: 'af up', pid: process.pid, startedAt: new Date(clock.now()).toISOString(), osStart, ...stackMeta };
    setLauncher(opts.rootDir, state, launcher);
  }

  type ActivePart = StartedPart & { spec: CommandSpec; closeLog: () => Promise<void>; armed: boolean; suppressed?: boolean; exitedEarly?: { why: string; at: number } };
  type WaitEntry = { spec: CommandSpec; entry: ManagedProcessState; dueAt: number };
  type ExitInfo = { spec: CommandSpec; entry: ManagedProcessState; why: string; at: number };

  const children = new Map<ManagedProcessName, ActivePart>();
  const pendingLogs = new Map<ManagedProcessName, Promise<void>>();
  const drainLogs = (names?: readonly ManagedProcessName[]): Promise<unknown> => Promise.all(names ? names.map((n) => pendingLogs.get(n)).filter(Boolean) : [...pendingLogs.values()]);
  const earlyExited = new Set<ManagedProcessState>();
  const trackers = new Map<ManagedProcessName, PartRestartTracker>();
  const waiting = new Map<ManagedProcessName, WaitEntry>();
  const pendingExits = new Map<ManagedProcessName, ExitInfo>();
  const givenUp = new Set<ManagedProcessName>();
  let shuttingDown = false, startedAll = false, polling = false, pollErrors = 0, pollFailed = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let pollPromise: Promise<void> | undefined;
  let owedFail: { id: string; error: string } | undefined;
  let resolveDone: (() => void) | undefined;

  const stopPoll = (): void => { if (pollTimer !== undefined) { clearInterval(pollTimer); pollTimer = undefined; } };
  const dropWaits = (): ManagedProcessState[] => {
    const entries = [...waiting.values()].map((w) => w.entry);
    waiting.clear(); pendingExits.clear(); stopPoll();
    return entries;
  };
  const checkDone = (fromPoll = false): void => {
    if (!startedAll || polling || children.size > 0 || waiting.size > 0 || pendingExits.size > 0) return;
    if (shuttingDown || pollFailed) { stopPoll(); resolveDone?.(); return; }
    ensurePoll();
    if (!fromPoll) void pollTick();
  };
  const cancelChanged = (snap: RuntimeState): boolean => {
    const stillMe = sameRecordedProcess(snap.launcher, launcher);
    for (const [name, w] of [...waiting]) if (!stillMe || !sameWaitingEntry(snap.processes[name], w.entry)) waiting.delete(name);
    for (const [name, p] of [...pendingExits]) if (!stillMe || !sameRunningEntry(snap.processes[name], p.entry)) pendingExits.delete(name);
    return stillMe;
  };
  const ensurePoll = (): void => {
    if (!shuttingDown && !pollFailed && pollTimer === undefined && (startedAll || waiting.size > 0 || pendingExits.size > 0)) {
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
      earlyExited.delete(part.entry);
      if (!part.exitedEarly || shuttingDown) continue;
      const { why, at } = part.exitedEarly;
      log(`${servicePrefix(part.entry.name)} ${paint(`exited (${why})`, why === 'code 0' ? 'dim' : 'red')}`);
      queueExit({ spec: part.spec, entry: part.entry, why, at });
    }
  };

  const spawnForeground = (spec: CommandSpec, restarts = 0, configPath?: string): ActivePart => {
    const logPath = serviceLogPath(opts.rootDir, spec.name);
    const logStream = createWriteStream(logPath, { flags: 'a' });
    logStream.on('error', () => {});
    logStream.write(`\n--- started ${new Date(clock.now()).toISOString()} (mode=${mode}, ${background ? 'background' : 'foreground'}) ---\n`);

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outPipe = pipePrefixed(child.stdout, spec.name, logStream, background ? undefined : log, () => clock.now());
    const errPipe = pipePrefixed(child.stderr, spec.name, logStream, background ? undefined : errLog, () => clock.now());
    let marker: string | undefined;
    let closingLog: Promise<void> | undefined;
    const closeLog = (): Promise<void> => {
      if (closingLog) return closingLog;
      const p = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.all([outPipe.done, errPipe.done]),
            new Promise<void>((r) => { timer = setTimeout(r, LOG_DRAIN_TIMEOUT_MS); timer.unref?.(); }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        outPipe.flush();
        errPipe.flush();
        child.stdout?.destroy();
        child.stderr?.destroy();
        await endWriteStream(logStream);
      })().finally(() => {
        if (marker) { try { rmSync(marker, { force: true }); } catch { /* best effort */ } }
        if (pendingLogs.get(spec.name) === p) pendingLogs.delete(spec.name);
      });
      closingLog = p;
      pendingLogs.set(spec.name, p);
      return p;
    };

    let active: ActivePart | undefined;
    let settled = false;
    const onStop = (why: string, dim: boolean): void => {
      if (settled) return;
      settled = true;
      void closeLog();
      if (children.get(spec.name)?.child === child) children.delete(spec.name);
      if (!active || active.suppressed) return;
      if (shuttingDown) { forget(active.entry); return; }
      if (!active.armed) { active.exitedEarly = { why, at: clock.now() }; earlyExited.add(active.entry); checkDone(); return; }
      log(`${servicePrefix(spec.name)} ${paint(`exited (${why})`, dim ? 'dim' : 'red')}`);
      queueExit({ spec, entry: active.entry, why, at: clock.now() });
    };
    child.on('error', (err) => onStop(`spawn error: ${err.message}`, false));

    if (!child.pid) {
      void closeLog();
      throw new Error(`Failed to spawn ${spec.name}`);
    }
    marker = logOpenMarker(opts.rootDir, spec.name, child.pid);
    try { writeFileSync(marker, '', 'utf8'); } catch { /* best effort */ }
    const entry: ManagedProcessState = {
      name: spec.name,
      pid: child.pid,
      mode,
      startedAt: new Date(clock.now()).toISOString(),
      logFile: logPath,
      port: spec.name === 'web' ? plan.port : undefined,
      configPath: isSupervisorName(spec.name) ? (configPath ?? plan.configPaths[spec.name]) : undefined,
      foreground: true,
      status: 'running',
      restarts: restarts > 0 ? restarts : undefined,
    };
    active = { spec, child, entry, closeLog, armed: false };
    children.set(spec.name, active);
    if (!trackers.has(spec.name)) trackers.set(spec.name, new PartRestartTracker(clock.now()));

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

  const startServices = async (curState: RuntimeState, runPlan: ResolvedRunPlan, runEnv: NodeJS.ProcessEnv, spawned: ActivePart[]): Promise<{ ok: true } | { ok: false; aborted?: boolean; error: string; failedPart?: ManagedProcessName }> => {
    const spawnBatch = (s: CommandSpec): ActivePart => { if (shuttingDown) throw new Error('shutdown'); const p = spawnForeground(s, 0, isSupervisorName(s.name) ? runPlan.configPaths[s.name] : undefined); spawned.push(p); return p; };
    const [serverSpec, clientSpec] = runPlan.services.includes('web') ? expandServiceSpecs('web', runPlan, runEnv) : [];
    if (serverSpec) {
      const [web] = await startAndRecord(opts.rootDir, curState, [serverSpec], spawnBatch);
      if (shuttingDown) return { ok: false, aborted: true, error: 'shutdown' };
      const health = await waitForBoardHealth(runPlan.port, 15_000, () => !shuttingDown && lives(web!.child));
      if (shuttingDown) return { ok: false, aborted: true, error: 'shutdown' };
      if (!health.ok) return { ok: false, failedPart: 'web', error: `Web server failed to become healthy on http://localhost:${runPlan.port}: ${health.error ?? 'unknown error'}` };
      log(paint(`Board ready at http://localhost:${runPlan.port} (auth: ${runPlan.authMode})`, 'green'));
    }
    const supSpecs = runPlan.services.filter(isSupervisorName).flatMap((svc) => expandServiceSpecs(svc, runPlan, runEnv));
    if (shuttingDown) return { ok: false, aborted: true, error: 'shutdown' };
    await startAndRecord(opts.rootDir, curState, [...(clientSpec ? [clientSpec] : []), ...supSpecs], spawnBatch);
    if (shuttingDown) return { ok: false, aborted: true, error: 'shutdown' };
    if (clientSpec) log(paint('Vite dev client starting at http://localhost:5173', 'cyan'));
    return { ok: true };
  };

  const restoreSurvivors = (curState: RuntimeState): void => {
    for (const [name, part] of children) if (lives(part.child) && isPidAlive(part.entry.pid)) {
      part.suppressed = false;
      const cur = curState.processes[name];
      if (cur && sameRecordedProcess(cur, part.entry) && cur.status === 'stopping') cur.status = 'running';
    }
  };

  const handleRestartRequest = async (curState: RuntimeState, req: RestartRequest, newlySpawned: ActivePart[]): Promise<void> => {
    let reqEnv: NodeJS.ProcessEnv, reqPlan: ResolvedRunPlan | undefined;
    let stoppedAny = false;
    const saveReq = (status: RestartRequest['status'], error?: string, failedPart?: ManagedProcessName): void => {
      let msg = error;
      if (status === 'failed' && stoppedAny && reqPlan) {
        const down = reqPlan.services.filter((s) => { const a = children.get(s); return !(a && lives(a.child) && isPidAlive(a.entry.pid)) && !curState.processes[s]; });
        if (down.length > 0) msg = `${msg ?? 'Restart failed.'} Now stopped: ${down.join(', ')}. To start them again: npm run af -- restart ${down.join(' ')}.`;
      }
      Object.assign(req, { status, error: msg, failedPart });
      curState.request = req;
      try { writeRuntimeState(opts.rootDir, curState); }
      catch { if (status === 'failed') owedFail = { id: req.id, error: msg ?? 'Restart failed.' }; }
    };
    try {
      reqEnv = loadDotEnv(opts.rootDir, opts.env ?? process.env).merged;
      reqPlan = resolveRunPlan(opts.rootDir, loadManifest(opts.rootDir, reqEnv).manifest, { only: req.services, port: plan.port, db: plan.dbPath, authMode: plan.authMode, dev: plan.dev });
      const missing = missingConfigs(reqPlan);
      if (missing.length > 0) { saveReq('failed', `Missing supervisor config file(s): ${missing.map((s) => `${s}: ${reqPlan!.configPaths[s]}`).join(', ')}`); return; }
    } catch (err) { saveReq('failed', `Could not load configuration: ${(err as Error).message}`); return; }

    req.status = 'running'; curState.request = req; writeRuntimeState(opts.rootDir, curState);
    if (shuttingDown) return;

    try {
      const stopNames = expandStopTargets(reqPlan.services);
      const untracked = stopNames
        .map((n) => children.get(n))
        .filter((a): a is ActivePart => Boolean(a && lives(a.child) && (!curState.processes[a.entry.name] || !sameRecordedProcess(curState.processes[a.entry.name], a.entry))));
      if (untracked.length > 0) {
        saveReq('failed', `Cannot replace still-running child without a matching state entry: ${untracked.map((a) => `${a.entry.name} (PID ${a.entry.pid})`).join(', ')}. Nothing was stopped.`, untracked[0]!.entry.name);
        return;
      }
      if (reqPlan.services.includes('web')) {
        const curWeb = curState.processes['web'], activeWeb = children.get('web');
        const ownWebLive = Boolean(curWeb && ((activeWeb && lives(activeWeb.child) && sameRecordedProcess(curWeb, activeWeb.entry)) || (isProcessEntry(curWeb) && judgeOne(curWeb).verdict === 'ours')));
        if (!ownWebLive) {
          const portErr = await checkWebPort(reqPlan.port);
          if (portErr) { saveReq('failed', `${portErr} Nothing was stopped.`, 'web'); return; }
        }
      }
      const saved = new Map<ManagedProcessName, ActivePart>();
      for (const name of stopNames) { const active = children.get(name); if (active) { active.suppressed = true; saved.set(name, active); } }
      stoppedAny = true;
      const stopErrs: string[] = [];
      if (!(await stopParts(opts.rootDir, curState, stopNames, () => {}, (l) => stopErrs.push(l)))) {
        for (const [name, active] of saved) if (lives(active.child)) children.set(name, active);
        restoreSurvivors(curState);
        saveReq('failed', `${stopErrs.join('\n') || 'Could not stop existing process(es).'}\nNothing was started.`, stopNames.find((n) => curState.processes[n] !== undefined));
        return;
      }
      for (const old of saved.values()) void old.closeLog();
      await drainLogs(stopNames);
      for (const name of stopNames) {
        const old = saved.get(name);
        if (old && children.get(name)?.child === old.child) children.delete(name);
        waiting.delete(name); pendingExits.delete(name); givenUp.delete(name); trackers.delete(name);
        for (const e of [...earlyExited]) if (e.name === name) earlyExited.delete(e);
      }
      if (shuttingDown) return;

      const portErr = reqPlan.services.includes('web') ? await checkWebPort(reqPlan.port) : null;
      if (portErr) { saveReq('failed', portErr, 'web'); return; }

      const batch: ActivePart[] = [];
      let res: Awaited<ReturnType<typeof startServices>>;
      try { res = await startServices(curState, reqPlan, reqEnv, batch); }
      catch (err) {
        const closing: Promise<void>[] = [];
        for (const p of batch) {
          if (lives(p.child) && p.child.pid && isPidAlive(p.child.pid)) { if (curState.processes[p.entry.name]?.osStart) newlySpawned.push(p); }
          else { if (children.get(p.entry.name)?.child === p.child) children.delete(p.entry.name); closing.push(p.closeLog()); }
        }
        await Promise.all(closing);
        if (!shuttingDown) {
          const failedPart = batch.find((p) => !curState.processes[p.entry.name]?.osStart)?.entry.name
            ?? reqPlan.services.find((s) => !curState.processes[s]?.osStart)
            ?? reqPlan.services[0];
          saveReq('failed', (err as Error).message, failedPart);
        }
        return;
      }
      if (!res.ok) {
        if (res.aborted || shuttingDown) return;
        const web = batch.find((p) => p.entry.name === 'web');
        let extra = '';
        if (web) {
          web.suppressed = true;
          earlyExited.delete(web.entry);
          if (await endChild(web.child)) {
            if (children.get('web')?.child === web.child) children.delete('web');
            await web.closeLog();
            try { removeEntry(opts.rootDir, curState, web.entry); } catch { /* best effort */ }
          } else { web.suppressed = false; extra = ` Still running: web (PID ${web.entry.pid}).`; }
        }
        saveReq('failed', `${res.error}${extra}`, res.failedPart);
        return;
      }

      for (let waited = 0; waited < 500 && !shuttingDown; waited += 50) await sleep(50);
      if (shuttingDown) return;
      newlySpawned.push(...batch);
      const crashed = batch.find((p) => p.exitedEarly || !lives(p.child));
      if (crashed) {
        await crashed.closeLog();
        saveReq('failed', `${crashed.entry.name} exited immediately after start (${crashed.exitedEarly?.why ?? 'unknown'})`, crashed.entry.name);
      } else saveReq('done');
    } catch (err) {
      restoreSurvivors(curState);
      const msg = (err as Error).message;
      errLog(`Could not handle restart request (${msg}); continuing.`);
      saveReq('failed', msg);
    }
  };

  const pollTick = (): Promise<void> => {
    if (polling || shuttingDown) return pollPromise ?? Promise.resolve();
    polling = true;
    const run = (async (): Promise<void> => {
      const newlySpawned: ActivePart[] = [];
      let exitReady = false;
      try {
        const now = clock.now();
        const wantsExit = startedAll && children.size === 0 && waiting.size === 0 && pendingExits.size === 0;
        let hasWork = wantsExit || Boolean(owedFail) || pendingExits.size > 0 || [...waiting.values()].some((w) => now >= w.dueAt);
        if (!hasWork) {
          try {
            const snap = readRuntimeState(opts.rootDir);
            pollErrors = 0;
            const stillMe = cancelChanged(snap);
            hasWork = Boolean(stillMe && snap.request?.status === 'pending' && sameRecordedProcess(snap.request.launcher, launcher));
          } catch (err) { if (waiting.size > 0) onPollError('Could not read state file', err); return; }
          if (!hasWork) return;
        }
        let lock: CheckoutLock | null = null;
        try { lock = tryLock(opts.rootDir); }
        catch (err) { onPollError('Could not lock checkout', err); return; }
        if (!lock) {
          try {
            const snap = readRuntimeState(opts.rootDir);
            const stillMe = cancelChanged(snap);
            if (wantsExit && (!stillMe || snap.launcher?.stopping)) exitReady = true;
          } catch { /* busy lock; retry next poll */ }
          return;
        }
        try {
          let curState: RuntimeState;
          try { curState = readRuntimeState(opts.rootDir); pollErrors = 0; }
          catch (err) { onPollError('Could not read state file', err); return; }
          const stillMe = cancelChanged(curState);
          const flushOwed = (): void => {
            if (!owedFail) return;
            if (!stillMe || curState.request?.id !== owedFail.id) { owedFail = undefined; return; }
            restoreSurvivors(curState);
            curState.request = { ...curState.request, status: 'failed', error: owedFail.error };
            try { writeRuntimeState(opts.rootDir, curState); owedFail = undefined; } catch { /* retry next poll */ }
          };
          flushOwed();
          if (!owedFail && stillMe && curState.request?.status === 'pending' && sameRecordedProcess(curState.request.launcher, launcher)) {
            try { await handleRestartRequest(curState, curState.request, newlySpawned); }
            catch (err) {
              const msg = (err as Error).message;
              errLog(`Could not handle restart request (${msg}); continuing.`);
              owedFail = { id: curState.request.id, error: msg };
              flushOwed();
            }
          }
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
            await drainLogs([name]);
            if (shuttingDown) continue;
            try {
              await startAndRecord(opts.rootDir, curState, [w.spec], (s) => {
                const part = spawnForeground(s, tracker.restarts + 1, w.entry.configPath);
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
                else { if (children.get(name)?.child === p.child) children.delete(name); void p.closeLog(); }
              }
              if (stillAlive) errLog(`${servicePrefix(name)} ${paint(`could not restart: ${reason}`, 'red')}`);
              else recordGivenUp(curState, w.entry, tracker.restarts, `restart failed: ${reason}`, `gave up (restart failed: ${reason}); see ${w.entry.logFile}`);
            }
          }
          if (!shuttingDown && startedAll && newlySpawned.length === 0 && children.size === 0 && waiting.size === 0 && pendingExits.size === 0) {
            if (owedFail) { errLog(`Exiting with undelivered restart failure for request ${owedFail.id}: ${owedFail.error}`); owedFail = undefined; }
            if (stillMe) { try { removeEntry(opts.rootDir, curState, launcher); } catch { /* leave for next command */ } }
            exitReady = true;
          }
        } finally { lock.release(); }
      } finally {
        if (!shuttingDown && newlySpawned.length > 0) armParts(newlySpawned);
        polling = false;
        pollPromise = undefined;
        if (exitReady) { stopPoll(); resolveDone?.(); }
        else if (!shuttingDown) { ensurePoll(); checkDone(true); }
      }
    })();
    pollPromise = run;
    return run;
  };

  let shutdownPromise: Promise<void> | undefined;
  const stopAll = (signalName: string): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      const waitingEntries = dropWaits();
      if (pollPromise) await pollPromise;
      log(paint(`\nReceived ${signalName} — stopping ${children.size} service(s)...`, 'yellow'));
      for (const entry of [...waitingEntries, ...earlyExited]) forget(entry);
      earlyExited.clear();
      await Promise.all(
        [...children.values()].map(async ({ child, entry, closeLog }) => {
          const ended = await endChild(child);
          await closeLog();
          if (ended) forget(entry);
          else errLog(`${servicePrefix(entry.name)} still alive (PID ${entry.pid})`);
        }),
      );
      await drainLogs();
      forget(launcher);
      resolveDone?.();
    })();
    return shutdownPromise;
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
    if (opts.signal?.aborted || shuttingDown) { await stopAll('abort'); return 0; }
    const initialParts: ActivePart[] = [];
    const initRes = await startServices(state, plan, mergedEnv, initialParts);
    if (!initRes.ok) { if (initRes.aborted || shuttingDown) { await stopAll('abort'); return 0; } errLog(initRes.error); await stopAll('startup-failure'); return 1; }
    if (shuttingDown) { await stopAll('abort'); return 0; }
    if (background) { Object.assign(launcher, { ready: true, ...stackMeta }); setLauncher(opts.rootDir, state, launcher); }
    giveBack(hold);

    log(paint(background ? 'All services started in background.' : 'All services started. Press Ctrl+C to stop.', 'dim'));

    // Keep alive until no child lives and no restart is waiting
    await new Promise<void>((resolvePromise) => {
      resolveDone = resolvePromise;
      startedAll = true;
      armParts(initialParts);
      ensurePoll();
      checkDone();
    });

    return !shuttingDown && (givenUp.size > 0 || pollFailed) ? 1 : 0;
  } catch (err) {
    const wasShuttingDown = shuttingDown;
    await stopAll('startup-failure');
    if (wasShuttingDown) return 0;
    throw err;
  } finally {
    await drainLogs();
    for (const entry of dropWaits()) forget(entry);
    forget(launcher);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

const CHILD_OS_ENV_KEYS = ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'PATHEXT'];

function childEnvFor(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  if (!env) return process.env;
  const base: NodeJS.ProcessEnv = {};
  for (const k of CHILD_OS_ENV_KEYS) if (process.env[k] !== undefined) base[k] = process.env[k];
  return { ...base, ...env };
}

function backgroundUpArgs(opts: LifecycleOptions, plan: ResolvedRunPlan): string[] {
  const args = ['up', '--background', '--no-build', plan.dev ? '--dev' : '--no-dev'];
  if (opts.only?.length) args.push('--only', opts.only.join(','));
  if (opts.skip?.length) args.push('--skip', opts.skip.join(','));
  if (opts.port !== undefined) args.push('--port', String(opts.port));
  if (opts.db !== undefined) args.push('--db', opts.db);
  if (opts.authMode !== undefined) args.push('--auth', opts.authMode);
  const self = fileURLToPath(import.meta.url);
  return self.endsWith('.ts')
    ? ['--import', pathToFileURL(resolve(dirname(self), '../../../../node_modules/tsx/dist/loader.mjs')).href, resolve(dirname(self), '../index.ts'), ...args]
    : [resolve(dirname(self), '../index.js'), ...args];
}

/** Start selected services under one detached background `af up` launcher. */
export async function runStart(opts: LifecycleOptions): Promise<number> {
  const errs: string[] = [], baseErr = opts.errorLog ?? console.error;
  const errLog = opts.logon ? (line: string) => { errs.push(line); baseErr(line); } : baseErr;
  let code = 1;
  try { code = await locked(opts.rootDir, errLog, (state, hold) => (nothingRuns(opts.rootDir, state, errLog) ? startBackground({ ...opts, errorLog: errLog }, hold, state) : Promise.resolve(1))); }
  catch (err) { if (!opts.logon) throw err; errLog((err as Error).message); }
  if (opts.logon) {
    const already = code !== 0 && errs.some((l) => l.startsWith('Already running in ')) && !errs.some((l) => l.includes('not verified'));
    const tail = errs[1]?.startsWith('    ') ? errs[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) : undefined;
    appendLogonOutcome(opts.rootDir, code === 0 ? 'started' : already ? 'already running' : (tail ? `${errs[0]} (${tail})` : (errs[0] ?? `exited with code ${code}`)));
  }
  return code;
}

/** Truthful summary line for one part at the end of `af start`. */
export function describeStartedPart(name: ManagedProcessName, entry: ManagedProcessState | undefined, fallbackPort: number, verdict?: Verdict): string {
  const p = `  ${servicePrefix(name)}`;
  if (!entry) return `${p} ${paint('stopped', 'yellow')}`;
  if (entry.status === 'restarting' || entry.status === 'stopping') return `${p} ${paint(entry.status, 'yellow')}`;
  if (entry.status === 'given_up') return `${p} ${paint('given up', 'red')}`;
  const where = name === 'web' ? ` → http://localhost:${entry.port ?? fallbackPort}` : name === 'web-client' ? ' → http://localhost:5173' : '';
  return entry.pid > 0 && (verdict === 'ours' || verdict === 'unverified')
    ? `${p} ${paint('started', 'green')} (PID ${entry.pid}${verdict === 'unverified' ? ', start time not verified' : ''})${where}`
    : `${p} ${paint('exited; af up restarts it', 'yellow')}`;
}

/** Spawns detached `af up --background`, records it under `hold`, releases `hold`, then waits for ready. */
async function startBackground(opts: LifecycleOptions, hold: { lock: CheckoutLock | null }, state: RuntimeState, skipBuild = false): Promise<number> {
  const log = opts.log ?? console.log;
  const errLog = opts.errorLog ?? console.error;
  const ready = await preparePlan(opts, log, errLog, skipBuild);
  if (!ready) return 1;
  const { plan } = ready;
  const launcherLog = serviceLogPath(opts.rootDir, 'launcher');
  const fd = openSync(launcherLog, 'a');
  let child: ChildProcess;
  try {
    writeSync(fd, `\n--- af start ${new Date().toISOString()} ---\n`);
    child = spawn(process.execPath, backgroundUpArgs(opts, plan), { cwd: opts.rootDir, env: childEnvFor(opts.env), detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
  } finally { closeSync(fd); }
  if (!child.pid) throw new Error('Failed to spawn background launcher');

  let launcher: LauncherState;
  try {
    const osStart = readStartTimes([child.pid]).get(child.pid);
    if (!osStart) throw new Error(`no usable start time could be obtained for af up (PID ${child.pid})`);
    launcher = { name: 'af up', pid: child.pid, startedAt: new Date().toISOString(), osStart, background: true, ready: false, logFile: launcherLog };
    setLauncher(opts.rootDir, state, launcher);
  } catch (err) {
    await endChild(child);
    throw new Error(`Could not start and record af up: ${(err as Error).message.trim()}`);
  }
  giveBack(hold);

  const timeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let aborted = false, missing = false, replaced = false;
  const onStop = (): void => { aborted = true; };
  process.on('SIGINT', onStop); process.on('SIGTERM', onStop); opts.signal?.addEventListener('abort', onStop, { once: true });
  try {
    while (!aborted && Date.now() < deadline && lives(child)) {
      let snap: RuntimeState | undefined;
      try { snap = readRuntimeState(opts.rootDir); } catch { /* retry while child renames state */ }
      if (snap) {
        if (!snap.launcher) { missing = true; break; }
        if (!sameRecordedProcess(snap.launcher, launcher)) { replaced = true; break; }
        if (snap.launcher.ready === true && lives(child)) {
          const doneLock = await waitForLock(opts.rootDir, 2_000);
          if (aborted) { doneLock?.release(); break; }
          const doneFallback = (): number => { child.unref(); log(`  ${servicePrefix('launcher')} ${paint('running in background', 'green')} (PID ${launcher.pid}); see af status`); return 0; };
          if (!doneLock) { if (!lives(child)) { missing = true; break; } return doneFallback(); }
          try {
            let fresh: RuntimeState;
            try { fresh = readRuntimeState(opts.rootDir); } catch { if (!lives(child)) { missing = true; break; } return doneFallback(); }
            if (!fresh.launcher || !lives(child)) { missing = true; break; }
            if (!sameRecordedProcess(fresh.launcher, launcher)) { replaced = true; break; }
            const verdicts = new Map(judge(Object.values(fresh.processes).filter((e) => isProcessEntry(e) && (e.status ?? 'running') === 'running')).map((j) => [j.entry.name, j.verdict]));
            const names = new Set<ManagedProcessName>([...plan.services.flatMap((s): ManagedProcessName[] => (s === 'web' && plan.dev ? ['web', 'web-client'] : [s])), ...(Object.keys(fresh.processes) as ManagedProcessName[])]);
            child.unref();
            for (const name of names) log(describeStartedPart(name, fresh.processes[name], plan.port, verdicts.get(name)));
            log(`  ${servicePrefix('launcher')} ${paint('running in background', 'green')} (PID ${launcher.pid})`);
            printStartFooter(plan, log, boardUrlFor(fresh.processes, verdicts, plan.port));
            return 0;
          } finally { doneLock.release(); }
        }
      }
      await sleep(100);
    }
  } finally { process.off('SIGINT', onStop); process.off('SIGTERM', onStop); opts.signal?.removeEventListener('abort', onStop); }

  const why = aborted ? 'Startup interrupted.' : replaced ? 'Background launcher was replaced by another command.' : missing || !lives(child) ? 'The background launcher ended before it was ready.' : `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for services to become ready.`;
  if (lives(child)) await endChild(child);
  const lock = await waitForLock(opts.rootDir, 15_000);
  if (lock) {
    try {
      const cur = readRuntimeState(opts.rootDir);
      if (sameRecordedProcess(cur.launcher, launcher)) {
        const owned = Object.values(cur.processes).filter((e) => e.foreground).map((e) => e.name);
        const settled = owned.length > 0 ? await stopParts(opts.rootDir, cur, owned, () => {}, errLog) : true;
        await stopLauncher(opts.rootDir, cur, settled, () => {}, errLog);
      }
    } catch { /* leave unreadable state untouched */ } finally { lock.release(); }
  }
  errLog(why);
  const tail = readLastLines(launcherLog, 15);
  if (tail.length > 0) errLog(tail.map((l) => `    ${l}`).join('\n'));
  return 1;
}

const STARTING_BG_MSG = (pid: number): string =>
  `Background launcher (PID ${pid}) is still starting; wait until it is ready or run "npm run stop" to cancel it.`;

function refuseStartingBackground(rootDir: string, found: Judged<LauncherState> | undefined, errLog: (line: string) => void): boolean {
  if (!found || !found.entry.background || found.entry.ready === true) return false;
  if (found.verdict === 'ours') { errLog(STARTING_BG_MSG(found.entry.pid)); return true; }
  if (found.verdict === 'unverified') { sayUnverified(rootDir, [found], errLog); errLog(STARTING_BG_MSG(found.entry.pid)); return true; }
  return false;
}

function cancelPendingRequest(rootDir: string, state: RuntimeState, services: readonly ServiceName[] | undefined, log: (line: string) => void, errLog: (line: string) => void): boolean {
  const req = state.request;
  if (req?.status !== 'pending') return true;
  if (services && !req.services.some((s) => services.includes(s))) return true;
  delete state.request;
  try { writeRuntimeState(rootDir, state); }
  catch (err) { state.request = req; errLog(`Could not update ${stateFilePath(rootDir)}: ${(err as Error).message}. Nothing was stopped.`); return false; }
  log(`Cancelled pending restart for [${req.services.join(', ')}].`);
  return true;
}

/** Waits for `af up` to end after its parts stop, and ends a background launcher by verified PID and start time. */
async function stopLauncher(rootDir: string, state: RuntimeState, settled: boolean, log: (line: string) => void, errLog: (line: string) => void): Promise<boolean> {
  const { launcher } = state;
  if (!launcher) {
    if (settled && state.request) { delete state.request; writeRuntimeState(rootDir, state); }
    return settled;
  }
  let found = judgeOne(launcher);
  let markedStopping = false;
  if (found.verdict === 'ours') {
    if (launcher.background && !launcher.ready) await terminatePid(launcher.pid, 4000, () => judgeOne(launcher).verdict === 'ours');
    else {
      if (settled && !launcher.stopping) {
        launcher.stopping = true;
        markedStopping = true;
        try { writeRuntimeState(rootDir, state); } catch { markedStopping = false; delete launcher.stopping; }
      }
      for (let i = 0; i < 50 && isPidAlive(launcher.pid); i++) await sleep(100);
      found = judgeOne(launcher);
      if (found.verdict === 'ours' && launcher.background && settled) await terminatePid(launcher.pid, 4000, () => judgeOne(launcher).verdict === 'ours');
    }
    found = judgeOne(launcher);
  }
  if (found.verdict === 'gone' || found.verdict === 'another') {
    if (settled && state.request) delete state.request;
    removeEntry(rootDir, state, launcher);
    if (launcher.background) log(`  ${servicePrefix('launcher')} ${paint('stopped', 'green')} (PID ${launcher.pid})`);
    return settled;
  }
  if (markedStopping) { delete launcher.stopping; try { writeRuntimeState(rootDir, state); } catch { /* best effort */ } }
  if (found.verdict === 'unverified') sayUnverified(rootDir, [found], errLog);
  else errLog(`af up still runs (PID ${launcher.pid}, started ${launcher.startedAt}).${launcher.background ? '' : ' It was not ended; Ctrl+C in its terminal ends it.'}`);
  return false;
}

/** Stop all (or specified) running managed services. */
export async function runStop(opts: StopOptions): Promise<number> {
  const log = opts.log ?? console.log;
  const errLog = opts.errorLog ?? console.error;
  return locked(opts.rootDir, errLog, async (state) => {
    const named = opts.services?.length ? expandStopTargets(opts.services) : undefined;
    const launcherFound = named && state.launcher ? judgeOne(state.launcher) : undefined;
    if (refuseStartingBackground(opts.rootDir, launcherFound, errLog)) return 1;
    if (!cancelPendingRequest(opts.rootDir, state, opts.services, log, errLog)) return 1;
    const stopped = launcherFound?.verdict === 'ours' ? Object.values(state.processes).filter((e) => named!.includes(e.name) && e.foreground && isProcessEntry(e)) : [];
    const settled = await stopParts(opts.rootDir, state, named, log, errLog);
    if (stopped.length > 0) await waitForLogMarkers(stopped.filter((e) => !sameRecordedProcess(state.processes[e.name], e)).map((e) => logOpenMarker(opts.rootDir, e.name, e.pid)), state.launcher!.pid);
    return (named ? settled : await stopLauncher(opts.rootDir, state, settled, log, errLog)) ? 0 : 1;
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

/** Stop target services, optionally rebuild, and start them back up. */
export async function runRestart(opts: LifecycleOptions): Promise<number> {
  const errLog = opts.errorLog ?? console.error;
  return locked(opts.rootDir, errLog, (state, hold) => restartParts(opts, hold, state, errLog));
}

async function restartThroughLauncher(
  opts: LifecycleOptions,
  hold: { lock: CheckoutLock | null },
  state: RuntimeState,
  launcher: LauncherState,
  initialJudged: readonly Judged<ManagedProcessState>[],
  log: (line: string) => void,
  errLog: (line: string) => void,
): Promise<number> {
  if (!launcher.requests) {
    errLog(`The running ${launcher.background ? 'background' : 'foreground'} af up (PID ${launcher.pid}) is from an older build and cannot restart individual parts. ${launcher.background ? 'Run "npm run af -- restart" to replace it.' : 'Press Ctrl+C there and restart it.'}`);
    return 1;
  }
  const conflicts = [
    opts.dev !== undefined && launcher.mode !== undefined && (opts.dev ? 'dev' : 'dist') !== launcher.mode ? `--${opts.dev ? 'dev' : 'no-dev'} (running: ${launcher.mode})` : '',
    opts.port !== undefined && launcher.port !== undefined && opts.port !== launcher.port ? `--port ${opts.port} (running: ${launcher.port})` : '',
    opts.db !== undefined && launcher.dbPath !== undefined && resolve(opts.rootDir, opts.db) !== launcher.dbPath ? `--db ${opts.db} (running: ${launcher.dbPath})` : '',
    opts.authMode !== undefined && launcher.authMode !== undefined && opts.authMode !== launcher.authMode ? `--auth ${opts.authMode} (running: ${launcher.authMode})` : '',
  ].filter(Boolean);
  if (conflicts.length > 0) {
    errLog(`Cannot change stack settings on a running af up: ${conflicts.join(', ')}. ${launcher.background ? 'Run bare "npm run af -- restart" with the new flags.' : 'Press Ctrl+C in af up and start it again.'}`);
    return 1;
  }

  const checkPreflight = (cur: RuntimeState, judgedProcs?: readonly Judged<ManagedProcessState>[]): { plan: ResolvedRunPlan; mergedEnv: NodeJS.ProcessEnv } | null => {
    if (cur.launcher?.stopping) { errLog('The running af up is stopping; nothing was restarted.'); return null; }
    if (cur.request?.status === 'pending' && sameRecordedProcess(cur.request.launcher, launcher)) { errLog(`Another restart request is already pending for af up (PID ${launcher.pid}); try again shortly.`); return null; }
    const { merged } = loadDotEnv(opts.rootDir, opts.env ?? process.env);
    const loaded = loadManifest(opts.rootDir, merged);
    const plan = resolveRunPlan(opts.rootDir, loaded.manifest, { ...opts, port: launcher.port ?? opts.port, db: launcher.dbPath ?? opts.db, authMode: launcher.authMode ?? opts.authMode, dev: launcher.mode === 'dev' });
    if (plan.services.length === 0) { errLog('No services selected.'); return null; }
    const missing = missingConfigs(plan);
    if (missing.length > 0) { sayRefused(loaded, plan, missing, opts, errLog); errLog('Nothing was stopped.'); return null; }
    const targetNames = expandStopTargets(plan.services);
    const judged = judgedProcs ?? judge(Object.values(cur.processes).filter((e) => isProcessEntry(e) && targetNames.includes(e.name)));
    const unverified = judged.filter((j) => j.verdict === 'unverified' && targetNames.includes(j.entry.name));
    if (unverified.length > 0) { sayUnverified(opts.rootDir, unverified, errLog); errLog('Nothing was stopped and nothing was started.'); return null; }
    return { plan, mergedEnv: merged };
  };

  let pre = checkPreflight(state, initialJudged);
  if (!pre) return 1;
  let curState = state;
  if (!pre.plan.dev) {
    const bs = checkBuildState(opts.rootDir, pre.plan.services);
    if (opts.build || !bs.ready) {
      if (!opts.build && opts.noBuild) { await prepareBuildIfNeeded(pre.plan, opts, pre.mergedEnv, log); return 1; }
      if (opts.signal?.aborted) { errLog('Restart interrupted before request was published.'); return 1; }
      const targetNames = expandStopTargets(pre.plan.services);
      const snapTargets = (cur: RuntimeState): string => JSON.stringify(targetNames.map((n) => { const e = cur.processes[n]; return e ? [e.pid, e.osStart, e.status] : null; }));
      const beforeBuild = snapTargets(state);
      giveBack(hold);
      await prepareBuildIfNeeded(pre.plan, opts, pre.mergedEnv, log);
      hold.lock = await waitForLock(opts.rootDir, LOCK_WAIT_MS);
      if (!hold.lock) { sayBusy(opts.rootDir, errLog); return 1; }
      const fresh = readForChange(opts.rootDir, errLog);
      if (!fresh) return 1;
      curState = fresh;
      const freshTargetProcs = Object.values(curState.processes).filter((e) => isProcessEntry(e) && targetNames.includes(e.name));
      const rejudged = judge([launcher, ...freshTargetProcs]);
      if (!sameRecordedProcess(curState.launcher, launcher) || rejudged[0]?.verdict !== 'ours') { errLog('The running af up changed or ended during the build; nothing was restarted.'); return 1; }
      if (snapTargets(curState) !== beforeBuild) { errLog('Target service(s) changed during the build; nothing was restarted.'); return 1; }
      pre = checkPreflight(curState, rejudged.slice(1) as Judged<ManagedProcessState>[]);
      if (!pre) return 1;
    } else if (bs.stale) await prepareBuildIfNeeded(pre.plan, opts, pre.mergedEnv, log);
  }
  const { plan } = pre;
  if (opts.signal?.aborted) { errLog('Restart interrupted before request was published.'); return 1; }

  const req: RestartRequest = { id: randomUUID(), launcher: { pid: launcher.pid, startedAt: launcher.startedAt, osStart: launcher.osStart }, services: plan.services, status: 'pending' };
  curState.request = req;
  writeRuntimeState(opts.rootDir, curState);
  giveBack(hold);

  const printFail = (error: string, failedPart?: ManagedProcessName): number => {
    errLog(error);
    const logPath = failedPart ? serviceLogPath(opts.rootDir, failedPart) : launcher.logFile;
    if (logPath) { const tail = readLastLines(logPath, 15); if (tail.length > 0) errLog(tail.map((l) => `    ${l}`).join('\n')); }
    return 1;
  };

  const timeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let aborted = false, lastStatus: RestartRequest['status'] = 'pending';
  const onStop = (): void => { aborted = true; };
  process.on('SIGINT', onStop); process.on('SIGTERM', onStop); opts.signal?.addEventListener('abort', onStop, { once: true });
  try {
    while (!aborted && Date.now() < deadline) {
      let snap: RuntimeState | undefined;
      try { snap = readRuntimeState(opts.rootDir); } catch (err) { if (err instanceof StateFileError && !err.readFailed) { errLog(err.message); return 1; } }
      if (snap) {
        const cur = snap.request;
        if (cur?.id !== req.id) {
          const gone = !snap.launcher || !sameRecordedProcess(snap.launcher, launcher) || !isPidAlive(launcher.pid);
          errLog(gone ? 'Restart was cancelled because the launcher stopped.' : 'Restart was cancelled or superseded by another command; see af status.');
          return 1;
        }
        lastStatus = cur.status;
        if (cur.status === 'failed') return printFail(cur.error ?? 'Restart failed.', cur.failedPart);
        if (cur.status === 'done') {
          const targetNames = plan.services.flatMap((s): ManagedProcessName[] => (s === 'web' && plan.dev ? ['web', 'web-client'] : [s]));
          const liveTargets = targetNames.map((n) => snap.processes[n]).filter((e): e is ManagedProcessState => Boolean(e && isProcessEntry(e) && (e.status ?? 'running') === 'running'));
          const judged = judge([launcher, ...liveTargets]);
          const lVerdict = judged[0]?.verdict;
          if (lVerdict === 'unverified') { errLog(`Cannot verify whether af up (PID ${launcher.pid}) is still running; see af status.`); return 1; }
          if (!sameRecordedProcess(snap.launcher, launcher) || lVerdict !== 'ours') { errLog('The launcher ended right after restarting the service(s); see af status.'); return 1; }
          let after: RuntimeState | undefined;
          try { after = readRuntimeState(opts.rootDir); } catch { /* unreadable */ }
          if (!after || after.request?.id !== req.id || !sameRecordedProcess(after.launcher, launcher)) { errLog('Restart was superseded or the launcher changed while verifying completion; see af status.'); return 1; }
          const sameEntry = (a: ManagedProcessState | undefined, b: ManagedProcessState | undefined): boolean => a?.pid === b?.pid && a?.osStart === b?.osStart && a?.status === b?.status;
          const verdicts = new Map<ManagedProcessName, Verdict>(judged.slice(1).map((j) => [(j.entry as ManagedProcessState).name, j.verdict]));
          const changed = new Set(targetNames.filter((n) => !sameEntry(snap.processes[n], after.processes[n])));
          for (const name of targetNames) log(changed.has(name) ? `  ${servicePrefix(name)} ${paint('state changed while checking; see af status', 'yellow')}` : describeStartedPart(name, after.processes[name], plan.port, verdicts.get(name)));
          printStartFooter(plan, log, plan.services.includes('web') && !changed.has('web') && !changed.has('web-client') ? boardUrlFor(after.processes, verdicts, plan.port) : undefined);
          return 0;
        }
        if (!snap.launcher || !sameRecordedProcess(snap.launcher, launcher) || !isPidAlive(launcher.pid)) {
          try { const again = readRuntimeState(opts.rootDir); if (again.request?.id === req.id && again.request.status === 'failed') return printFail(again.request.error ?? 'Restart failed.', again.request.failedPart); } catch { /* ignore */ }
          return printFail(lastStatus === 'pending' ? `The launcher (PID ${launcher.pid}) ended before starting the restart.` : `The launcher (PID ${launcher.pid}) ended while restarting ${plan.services.join(', ')}; run af status to check what is running.`);
        }
      }
      await sleep(100);
    }
  } finally { process.off('SIGINT', onStop); process.off('SIGTERM', onStop); opts.signal?.removeEventListener('abort', onStop); }
  errLog(aborted ? 'Restart wait interrupted; accepted work may continue in af up. See af status.' : `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for restart; accepted, still working — see af status.`);
  return 1;
}

async function restartParts(opts: LifecycleOptions, hold: { lock: CheckoutLock | null }, state: RuntimeState, errLog: (line: string) => void): Promise<number> {
  const log = opts.log ?? console.log;
  const isNamed = Boolean(opts.only?.length);
  const allEntries = Object.values(state.processes);
  const nonProcs = allEntries.filter((entry) => !isProcessEntry(entry));
  const judgedAll = judge([...(state.launcher ? [state.launcher] : []), ...allEntries.filter(isProcessEntry)]);
  const launcherJudged = state.launcher ? (judgedAll[0] as Judged<LauncherState>) : undefined;
  const launcherAlive = launcherJudged?.verdict === 'ours';
  if (launcherJudged?.verdict === 'unverified') {
    sayUnverified(opts.rootDir, [launcherJudged], errLog);
    errLog(`Cannot tell whether af up still runs, so ${isNamed ? 'the restart' : 'a bare restart'} is refused. Nothing was stopped and nothing was started.`);
    return 1;
  }
  if (isNamed && refuseStartingBackground(opts.rootDir, launcherJudged, errLog)) return 1;
  const judgedProcs = (state.launcher ? judgedAll.slice(1) : judgedAll) as Judged<ManagedProcessState>[];
  if (isNamed && launcherAlive) return restartThroughLauncher(opts, hold, state, state.launcher!, judgedProcs, log, errLog);
  if (!isNamed && launcherAlive && !state.launcher?.background) {
    errLog(`af up is running in the foreground (PID ${state.launcher!.pid}). A bare restart will not move it to the background: press Ctrl+C there and run "npm start", run "npm run af -- restart <part>", or run "npm run stop" then "npm run af -- start".`);
    return 1;
  }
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
  const targets = isNamed ? expandStopTargets(plan.services) : undefined;
  if (isNamed && plan.services.length === 0) { errLog('No services selected.'); return 1; }
  const unverified = live.filter(({ verdict }) => verdict === 'unverified');
  if (unverified.length > 0) {
    sayUnverified(opts.rootDir, unverified, errLog);
    errLog('Nothing was stopped and nothing was started.');
    return 1;
  }
  const otherLive = isNamed ? live.filter(({ entry, verdict }) => verdict === 'ours' && !targets?.includes(entry.name)) : [];
  if (otherLive.length > 0) {
    errLog(`No launcher runs for this checkout; other part(s) run without one (${otherLive.map(({ entry }) => `${entry.name}: PID ${entry.pid}`).join(', ')}). Run bare "npm run af -- restart" to move them under a background launcher, or "npm run stop" then "npm run af -- start".`);
    errLog('Nothing was stopped and nothing was started.');
    return 1;
  }
  // A restart starts only what runs, so the start it ends with names no supervisor that is left out.
  // Said here, unless nothing runs: then that start brings up the whole stack and says it itself.
  // Nothing is said for services the caller named with --only.
  if (targetServices !== undefined) noteUnconfigured(loaded, plan, opts, log);

  log(paint('Restarting AgentFactory services...', 'bold'));
  if (isNamed) await prepareBuildIfNeeded(plan, opts, loadedEnv.merged, log);
  if (!isNamed && !cancelPendingRequest(opts.rootDir, state, undefined, log, errLog)) return 1;
  const settled = await stopParts(opts.rootDir, state, targets, log, errLog);
  if (!settled || (!isNamed && !(await stopLauncher(opts.rootDir, state, settled, log, errLog)))) {
    errLog('Nothing was started.');
    return 1;
  }

  return startBackground({ ...opts, only: isNamed ? plan.services : targetServices, dev: inferredDev }, hold, state, isNamed);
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
  const launcherJudged = runtimeState.launcher ? judgedAll[0] : undefined;
  const launcherAlive = launcherJudged?.verdict === 'ours';
  const launcherSummary = launcherJudged?.verdict === 'ours'
    ? { state: 'running' as const, pid: launcherJudged.entry.pid, background: Boolean(runtimeState.launcher!.background), ...(runtimeState.launcher!.background ? { ready: runtimeState.launcher!.ready === true } : {}), uptime: formatDuration(Date.now() - Date.parse(launcherJudged.entry.startedAt)), logFile: runtimeState.launcher!.logFile }
    : launcherJudged?.verdict === 'unverified'
      ? { state: 'unverified' as const, pid: launcherJudged.entry.pid, background: Boolean(runtimeState.launcher!.background), detail: whatWasFound(launcherJudged) }
      : null;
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

    const isFgMode = (entry: ManagedProcessState): boolean => Boolean(entry.foreground && launcherAlive && !runtimeState.launcher?.background);

    if (nonProc?.status === 'restarting' || nonProc?.status === 'given_up') {
      const restartingLive = nonProc.status === 'restarting' && launcherAlive;
      state = nonProc.status === 'given_up' ? 'given_up' : restartingLive ? 'restarting' : 'stopped';
      mode = isFgMode(nonProc) ? `${nonProc.mode} (fg)` : nonProc.mode;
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
      mode = isFgMode(info.entry) ? `${info.entry.mode} (fg)` : info.entry.mode;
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
    log(JSON.stringify({ port: plan.port, db: plan.dbPath, stateError, launcher: launcherSummary, health, services: rows }, null, 2));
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
  if (launcherSummary?.state === 'running') log(`Launcher: ${paint('running', 'green')} in ${launcherSummary.background ? 'background' : 'foreground'} (PID ${launcherSummary.pid}, uptime ${launcherSummary.uptime}${launcherSummary.background && !launcherSummary.ready ? ', starting' : ''}${launcherSummary.logFile ? `, log: ${launcherSummary.logFile}` : ''})`);
  else if (launcherSummary?.state === 'unverified') log(`Launcher: ${paint('unverified', 'yellow')} (PID ${launcherSummary.pid}, ${launcherSummary.detail})`);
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

  const targets: LogTarget[] = opts.service
    ? [opts.service]
    : LOG_TARGETS.filter((name) => existsSync(serviceLogPath(opts.rootDir, name)));

  if (targets.length === 0) {
    log('No log files found yet under .agentfactory/logs/. Start services with "npm start" or "npm run af -- start".');
    return 0;
  }

  const multi = targets.length > 1;
  const offsets = new Map<LogTarget, number>();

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

  const partialBuffers = new Map<LogTarget, string>();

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
