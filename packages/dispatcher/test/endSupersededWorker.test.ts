/**
 * Failing tests for ending a dispatcher's own live child when its execution is no longer
 * the current execution of its task:
 * - human release / reassign (case c: real folders + real child processes, plus unit checks)
 * - cancelled + reopened + claimed again with the same label (old child ends, new child lives)
 * - transient board read errors end nobody
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openCore, killProcessTree, expectedRevisionOf, NotFoundError } from '@agentfactory/core';
import { Dispatcher } from '../src/dispatcher.js';
import type { DispatcherCore, SpawnedChild } from '../src/types.js';
import { makeConfig, makeCore, makeDeps, makeFakeConsole, makeFakeSpawn, seedQueued, seedQueuedStage } from './helpers.js';

type OpenedCore = ReturnType<typeof openCore>;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CORE_DIST_URL = pathToFileURL(join(REPO_ROOT, 'packages/core/dist/index.js')).href;
const MCP_SERVER_DIST_URL = pathToFileURL(join(REPO_ROOT, 'packages/mcp/dist/server.js')).href;
const MCP_PKG_URL = pathToFileURL(join(REPO_ROOT, 'packages/mcp/package.json')).href;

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
  executionId: string | null;
}

interface LateWriteResult {
  pid: number;
  worktree: string;
  gitPushOk: boolean;
  gitPushError: string | null;
  boardWriteIsError: boolean;
  boardWriteText: string;
}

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
    try {
      const g = (...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args],
        { cwd: worktree, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      g('add', 'shared.txt');
      g('commit', '-m', 'chore: late commit from ' + tag);
      g('push', 'origin', 'HEAD:refs/heads/' + branch);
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
      boardWriteIsError: Boolean(commentRes.isError),
      boardWriteText: textOf(commentRes),
    }));
  }
}, 50);
`, 'utf8');
  return scriptPath;
}

function claimSpawned(core: ReturnType<typeof makeCore>, calls: ReturnType<typeof makeFakeSpawn>['calls'], key: string) {
  const env = calls.at(-1)!.req.env;
  const claimedBy = env['AGENTFACTORY_WORKER']!;
  const executionId = env['AGENTFACTORY_EXECUTION_ID']!;
  core.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy, executionId });
  return { claimedBy, executionId };
}

describe('ending a superseded worker by execution identity', () => {
  describe('human release / reassign (case c)', () => {
    it('ends the live real child process on human reassign before a second dispatcher reuses the worktree', { timeout: 120_000 }, async () => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-superseded-')));
      trackedRoots.push(root);
      const origin = join(root, 'origin.git');
      const clone = join(root, 'clone');
      const dbPath = join(root, 'board.db');
      const markerDir = join(root, 'markers');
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
      const key = seedQueued(board, 'ws', 'Human releases claim');
      const workerScript = writeFakeWorkerScript(root);

      const makeRealDispatcher = () => {
        const core = openCore(dbPath);
        trackedCores.push(core);
        return new Dispatcher(
          makeConfig({ db: dbPath, maxAttempts: 3 }),
          makeDeps(
            core,
            (req) => {
              const child = spawn(process.execPath, [workerScript], {
                cwd: req.cwd,
                env: { ...req.env, AF_TEST_MARKER_DIR: markerDir },
                stdio: 'ignore',
                windowsHide: true,
              });
              trackedChildren.add(child);
              if (child.pid) trackedPids.add(child.pid);
              return child;
            },
            { now: () => Date.now(), console: makeFakeConsole(), baseEnv: process.env, terminateProcessTree: killProcessTree },
          ),
        );
      };

      const disp1 = makeRealDispatcher();
      await disp1.tick();
      const w1Tag = `ws_${key}-a1`;
      const w1 = await waitFor(
        () => readJsonIfExists<WorkerReady>(join(markerDir, `${w1Tag}.ready.json`)),
        20_000,
        'worker 1 ready',
      );
      trackedPids.add(w1.pid);

      // Human clicks Reassign on the Live view (in_progress -> queued).
      const live = board.listLiveAgents().find((a) => a.key === key);
      expect(live).toBeDefined();
      board.updateStatus(key, 'queued', 'human', null, undefined, undefined, null, null, live!.agentSessionId);

      // Dispatcher 1 ticks and must terminate its own superseded worker 1; wait explicitly for exit.
      await disp1.tick();
      await waitFor(() => !isPidAlive(w1.pid), 10_000, 'worker 1 exit after human reassign');

      const disp2 = makeRealDispatcher();
      await disp2.tick();
      const w2Tag = `ws_${key}-a2`;
      const w2 = await waitFor(
        () => readJsonIfExists<WorkerReady>(join(markerDir, `${w2Tag}.ready.json`)),
        20_000,
        'worker 2 ready',
      );
      trackedPids.add(w2.pid);

      expect(samePath(w1.worktree, w2.worktree)).toBe(true);
      const w1AliveWithW2 = isPidAlive(w1.pid);
      let late: LateWriteResult | null = null;
      let fileAfter = readFileSync(join(w2.worktree, 'shared.txt'), 'utf8');
      if (w1AliveWithW2) {
        writeFileSync(join(markerDir, `${w1Tag}.late.go`), 'go');
        late = await waitFor(
          () => readJsonIfExists<LateWriteResult>(join(markerDir, `${w1Tag}.late.done.json`)),
          20_000,
          'worker 1 late write',
        );
        fileAfter = readFileSync(join(w2.worktree, 'shared.txt'), 'utf8');
      }

      expect({
        w1AliveWhenW2EnteredFolder: w1AliveWithW2,
        sameWorktreeFolder: samePath(w1.worktree, w2.worktree),
        w1OverwroteW2File: fileAfter.startsWith('late-overwrite-from-'),
        w1PushedSameBranch: late?.gitPushOk ?? false,
      }).toMatchObject({
        w1AliveWhenW2EnteredFolder: false,
        sameWorktreeFolder: true,
        w1OverwroteW2File: false,
        w1PushedSameBranch: false,
      });
    });

    it('ends its own child on human release even when another dispatcher claims first (reversed order)', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Reassign me');
      const one = makeFakeSpawn();
      const two = makeFakeSpawn();
      const d1 = new Dispatcher(makeConfig({ maxAttempts: 3 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));
      const d2 = new Dispatcher(makeConfig({ maxAttempts: 3 }), makeDeps(core, two.spawn, { console: makeFakeConsole() }));

      await d1.tick();
      claimSpawned(core, one.calls, key);

      // Human releases the claim, and d2 spawns + claims worker 2 BEFORE d1 ticks.
      core.updateStatus(key, 'queued', 'human');
      await d2.tick();
      const next = claimSpawned(core, two.calls, key);

      await d1.tick();
      await d2.tick();

      expect(one.calls[0]!.child.killed).toBe(true);
      expect(two.calls[0]!.child.killed).toBe(false);
      expect(core.getTask(key)).toMatchObject({ status: 'in_progress', claimedBy: next.claimedBy, failure: null });
      expect(core.getCurrentExecution(key)?.id).toBe(next.executionId);
      expect(core.listLiveAgents().map((a) => a.label)).toEqual([next.claimedBy]);
    });
  });

  describe('cancelled, reopened, and claimed again (same label)', () => {
    it('ends the old cancelled child and keeps the new reopened child alive even when both share ws#KEY-a1', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Cancel and reopen');
      const one = makeFakeSpawn();
      const two = makeFakeSpawn();
      const killedByD1: SpawnedChild[] = [];
      const killedByD2: SpawnedChild[] = [];

      const d1 = new Dispatcher(makeConfig({ maxAttempts: 3 }), makeDeps(core, one.spawn, {
        console: makeFakeConsole(),
        terminateProcessTree: (child, sig) => { killedByD1.push(child); child.kill(sig); },
      }));
      const d2 = new Dispatcher(makeConfig({ maxAttempts: 3 }), makeDeps(core, two.spawn, {
        console: makeFakeConsole(),
        terminateProcessTree: (child, sig) => { killedByD2.push(child); child.kill(sig); },
      }));

      // Worker 1 claims as ws#AF-1-a1 (execution 1).
      await d1.tick();
      const first = claimSpawned(core, one.calls, key);

      // Human cancels and reopens before d1 ticks; retry budget resets so next attempt is also -a1.
      core.updateStatus(key, 'cancelled', 'human');
      core.updateStatus(key, 'queued', 'human');

      // Dispatcher 2 spawns worker 2 with the exact same label ws#AF-1-a1 (execution 2), which claims.
      await d2.tick();
      const second = claimSpawned(core, two.calls, key);
      expect(second.claimedBy).toBe(first.claimedBy);
      expect(second.executionId).not.toBe(first.executionId);

      // Both dispatchers tick: d1 must end ONLY worker 1; d2 must keep worker 2 alive.
      await d1.tick();
      await d2.tick();

      expect(one.calls[0]!.child.killed).toBe(true);
      expect(two.calls[0]!.child.killed).toBe(false);
      expect(killedByD1).toEqual([one.calls[0]!.child]);
      expect(killedByD2).toEqual([]);
      expect(core.getTask(key)).toMatchObject({ status: 'in_progress', claimedBy: second.claimedBy });
      expect(core.getCurrentExecution(key)?.id).toBe(second.executionId);
      expect(core.listLiveAgents().map((a) => a.label)).toEqual([second.claimedBy]);
    });

    it('keeps a newly spawned reopened worker alive before it claims, despite an earlier cancel under the same label', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Cancel reopen pre-claim');
      const one = makeFakeSpawn();
      const two = makeFakeSpawn();
      const d1 = new Dispatcher(makeConfig({ maxAttempts: 3 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));
      const d2 = new Dispatcher(makeConfig({ maxAttempts: 3 }), makeDeps(core, two.spawn, { console: makeFakeConsole() }));

      // Worker 1 claims as ws#AF-1-a1, then task is cancelled and d1 reaps worker 1.
      await d1.tick();
      const first = claimSpawned(core, one.calls, key);
      core.updateStatus(key, 'cancelled', 'human');
      await d1.tick();
      expect(one.calls[0]!.child.killed).toBe(true);

      // Human reopens; d2 spawns worker 2 with the same label ws#AF-1-a1, not yet claimed.
      core.updateStatus(key, 'queued', 'human');
      await d2.tick();
      expect(two.calls).toHaveLength(1);
      expect(two.calls[0]!.req.env['AGENTFACTORY_WORKER']).toBe(first.claimedBy);

      // Another tick of d2 before worker 2 claims must NOT kill worker 2 on the stale cancel activity.
      await d2.tick();
      expect(two.calls[0]!.child.killed).toBe(false);
      expect(core.getCurrentExecution(key)?.id).toBe(two.calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID']);
    });

    it('handles a reopened worker exiting cleanly (code 0) before claiming as a normal unclaimed exit', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Reopen exit 0');
      const one = makeFakeSpawn();
      const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      claimSpawned(core, one.calls, key);
      core.updateStatus(key, 'cancelled', 'human');
      await d.tick();
      core.updateStatus(key, 'queued', 'human');

      await d.tick(); // spawns worker 2 with the same label ws#AF-1-a1
      expect(one.calls).toHaveLength(2);
      await one.calls[1]!.child.exit(0);

      expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 0 });
      expect(core.getTask(key).failure).toBeNull();
      expect(d.isSkipListed(key)).toBe(false);
    });

    it('handles a reopened worker crashing (code 1) before claiming as a normal unclaimed failure', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Reopen exit 1');
      const one = makeFakeSpawn();
      const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      claimSpawned(core, one.calls, key);
      core.updateStatus(key, 'cancelled', 'human');
      await d.tick();
      core.updateStatus(key, 'queued', 'human');

      await d.tick(); // spawns worker 2 with the same label ws#AF-1-a1
      expect(one.calls).toHaveLength(2);
      await one.calls[1]!.child.exit(1);

      expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1 });
      expect(core.getTask(key).failure).toMatchObject({ reason: 'crashed', attempt: 1, maxAttempts: 2 });
    });

    it('retries an inconclusive getExecution read during reap after reopen without misclassifying the exit', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Reopen transient reap');
      const one = makeFakeSpawn();
      let failExecRead = false;
      let execAttempts = 0;
      const wrapped: DispatcherCore = new Proxy(core as unknown as DispatcherCore, {
        get(target, prop) {
          if (prop === 'getExecution') {
            return (id: string) => {
              execAttempts += 1;
              if (failExecRead) throw new Error('board 503');
              return target.getExecution?.(id) ?? null;
            };
          }
          const val = target[prop as keyof DispatcherCore];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(wrapped as unknown as typeof core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      claimSpawned(core, one.calls, key);
      core.updateStatus(key, 'cancelled', 'human');
      await d.tick();
      core.updateStatus(key, 'queued', 'human');

      await d.tick();
      expect(one.calls).toHaveLength(2);
      execAttempts = 0;
      failExecRead = true;
      await one.calls[1]!.child.exit(1);

      // Inconclusive read decided nothing: no crash note, not refunded as cancelled.
      expect(execAttempts).toBeGreaterThan(0);
      expect(core.getTask(key).failure).toBeNull();

      // Next tick recovers and records the real unclaimed crash.
      failExecRead = false;
      await d.tick();
      expect(core.getTask(key).failure).toMatchObject({ reason: 'crashed', attempt: 1, maxAttempts: 2 });
    });

    it('treats cancel -> reopen -> submit -> immediate request-changes -> exit 1 as a clean submission, not a crash', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Cancel reopen submit changes exit 1');
      const one = makeFakeSpawn();
      const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      claimSpawned(core, one.calls, key);
      core.updateStatus(key, 'cancelled', 'human');
      await d.tick();
      core.updateStatus(key, 'queued', 'human');

      await d.tick(); // spawns worker 2 with the same label ws#AF-1-a1
      const second = claimSpawned(core, one.calls, key);
      core.submitResult(key, { summary: 'implemented', executionId: second.executionId });
      core.reviewRequestChanges(key, { feedback: 'please refine' });
      expect(core.getTask(key).status).toBe('queued');

      await one.calls[1]!.child.exit(1);

      expect(core.getTask(key).failure).toBeNull();
      expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 0 });
      expect(d.isSkipListed(key)).toBe(false);
    });

    it('keeps the attempt counted when a reopened worker under the same label is later released by a human and exits', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Cancel reopen later release');
      const one = makeFakeSpawn();
      const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      claimSpawned(core, one.calls, key);
      core.updateStatus(key, 'cancelled', 'human');
      await d.tick();
      core.updateStatus(key, 'queued', 'human');

      await d.tick(); // spawns worker 2 with the same label ws#AF-1-a1
      claimSpawned(core, one.calls, key);
      core.updateStatus(key, 'queued', 'human'); // later human release (task re-queued, NOT task cancelled)
      await one.calls[1]!.child.exit(1);

      // Must count as a failed/spent attempt, not refunded as an old cancellation.
      expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1 });
      expect(core.getTask(key).failure).toBeNull();
    });

    it.each([0, 1])('handles a reopened worker after a merged repair exiting before claiming with code %i', async (exitCode) => {
      const core = openCore(':memory:', { resolveOrigin: () => 'https://github.com/acme/widgets.git' });
      trackedCores.push(core);
      core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
      const key = seedQueued(core, 'ws', `Merged repair reopen exit ${exitCode}`);
      core.claimNextTask({ taskKey: key, claimedBy: 'seed-worker' });
      core.submitResult(key, { summary: 'initial' });
      core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
      core.failDelivery(key, { reason: 'ci_failed', detail: 'build failed' });

      const one = makeFakeSpawn();
      const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));
      await d.tick(); // spawns repair worker ws#AF-1-a1
      claimSpawned(core, one.calls, key);
      core.recordDeliveryCheck(key, {
        prUrl: 'https://github.com/acme/widgets/pull/9', prId: '#9',
        prState: 'merged', checksState: 'passing',
      });
      await d.tick(); // ends repair worker cleanly
      expect(core.getTask(key).status).toBe('done');

      // Reopen the merged task: fresh budget, so the replacement worker gets ws#AF-1-a1 again.
      core.updateStatus(key, 'queued', 'human');
      await d.tick();
      expect(one.calls).toHaveLength(2);
      expect(one.calls[1]!.req.env['AGENTFACTORY_WORKER']).toBe(one.calls[0]!.req.env['AGENTFACTORY_WORKER']);

      await one.calls[1]!.child.exit(exitCode);

      if (exitCode === 0) {
        expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 0 });
        expect(core.getTask(key).failure?.source).not.toBe('dispatcher');
      } else {
        expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1 });
        expect(core.getTask(key).failure).toMatchObject({ reason: 'crashed', attempt: 1, maxAttempts: 2 });
      }
    });
  });

  describe('execution state decides regardless of activity history length', () => {
    it('keeps a worker alive when it submits between the task list read and the execution read', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Submit between reads');
      const one = makeFakeSpawn();
      let submitOnExecRead: string | null = null;
      const wrapped: DispatcherCore = new Proxy(core as unknown as DispatcherCore, {
        get(target, prop) {
          if (prop === 'getExecution') {
            return (id: string) => {
              if (submitOnExecRead !== null) {
                const execId = submitOnExecRead;
                submitOnExecRead = null;
                core.submitResult(key, { summary: 'submitted mid-tick', executionId: execId });
              }
              return target.getExecution?.(id) ?? null;
            };
          }
          const val = target[prop as keyof DispatcherCore];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(wrapped as unknown as typeof core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      const claimed = claimSpawned(core, one.calls, key);
      submitOnExecRead = claimed.executionId;
      await d.tick();

      expect(one.calls[0]!.child.killed).toBe(false);
      expect(core.getTask(key)).toMatchObject({ status: 'in_review', failure: null });
    });

    it('keeps a spec worker alive when its submission is approved and advances to implementation at once', async () => {
      const core = makeCore();
      const key = seedQueuedStage(core, 'ws', 'Spec advances immediately', 'description');
      const one = makeFakeSpawn();
      const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      const claimed = claimSpawned(core, one.calls, key);
      core.submitResult(key, {
        summary: 'spec ready',
        spec: 'Concrete specification',
        acceptanceCriteria: '1. Works - passes test',
        executionId: claimed.executionId,
      });
      core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
      expect(core.getTask(key)).toMatchObject({ status: 'queued', stage: 'implementation' });

      await d.tick();
      expect(one.calls[0]!.child.killed).toBe(false);
    });

    it('keeps a worker alive when changes are requested right after its submit', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Changes requested immediately');
      const one = makeFakeSpawn();
      const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      const claimed = claimSpawned(core, one.calls, key);
      core.submitResult(key, { summary: 'first try', executionId: claimed.executionId });
      core.reviewRequestChanges(key, { feedback: 'please tighten edge case' });
      expect(core.getTask(key).status).toBe('queued');

      await d.tick();
      expect(one.calls[0]!.child.killed).toBe(false);
    });

    it('handles more than 50 activities after claim: submitted+cancelled stays alive, human release ends child', async () => {
      const core = makeCore();
      const kSubmitted = seedQueued(core, 'ws', 'Busy submitted');
      const kReleased = seedQueued(core, 'ws', 'Busy released');
      const one = makeFakeSpawn();
      const d = new Dispatcher(makeConfig({ maxConcurrent: 2, maxAttempts: 2 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      expect(one.calls).toHaveLength(2);
      const subExec = one.calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID']!;
      const relExec = one.calls[1]!.req.env['AGENTFACTORY_EXECUTION_ID']!;
      core.claimNextTask({ workspace: 'ws', taskKey: kSubmitted, claimedBy: one.calls[0]!.req.env['AGENTFACTORY_WORKER']!, executionId: subExec });
      core.claimNextTask({ workspace: 'ws', taskKey: kReleased, claimedBy: one.calls[1]!.req.env['AGENTFACTORY_WORKER']!, executionId: relExec });

      // Push both claims well past the 50-entry recentActivity window.
      for (let i = 0; i < 60; i++) {
        core.addComment(kSubmitted, { actor: 'human', body: `note ${i}` });
        core.addComment(kReleased, { actor: 'human', body: `note ${i}` });
      }
      core.submitResult(kSubmitted, { summary: 'done after busy thread', executionId: subExec });
      core.updateStatus(kSubmitted, 'cancelled', 'human');
      core.updateStatus(kReleased, 'queued', 'human');

      await d.tick();
      expect(one.calls[0]!.child.killed).toBe(false);
      expect(one.calls[1]!.child.killed).toBe(true);
    });

    it('does not end the child when the stale-claim reaper releases its claim (execution state failed)', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Reaper release');
      const one = makeFakeSpawn();
      const d = new Dispatcher(makeConfig({ maxAttempts: 3 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      const claimed = claimSpawned(core, one.calls, key);
      core.releaseClaim(key, undefined, claimed.executionId);
      expect(core.getExecution(claimed.executionId)?.state).toBe('failed');

      await d.tick();
      expect(one.calls[0]!.child.killed).toBe(false);
    });
  });

  describe('transient read errors, older-board 404 fallback, and healthy sessions', () => {
    it('ends nobody when getExecution throws a transient error', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Transient exec error');
      const one = makeFakeSpawn();
      let failExecRead = false;
      let execReadAttempts = 0;
      const wrapped: DispatcherCore = new Proxy(core as unknown as DispatcherCore, {
        get(target, prop) {
          if (prop === 'getExecution') {
            return (id: string) => {
              execReadAttempts += 1;
              if (failExecRead) throw new Error('board 503');
              return target.getExecution?.(id) ?? null;
            };
          }
          const val = target[prop as keyof DispatcherCore];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      const d = new Dispatcher(makeConfig({ maxAttempts: 3 }), makeDeps(wrapped as unknown as typeof core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      claimSpawned(core, one.calls, key);

      // Even after a human release, a failed execution read must reach getExecution and kill nobody.
      core.updateStatus(key, 'queued', 'human');
      execReadAttempts = 0;
      failExecRead = true;
      await d.tick();

      expect(execReadAttempts).toBeGreaterThan(0);
      expect(one.calls[0]!.child.killed).toBe(false);
    });

    it('falls back to legacy cancel detection when an older board returns 404 on getExecution', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Older board 404');
      const one = makeFakeSpawn();
      let execReadAttempts = 0;
      const wrapped: DispatcherCore = new Proxy(core as unknown as DispatcherCore, {
        get(target, prop) {
          if (prop === 'getExecution') {
            return () => {
              execReadAttempts += 1;
              throw new NotFoundError('not found');
            };
          }
          const val = target[prop as keyof DispatcherCore];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      const d = new Dispatcher(makeConfig({ maxAttempts: 3 }), makeDeps(wrapped as unknown as typeof core, one.spawn, { console: makeFakeConsole() }));

      await d.tick();
      claimSpawned(core, one.calls, key);
      core.updateStatus(key, 'cancelled', 'human');

      await d.tick();
      expect(execReadAttempts).toBeGreaterThan(0);
      expect(one.calls[0]!.child.killed).toBe(true);
    });

    it('does not end a healthy pre-claim session or a session that just submitted for review', async () => {
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Healthy session');
      const one = makeFakeSpawn();
      const d = new Dispatcher(makeConfig({ maxAttempts: 3 }), makeDeps(core, one.spawn, { console: makeFakeConsole() }));

      // Pre-claim tick: execution is still current while task is queued.
      await d.tick();
      await d.tick();
      expect(one.calls[0]!.child.killed).toBe(false);

      // Post-submit tick: task moved to in_review, execution settled cleanly; worker exits on its own.
      const claimed = claimSpawned(core, one.calls, key);
      core.submitResult(key, { summary: 'ready for review', executionId: claimed.executionId });
      await d.tick();
      expect(one.calls[0]!.child.killed).toBe(false);
    });
  });
});
