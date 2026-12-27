/**
 * End-to-end tests proving two live workers never share one task worktree folder
 * (`<repo>/.worktrees/<key>`). Uses real temp repos, real bare origins, real SQLite
 * board files, real MCP `get_next_task`/`task_git`/`submit_result`, and real child processes.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openCore, killProcessTree, isPidAlive, judge } from '@agentfactory/core';
import { Dispatcher } from '../src/dispatcher.js';
import { FOLDER_WAIT_PREFIX } from '../src/folderGuard.js';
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

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 60_000, label = 'condition'): Promise<T> {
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
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return null; }
}

const trackedPids = new Set<number>();
const trackedChildren = new Set<ChildProcess>();
const trackedCores: OpenedCore[] = [];
const trackedRoots: string[] = [];

function killPid(pid: number): void {
  if (!isPidAlive(pid)) return;
  try { killProcessTree({ pid, kill: (sig) => process.kill(pid, sig) }, 'SIGKILL'); } catch { /* exited */ }
}

afterEach(async () => {
  for (const child of trackedChildren) if (child.pid) killPid(child.pid);
  trackedChildren.clear();
  for (const pid of trackedPids) killPid(pid);
  trackedPids.clear();
  for (const core of trackedCores.splice(0)) try { core.close(); } catch { /* best effort */ }
  await new Promise((r) => setTimeout(r, 150));
  for (const root of trackedRoots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
  }
});

interface WorkerReady { pid: number; worker: string; worktree: string; branch: string; claimedAt: string; executionId: string | null; }
interface SubmitDone { pid: number; gitPushOk: boolean; submitIsError: boolean; submitText: string; }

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
const submitGoFile = join(markerDir, tag + '.submit.go');
const submitDoneFile = join(markerDir, tag + '.submit.done.json');
const stopFile = join(markerDir, tag + '.stop');

const core = openCore(dbPath);
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
const server = buildServer(core, { defaultWorkspace: workspace, workerLabel, executionId, taskKey, stage });
const client = new Client({ name: 'test-worker', version: '0' });
await Promise.all([server.connect(serverT), client.connect(clientT)]);

const textOf = (res) => res.content?.[0]?.text ?? '';
const claimRes = await client.callTool({ name: 'get_next_task', arguments: {} });
if (claimRes.isError) { await client.close(); core.close(); process.exit(1); }
const claimed = JSON.parse(textOf(claimRes));
if (!claimed || claimed.task === null) { await client.close(); core.close(); process.exit(0); }

const prepRes = await client.callTool({ name: 'task_git', arguments: { action: 'prepare' } });
if (prepRes.isError) { await client.close(); core.close(); process.exit(1); }
const prep = JSON.parse(textOf(prepRes));
const worktree = prep.worktree;
const branch = prep.branch;

writeFileSync(join(worktree, 'shared.txt'), 'written-by-' + tag + ':' + process.pid + '\\n');
writeFileSync(readyFile, JSON.stringify({ pid: process.pid, worker: workerLabel, worktree, branch, claimedAt: claimed.claimedAt, executionId: executionId ?? null }));

let done = false;
const safety = setTimeout(async () => { try { await client.close(); } catch {} try { core.close(); } catch {} process.exit(0); }, 120_000);
const timer = setInterval(async () => {
  if (done) return;
  if (existsSync(stopFile)) {
    done = true; clearInterval(timer); clearTimeout(safety);
    try { await client.close(); } catch {} try { core.close(); } catch {} process.exit(0);
  }
  if (existsSync(submitGoFile)) {
    done = true; clearInterval(timer); clearTimeout(safety);
    const cRes = await client.callTool({ name: 'task_git', arguments: { action: 'commit', message: 'feat: work from ' + tag } });
    const pRes = cRes.isError ? cRes : await client.callTool({ name: 'task_git', arguments: { action: 'push' } });
    const clRes = pRes.isError ? pRes : await client.callTool({ name: 'task_git', arguments: { action: 'cleanup' } });
    const gitPushOk = !clRes.isError;
    const subRes = await client.callTool({ name: 'submit_result', arguments: { key: taskKey, summary: 'finished by ' + tag } });
    writeFileSync(submitDoneFile, JSON.stringify({ pid: process.pid, gitPushOk, submitIsError: Boolean(subRes.isError), submitText: textOf(subRes) }));
    try { await client.close(); } catch {} try { core.close(); } catch {}
    process.exit(0);
  }
}, 50);
`, 'utf8');
  return scriptPath;
}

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
    db: dbPath, workspaces: ['ws'], excludeWorkspaces: [], maxConcurrent: 1, pollSeconds: 15,
    permissionMode: 'acceptEdits', claudeArgs: [], maxSessionMinutes: 60, sessionIdleMinutes: 15,
    maxAttempts: 3, staleClaimMinutes: 60, cleanupCancelled: true,
  },
  {
    core,
    spawn: (req) => spawn(process.execPath, [workerScript], { cwd: req.cwd, env: { ...req.env, AF_TEST_MARKER_DIR: markerDir }, stdio: 'ignore', windowsHide: true }),
    resolveClaude: () => process.execPath,
    resolveCodex: () => ({ command: process.execPath, args: [] }),
    mcp: { command: process.execPath, args: ['unused'] },
    openLog: noop, writeMcp: () => {}, logDir, now: () => Date.now(), baseEnv: process.env,
    terminateProcessTree: killProcessTree, console: { log: () => {}, warn: () => {}, error: () => {} },
    uuid: () => 'sess-disp-1', findTranscript: () => null, tailFile: () => null, readFile: () => null,
  },
);

await d.tick();
writeFileSync(dispReadyFile, JSON.stringify({ dispatcherPid: process.pid }));
setInterval(() => {}, 10_000);
`, 'utf8');
  return scriptPath;
}

interface Fixture {
  root: string; origin: string; clone: string; dbPath: string; logDir: string;
  markerDir: string; workerScript: string; dispatcherScript: string; board: OpenedCore; key: string;
}

function setupFixture(title: string): Fixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-shared-wt-')));
  trackedRoots.push(root);
  const origin = join(root, 'origin.git'), clone = join(root, 'clone'), dbPath = join(root, 'board.db');
  const logDir = join(root, 'logs'), markerDir = join(root, 'markers');
  mkdirSync(logDir, { recursive: true });
  mkdirSync(markerDir, { recursive: true });

  git(root, 'init', '--bare', origin);
  git(root, 'clone', origin, clone);
  git(clone, 'config', 'user.email', 't@t');
  git(clone, 'config', 'user.name', 't');
  writeFileSync(join(clone, 'shared.txt'), 'base\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-m', 'base');
  git(clone, 'push', 'origin', 'HEAD:main');
  git(clone, 'fetch', 'origin');

  const board = openCore(dbPath);
  trackedCores.push(board);
  board.createWorkspace({ name: 'ws', repoPath: clone });
  const key = seedQueued(board, 'ws', title);
  return { root, origin, clone, dbPath, logDir, markerDir, workerScript: writeFakeWorkerScript(root), dispatcherScript: writeFakeDispatcherScript(root), board, key };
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
        const child = spawn(process.execPath, [f.workerScript], { cwd: req.cwd, env: { ...req.env, AF_TEST_MARKER_DIR: f.markerDir }, stdio: 'ignore', windowsHide: true });
        trackedChildren.add(child);
        if (child.pid) trackedPids.add(child.pid);
        spawned.push(child);
        return child;
      },
      { now: opts.now ?? (() => Date.now()), console: makeFakeConsole(), baseEnv: process.env, terminateProcessTree: killProcessTree },
    ),
  );
  return { d, core, spawned };
}

const isWorkerGone = (pid: number): boolean => judge([{ pid }])[0]!.verdict === 'gone';

async function submitAndVerifyNextStarts(
  f: Fixture,
  w1Tag: string,
  w1: WorkerReady,
  disp: ReturnType<typeof makeRealSpawningDispatcher>,
  advanceClock?: () => void,
): Promise<void> {
  // Living worker 1 can still commit, push, and submit its work cleanly.
  writeFileSync(join(f.markerDir, `${w1Tag}.submit.go`), 'go');
  const sub = await waitFor(() => readJsonIfExists<SubmitDone>(join(f.markerDir, `${w1Tag}.submit.done.json`)), 60_000, 'worker 1 submit');
  expect(sub.gitPushOk, sub.submitText).toBe(true);
  expect(sub.submitIsError, sub.submitText).toBe(false);
  expect(f.board.getTask(f.key).status).toBe('in_review');
  await waitFor(() => isWorkerGone(w1.pid), 15_000, 'worker 1 exit after submit');

  // Once worker 1 is gone and review sends the task back, the next worker starts cleanly in the same folder.
  // Advance past the 60s probe cache so a zombie PID (unreaped in containers without --init) is re-probed.
  advanceClock?.();
  f.board.reviewRequestChanges(f.key, { feedback: 'follow-up tweak' });
  await disp.d.tick();
  expect(disp.spawned.length).toBe(1);
  const w2Tag = `ws_${f.key}-a1`;
  const w2 = await waitFor(() => {
    const r = readJsonIfExists<WorkerReady>(join(f.markerDir, `${w2Tag}.ready.json`));
    return r && r.pid !== w1.pid ? r : null;
  }, 60_000, 'worker 2 ready in worktree');
  trackedPids.add(w2.pid);
  expect(samePath(w1.worktree, w2.worktree)).toBe(true);
  expect(isWorkerGone(w1.pid)).toBe(true);
  expect(isPidAlive(w2.pid)).toBe(true);
}

describe('two workers must not share one task folder (real processes and worktrees)', { timeout: 180_000 }, () => {
  // On Windows, libuv puts direct children into a kill-on-job-close job (which also chains through
  // node wrappers for codex.exe and agy, though not a .cmd shim where the guard's record helps);
  // on POSIX/Linux a direct worker child survives a SIGKILL'd dispatcher.
  it.skipIf(process.platform === 'win32')('(a) dispatcher killed with SIGKILL: next dispatcher waits while worker 1 lives, worker 1 can still submit, and worker 2 starts once it is gone', async () => {
    const f = setupFixture('Dispatcher killed');
    const dispReadyFile = join(f.markerDir, 'disp1.ready.json');
    let dispStderr = '';
    const disp1 = spawn(process.execPath, [f.dispatcherScript], {
      cwd: f.root,
      env: { ...process.env, AF_TEST_DB: f.dbPath, AF_TEST_REPO: f.clone, AF_TEST_LOGDIR: f.logDir, AF_TEST_WORKER_SCRIPT: f.workerScript, AF_TEST_MARKER_DIR: f.markerDir, AF_TEST_DISP_READY: dispReadyFile },
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
    disp1.stderr?.on('data', (c) => { dispStderr += String(c); });
    trackedChildren.add(disp1);
    if (disp1.pid) trackedPids.add(disp1.pid);

    await waitFor(() => readJsonIfExists<{ dispatcherPid: number }>(dispReadyFile), 60_000, `dispatcher 1 tick (stderr: ${dispStderr})`);
    const w1Tag = `ws_${f.key}-a1`;
    const w1 = await waitFor(() => readJsonIfExists<WorkerReady>(join(f.markerDir, `${w1Tag}.ready.json`)), 60_000, 'worker 1 ready in worktree');
    trackedPids.add(w1.pid);

    // Hard-kill dispatcher 1 so its stop() handler cannot run; worker 1 outlives it on POSIX/Linux.
    process.kill(disp1.pid!, 'SIGKILL');
    await waitFor(() => !isPidAlive(disp1.pid!), 15_000, 'dispatcher 1 exit');
    expect(isPidAlive(w1.pid)).toBe(true);

    // Dispatcher 2 sees the claim past staleClaimMinutes: never ends worker 1, never releases, starts no second worker.
    let clockOffset = 90 * MINUTE;
    const disp2 = makeRealSpawningDispatcher(f, { now: () => Date.now() + clockOffset, staleClaimMinutes: 60 });
    await disp2.d.tick();
    await disp2.d.tick();
    expect(disp2.spawned.length).toBe(0);
    expect(isPidAlive(w1.pid)).toBe(true);
    expect(f.board.getTask(f.key).status).toBe('in_progress');
    const notes = f.board.getTask(f.key).activity.filter((a) => a.type === 'comment' && a.body.startsWith(FOLDER_WAIT_PREFIX));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain(String(w1.pid));
    expect(notes[0]!.body).toContain(f.key);

    await submitAndVerifyNextStarts(f, w1Tag, w1, disp2, () => { clockOffset += 2 * MINUTE; });
  });

  it('(b) stale claim while an external worker still lives: waits with one note, external worker can still submit, and next starts once it is gone', async () => {
    const f = setupFixture('Stale claim while worker lives');
    const w1Tag = 'interactive-w1';
    const w1Child = spawn(process.execPath, [f.workerScript], {
      cwd: f.clone,
      env: { ...process.env, AGENTFACTORY_DB: f.dbPath, AGENTFACTORY_WORKSPACE: 'ws', AGENTFACTORY_WORKER: w1Tag, AGENTFACTORY_TASK_KEY: f.key, AGENTFACTORY_STAGE: 'implementation', AF_TEST_MARKER_DIR: f.markerDir, AF_TEST_WORKER_TAG: w1Tag },
      stdio: 'ignore', windowsHide: true,
    });
    trackedChildren.add(w1Child);
    if (w1Child.pid) trackedPids.add(w1Child.pid);

    const w1 = await waitFor(() => readJsonIfExists<WorkerReady>(join(f.markerDir, `${w1Tag}.ready.json`)), 60_000, 'external worker 1 ready');
    trackedPids.add(w1.pid);
    expect(isPidAlive(w1.pid)).toBe(true);

    // Dispatcher sees stale claim while external worker lives: does not end it, does not release, spawns nothing, posts ONE note.
    const disp = makeRealSpawningDispatcher(f, { now: () => Date.now() + 90 * MINUTE, staleClaimMinutes: 60 });
    await disp.d.tick();
    await disp.d.tick();
    expect(disp.spawned.length).toBe(0);
    expect(isPidAlive(w1.pid)).toBe(true);
    expect(f.board.getTask(f.key).status).toBe('in_progress');
    const notes = f.board.getTask(f.key).activity.filter((a) => a.type === 'comment' && a.body.startsWith(FOLDER_WAIT_PREFIX));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain(f.key);
    expect(notes[0]!.body).toContain('release the claim on the board');

    await submitAndVerifyNextStarts(f, w1Tag, w1, disp);
  });
});
