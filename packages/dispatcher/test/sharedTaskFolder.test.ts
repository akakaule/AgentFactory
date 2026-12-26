/**
 * Reproduction tests for two live workers sharing one task worktree folder
 * (`<repo>/.worktrees/<key>`). Uses real temp repos, real bare origins, real SQLite
 * board files, real MCP `get_next_task`/`task_git`/`submit_result`, and real child
 * processes that outlive their dispatcher.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openCore, killProcessTree } from '@agentfactory/core';
import { Dispatcher } from '../src/dispatcher.js';
import { makeConfig, makeDeps, makeFakeConsole, seedQueued } from './helpers.js';

type OpenedCore = ReturnType<typeof openCore>;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CORE_DIST_URL = pathToFileURL(join(REPO_ROOT, 'packages/core/dist/index.js')).href;
const MCP_SERVER_DIST_URL = pathToFileURL(join(REPO_ROOT, 'packages/mcp/dist/server.js')).href;
const MCP_PKG_URL = pathToFileURL(join(REPO_ROOT, 'packages/mcp/package.json')).href;
const DISPATCHER_DIST_URL = pathToFileURL(join(REPO_ROOT, 'packages/dispatcher/dist/dispatcher.js')).href;

const MINUTE = 60_000;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args],
    { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const samePath = (a: string, b: string): boolean => {
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
};

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 20_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function readJsonIfExists<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

const trackedPids = new Set<number>();
const trackedChildren = new Set<ChildProcess>();
const trackedCores: OpenedCore[] = [];
const trackedRoots: string[] = [];

function killPid(pid: number): void {
  if (!isPidAlive(pid)) return;
  try {
    killProcessTree({ pid, kill: (sig) => process.kill(pid, sig) }, 'SIGKILL');
  } catch {
    /* already exited */
  }
}

afterEach(async () => {
  for (const child of trackedChildren) {
    if (child.pid) killPid(child.pid);
  }
  trackedChildren.clear();
  for (const pid of trackedPids) killPid(pid);
  trackedPids.clear();
  for (const core of trackedCores.splice(0)) {
    try { core.close(); } catch { /* best effort */ }
  }
  // Brief settle so Windows releases open file handles before removing temp dirs.
  await new Promise((r) => setTimeout(r, 150));
  for (const root of trackedRoots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
  }
});

interface WorkerReady {
  pid: number;
  worker: string;
  worktree: string;
  branch: string;
  claimedAt: string;
  executionId: string;
}

interface LateWriteResult {
  pid: number;
  worktree: string;
  gitPushOk: boolean;
  gitPushError: string | null;
  gitPushHead: string | null;
  boardWriteIsError: boolean;
  boardWriteText: string;
}

/**
 * Real worker child script: claims its task through the real MCP `get_next_task` tool,
 * prepares the worktree through the real MCP `task_git` `prepare` action, writes `shared.txt`,
 * then stays alive until told to perform a late file overwrite + git push + fenced `submit_result`.
 */
function writeFakeWorkerScript(root: string): string {
  const scriptPath = join(root, 'fake-worker.mjs');
  writeFileSync(scriptPath, `
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { openCore } = await import(${JSON.stringify(CORE_DIST_URL)});
const { buildServer } = await import(${JSON.stringify(MCP_SERVER_DIST_URL)});
const mcpReq = createRequire(${JSON.stringify(MCP_PKG_URL)});
const { Client } = await import(pathToFileURL(mcpReq.resolve('@modelcontextprotocol/sdk/client/index.js')).href);
const { InMemoryTransport } = await import(pathToFileURL(mcpReq.resolve('@modelcontextprotocol/sdk/inMemory.js')).href);

const dbPath = process.env.AGENTFACTORY_DB;
const workspace = process.env.AGENTFACTORY_WORKSPACE;
const workerLabel = process.env.AGENTFACTORY_WORKER;
const taskKey = process.env.AGENTFACTORY_TASK_KEY;
const stage = process.env.AGENTFACTORY_STAGE || 'implementation';
const executionId = process.env.AGENTFACTORY_EXECUTION_ID || undefined;
const markerDir = process.env.AF_TEST_MARKER_DIR;
const tag = (process.env.AF_TEST_WORKER_TAG || workerLabel || ('pid-' + process.pid)).replace(/[^a-zA-Z0-9._-]/g, '_');

const readyFile = join(markerDir, tag + '.ready.json');
const lateGoFile = join(markerDir, tag + '.late.go');
const lateDoneFile = join(markerDir, tag + '.late.done.json');
const stopFile = join(markerDir, tag + '.stop');

const core = openCore(dbPath);
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
const server = buildServer(core, { defaultWorkspace: workspace, workerLabel, executionId, taskKey, stage });
const client = new Client({ name: 'test-worker', version: '0' });
await Promise.all([server.connect(serverT), client.connect(clientT)]);

const textOf = (res) => res.content?.[0]?.text ?? '';
const claimRes = await client.callTool({ name: 'get_next_task', arguments: {} });
if (claimRes.isError) {
  writeFileSync(join(markerDir, tag + '.error.json'), JSON.stringify({ pid: process.pid, error: textOf(claimRes) }));
  await client.close();
  core.close();
  process.exit(1);
}
const claimed = JSON.parse(textOf(claimRes));
if (!claimed || claimed.task === null) {
  writeFileSync(join(markerDir, tag + '.noclaim.json'), JSON.stringify({ pid: process.pid, raw: claimed }));
  await client.close();
  core.close();
  process.exit(0);
}

const prepRes = await client.callTool({ name: 'task_git', arguments: { action: 'prepare' } });
if (prepRes.isError) {
  writeFileSync(join(markerDir, tag + '.error.json'), JSON.stringify({ pid: process.pid, error: textOf(prepRes) }));
  await client.close();
  core.close();
  process.exit(1);
}
const prep = JSON.parse(textOf(prepRes));
const worktree = prep.worktree;
const branch = prep.branch;

writeFileSync(join(worktree, 'shared.txt'), 'written-by-' + tag + ':' + process.pid + '\\n');
writeFileSync(readyFile, JSON.stringify({
  pid: process.pid,
  worker: workerLabel,
  worktree,
  branch,
  claimedAt: claimed.claimedAt,
  executionId: executionId ?? null,
}));

let didLate = false;
const safety = setTimeout(async () => {
  try { await client.close(); } catch {}
  try { core.close(); } catch {}
  process.exit(0);
}, 90_000);

const timer = setInterval(async () => {
  if (existsSync(stopFile)) {
    clearInterval(timer);
    clearTimeout(safety);
    try { await client.close(); } catch {}
    try { core.close(); } catch {}
    process.exit(0);
  }
  if (!didLate && existsSync(lateGoFile)) {
    didLate = true;
    writeFileSync(join(worktree, 'shared.txt'), 'late-overwrite-from-' + tag + ':' + process.pid + '\\n');
    let gitPushOk = false;
    let gitPushError = null;
    let gitPushHead = null;
    try {
      const g = (...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args],
        { cwd: worktree, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      g('add', 'shared.txt');
      g('commit', '-m', 'chore: late commit from ' + tag);
      g('push', 'origin', 'HEAD:refs/heads/' + branch);
      gitPushHead = g('rev-parse', 'HEAD');
      gitPushOk = true;
    } catch (err) {
      gitPushError = String(err?.stderr || err?.message || err);
    }
    const commentRes = await client.callTool({
      name: 'add_comment',
      arguments: { key: taskKey, body: 'late board write from ' + tag },
    });
    writeFileSync(lateDoneFile, JSON.stringify({
      pid: process.pid,
      worktree,
      gitPushOk,
      gitPushError,
      gitPushHead,
      boardWriteIsError: Boolean(commentRes.isError),
      boardWriteText: textOf(commentRes),
    }));
  }
}, 50);
`, 'utf8');
  return scriptPath;
}

/**
 * Real dispatcher child process used in (a) so the test can kill it with SIGKILL
 * and prove the spawned worker child process outlives its dispatcher.
 */
function writeFakeDispatcherScript(root: string): string {
  const scriptPath = join(root, 'fake-dispatcher.mjs');
  writeFileSync(scriptPath, `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const { openCore, killProcessTree } = await import(${JSON.stringify(CORE_DIST_URL)});
const { Dispatcher } = await import(${JSON.stringify(DISPATCHER_DIST_URL)});

const dbPath = process.env.AF_TEST_DB;
const logDir = process.env.AF_TEST_LOGDIR;
const workerScript = process.env.AF_TEST_WORKER_SCRIPT;
const markerDir = process.env.AF_TEST_MARKER_DIR;
const dispReadyFile = process.env.AF_TEST_DISP_READY;

const core = openCore(dbPath);
const noop = () => ({ write: () => {}, end: () => {} });
const d = new Dispatcher(
  {
    db: dbPath,
    workspaces: ['ws'],
    excludeWorkspaces: [],
    maxConcurrent: 1,
    pollSeconds: 15,
    permissionMode: 'acceptEdits',
    claudeArgs: [],
    maxSessionMinutes: 60,
    sessionIdleMinutes: 15,
    maxAttempts: 3,
    staleClaimMinutes: 60,
    cleanupCancelled: true,
  },
  {
    core,
    spawn: (req) => spawn(process.execPath, [workerScript], {
      cwd: req.cwd,
      env: { ...req.env, AF_TEST_MARKER_DIR: markerDir },
      stdio: 'ignore',
      windowsHide: true,
    }),
    resolveClaude: () => process.execPath,
    resolveCodex: () => ({ command: process.execPath, args: [] }),
    mcp: { command: process.execPath, args: ['unused'] },
    openLog: noop,
    writeMcp: () => {},
    logDir,
    now: () => Date.now(),
    baseEnv: process.env,
    terminateProcessTree: killProcessTree,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    uuid: () => 'sess-disp-1',
    findTranscript: () => null,
    tailFile: () => null,
    readFile: () => null,
  },
);

await d.tick();
writeFileSync(dispReadyFile, JSON.stringify({ dispatcherPid: process.pid }));
setInterval(() => {}, 10_000);
`, 'utf8');
  return scriptPath;
}

interface Fixture {
  root: string;
  origin: string;
  clone: string;
  dbPath: string;
  logDir: string;
  markerDir: string;
  workerScript: string;
  dispatcherScript: string;
  board: OpenedCore;
  key: string;
}

function setupFixture(title: string): Fixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-shared-wt-')));
  trackedRoots.push(root);
  const origin = join(root, 'origin.git');
  const clone = join(root, 'clone');
  const dbPath = join(root, 'board.db');
  const logDir = join(root, 'logs');
  const markerDir = join(root, 'markers');
  mkdirSync(logDir, { recursive: true });
  mkdirSync(markerDir, { recursive: true });

  git(root, 'init', '--bare', origin);
  git(root, 'clone', origin, clone);
  writeFileSync(join(clone, 'shared.txt'), 'base\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-m', 'base');
  git(clone, 'push', 'origin', 'HEAD:main');
  git(clone, 'fetch', 'origin');

  const board = openCore(dbPath);
  trackedCores.push(board);
  board.createWorkspace({ name: 'ws', repoPath: clone });
  const key = seedQueued(board, 'ws', title);

  const workerScript = writeFakeWorkerScript(root);
  const dispatcherScript = writeFakeDispatcherScript(root);
  return { root, origin, clone, dbPath, logDir, markerDir, workerScript, dispatcherScript, board, key };
}

function makeRealSpawningDispatcher(f: Fixture, opts: { now?: () => number; staleClaimMinutes?: number } = {}) {
  const core = openCore(f.dbPath);
  trackedCores.push(core);
  const spawned: ChildProcess[] = [];
  const d = new Dispatcher(
    makeConfig({ db: f.dbPath, maxAttempts: 3, staleClaimMinutes: opts.staleClaimMinutes ?? 60 }),
    makeDeps(
      core,
      (req) => {
        const child = spawn(process.execPath, [f.workerScript], {
          cwd: req.cwd,
          env: { ...req.env, AF_TEST_MARKER_DIR: f.markerDir },
          stdio: 'ignore',
          windowsHide: true,
        });
        trackedChildren.add(child);
        if (child.pid) trackedPids.add(child.pid);
        spawned.push(child);
        return child;
      },
      {
        now: opts.now ?? (() => Date.now()),
        console: makeFakeConsole(),
        baseEnv: process.env,
        terminateProcessTree: killProcessTree,
      },
    ),
  );
  return { d, core, spawned };
}

async function triggerLateWriteAndAssertNoOverlap(f: Fixture, w1Tag: string, w1: WorkerReady, w2: WorkerReady): Promise<void> {
  const w1AliveWithW2 = isPidAlive(w1.pid);
  const w2Alive = isPidAlive(w2.pid);
  const sharedFolder = samePath(w1.worktree, w2.worktree);
  expect(w2Alive).toBe(true);

  let late: LateWriteResult | null = null;
  let fileAfterLateWrite = readFileSync(join(w2.worktree, 'shared.txt'), 'utf8');
  if (w1AliveWithW2) {
    writeFileSync(join(f.markerDir, `${w1Tag}.late.go`), 'go');
    late = await waitFor(
      () => readJsonIfExists<LateWriteResult>(join(f.markerDir, `${w1Tag}.late.done.json`)),
      20_000,
      'worker 1 late write',
    );
    fileAfterLateWrite = readFileSync(join(w2.worktree, 'shared.txt'), 'utf8');
  }

  expect(
    {
      w1AliveWhenW2EnteredFolder: w1AliveWithW2,
      sameWorktreeFolder: sharedFolder,
      w1OverwroteW2File: fileAfterLateWrite.startsWith('late-overwrite-from-'),
      w1PushedSameBranch: late?.gitPushOk ?? false,
      w1BoardWriteRefusedByFence: Boolean(late?.boardWriteIsError && late.boardWriteText.includes('not the current execution')),
    },
    'a second worker must not run in the same task worktree while the previous worker is still alive',
  ).toMatchObject({
    w1AliveWhenW2EnteredFolder: false,
    w1OverwroteW2File: false,
    w1PushedSameBranch: false,
  });
}

describe('two workers must not share one task folder (real processes and worktrees)', { timeout: 120_000 }, () => {
  it('(a) dispatcher killed with SIGKILL and started again must not put a second worker in the surviving worker folder', async () => {
    const f = setupFixture('Dispatcher killed');
    const dispReadyFile = join(f.markerDir, 'disp1.ready.json');
    const disp1 = spawn(process.execPath, [f.dispatcherScript], {
      cwd: f.root,
      env: {
        ...process.env,
        AF_TEST_DB: f.dbPath,
        AF_TEST_REPO: f.clone,
        AF_TEST_LOGDIR: f.logDir,
        AF_TEST_WORKER_SCRIPT: f.workerScript,
        AF_TEST_MARKER_DIR: f.markerDir,
        AF_TEST_DISP_READY: dispReadyFile,
      },
      stdio: 'ignore',
      windowsHide: true,
    });
    trackedChildren.add(disp1);
    if (disp1.pid) trackedPids.add(disp1.pid);

    await waitFor(() => readJsonIfExists<{ dispatcherPid: number }>(dispReadyFile), 20_000, 'dispatcher 1 tick');
    const w1Tag = `ws_${f.key}-a1`;
    const w1 = await waitFor(
      () => readJsonIfExists<WorkerReady>(join(f.markerDir, `${w1Tag}.ready.json`)),
      20_000,
      'worker 1 ready in worktree',
    );
    trackedPids.add(w1.pid);

    // Hard-kill dispatcher 1 so its stop() handler cannot run; worker 1 outlives it.
    process.kill(disp1.pid!, 'SIGKILL');
    await waitFor(() => !isPidAlive(disp1.pid!), 10_000, 'dispatcher 1 exit');
    expect(isPidAlive(w1.pid)).toBe(true);

    // Dispatcher 2 starts after staleClaimMinutes have elapsed with no dispatcher heartbeat.
    const disp2 = makeRealSpawningDispatcher(f, { now: () => Date.now() + 90 * MINUTE, staleClaimMinutes: 60 });
    await disp2.d.tick();
    if (disp2.spawned.length === 0) return; // guarded: refused to spawn while worker 1 still lives

    const w2Tag = `ws_${f.key}-a2`;
    const w2 = await waitFor(
      () => readJsonIfExists<WorkerReady>(join(f.markerDir, `${w2Tag}.ready.json`)),
      20_000,
      'worker 2 ready in worktree',
    );
    trackedPids.add(w2.pid);

    await triggerLateWriteAndAssertNoOverlap(f, w1Tag, w1, w2);
  });

  it('(b) stale claim released while an external worker still lives must not put a second worker in the same folder', async () => {
    const f = setupFixture('Stale claim while worker lives');
    const w1Tag = 'interactive-w1';
    const w1Child = spawn(process.execPath, [f.workerScript], {
      cwd: f.clone,
      env: {
        ...process.env,
        AGENTFACTORY_DB: f.dbPath,
        AGENTFACTORY_WORKSPACE: 'ws',
        AGENTFACTORY_WORKER: w1Tag,
        AGENTFACTORY_TASK_KEY: f.key,
        AGENTFACTORY_STAGE: 'implementation',
        AF_TEST_MARKER_DIR: f.markerDir,
        AF_TEST_WORKER_TAG: w1Tag,
      },
      stdio: 'ignore',
      windowsHide: true,
    });
    trackedChildren.add(w1Child);
    if (w1Child.pid) trackedPids.add(w1Child.pid);

    const w1 = await waitFor(
      () => readJsonIfExists<WorkerReady>(join(f.markerDir, `${w1Tag}.ready.json`)),
      20_000,
      'external worker 1 ready',
    );
    trackedPids.add(w1.pid);
    expect(isPidAlive(w1.pid)).toBe(true);

    // A running dispatcher sees the claim as stale and reaps it while worker 1 still lives.
    const disp = makeRealSpawningDispatcher(f, { now: () => Date.now() + 90 * MINUTE, staleClaimMinutes: 60 });
    await disp.d.tick();
    if (disp.spawned.length === 0) return; // guarded: refused to spawn while worker 1 still lives

    const w2Tag = `ws_${f.key}-a1`;
    const w2 = await waitFor(
      () => readJsonIfExists<WorkerReady>(join(f.markerDir, `${w2Tag}.ready.json`)),
      20_000,
      'worker 2 ready after stale reap',
    );
    trackedPids.add(w2.pid);

    await triggerLateWriteAndAssertNoOverlap(f, w1Tag, w1, w2);
  });

  it('(c) human releases a claim while the worker still lives must not put a second worker in the same folder', async () => {
    const f = setupFixture('Human releases claim');
    const disp1 = makeRealSpawningDispatcher(f);
    await disp1.d.tick();

    const w1Tag = `ws_${f.key}-a1`;
    const w1 = await waitFor(
      () => readJsonIfExists<WorkerReady>(join(f.markerDir, `${w1Tag}.ready.json`)),
      20_000,
      'worker 1 ready',
    );
    trackedPids.add(w1.pid);

    // Human clicks Reassign on the Live view (in_progress -> queued for this live session).
    const live = f.board.listLiveAgents().find((a) => a.key === f.key);
    expect(live).toBeDefined();
    f.board.updateStatus(f.key, 'queued', 'human', null, undefined, undefined, null, null, live!.agentSessionId);

    // Dispatcher 1 ticks and still leaves worker 1 alive (cancelCompletedSessions ignores human release).
    await disp1.d.tick();
    expect(isPidAlive(w1.pid)).toBe(true);

    // Another dispatcher (or a restarted dispatcher) picks up the re-queued task immediately.
    const disp2 = makeRealSpawningDispatcher(f);
    await disp2.d.tick();
    if (disp2.spawned.length === 0) return; // guarded: refused to spawn while worker 1 still lives

    const w2Tag = `ws_${f.key}-a2`;
    const w2 = await waitFor(
      () => readJsonIfExists<WorkerReady>(join(f.markerDir, `${w2Tag}.ready.json`)),
      20_000,
      'worker 2 ready after human release',
    );
    trackedPids.add(w2.pid);

    await triggerLateWriteAndAssertNoOverlap(f, w1Tag, w1, w2);
  });
});
