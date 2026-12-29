import { EventEmitter } from 'node:events';
import { openCore, type Core, type Stage } from '@agentfactory/core';
import type { DispatcherConfig } from '../src/config.js';
import type { DispatcherDeps, LogWriter, SpawnFn, SpawnRequest } from '../src/types.js';

/** Above Linux PID_MAX_LIMIT (4,194,304) and Windows handle-table PIDs, still a positive 32-bit int. */
export const DEAD_PID = 999_999_991;
/** A fake `claude` child the test drives: push stdout/stderr, then exit or fail. */
export class FakeChild extends EventEmitter {
  readonly pid = DEAD_PID;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  killed = false;
  killSignal: NodeJS.Signals | number | undefined;
  private exited = false;

  emitStdout(text: string): void {
    this.stdout.emit('data', text);
  }
  emitStderr(text: string): void {
    this.stderr.emit('data', text);
  }
  /** Emits 'exit' then 'close' (output fully read, as a real child does) and returns a drain
   *  promise: the supervisor's reap is async (#45 awaits), so tests `await child.exit(0)` before
   *  asserting on post-reap state. */
  exit(code: number | null, signal: NodeJS.Signals | null = null): Promise<void> {
    if (!this.exited) {
      this.exited = true;
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    }
    return new Promise((r) => setImmediate(r));
  }
  /** Only 'exit': the process is gone but its output is still being read (see close()). */
  exitBeforeOutput(code: number | null): Promise<void> {
    this.exited = true;
    this.emit('exit', code, null);
    return new Promise((r) => setImmediate(r));
  }
  /** The output pipes close (after exitBeforeOutput). */
  close(code: number | null): Promise<void> {
    this.emit('close', code, null);
    return new Promise((r) => setImmediate(r));
  }
  fail(err: Error): Promise<void> {
    this.emit('error', err);
    return new Promise((r) => setImmediate(r));
  }
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignal = signal;
    // a real SIGKILL terminates the child → 'exit' fires; mirror that so the
    // supervisor's timeout path runs to completion within one tick.
    this.exit(null, typeof signal === 'string' ? signal : 'SIGKILL');
    return true;
  }
}

export interface SpawnRecord {
  req: SpawnRequest;
  child: FakeChild;
}

/** A spawn fn that records every launch and hands back a controllable child. */
export function makeFakeSpawn(): { spawn: SpawnFn; calls: SpawnRecord[] } {
  const calls: SpawnRecord[] = [];
  const spawn: SpawnFn = (req) => {
    const child = new FakeChild();
    calls.push({ req, child });
    return child as unknown as ReturnType<SpawnFn>;
  };
  return { spawn, calls };
}

export interface FakeConsole {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  logs: string[];
  warnings: string[];
  errors: string[];
}

export function makeFakeConsole(): FakeConsole {
  const logs: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  return {
    log: (...a) => void logs.push(a.map(String).join(' ')),
    warn: (...a) => void warnings.push(a.map(String).join(' ')),
    error: (...a) => void errors.push(a.map(String).join(' ')),
    logs,
    warnings,
    errors,
  };
}

export function noopLog(): LogWriter {
  return { write: () => {}, end: () => {} };
}

/** Open a fresh in-memory core with one workspace seeded. */
export function makeCore(workspace = 'ws', repoPath = '/repo/ws'): Core {
  const core = openCore(':memory:');
  core.createWorkspace({ name: workspace, repoPath });
  return core;
}

/** Create a task and move it to queued; returns its key. */
export function seedQueued(core: Core, workspace: string, title: string): string {
  const t = core.createTask({ title, spec: 'spec', acceptanceCriteria: 'criteria', workspace });
  core.updateStatus(t.key, 'queued', 'human');
  return t.key;
}

/** Create a queued task pinned to a specific pipeline stage; returns its key. */
export function seedQueuedStage(core: Core, workspace: string, title: string, stage: Stage): string {
  const t = core.createTask({ title, spec: 'spec', acceptanceCriteria: 'criteria', workspace, stage });
  core.updateStatus(t.key, 'queued', 'human');
  return t.key;
}

export function makeConfig(overrides: Partial<DispatcherConfig> = {}): DispatcherConfig {
  return {
    db: ':memory:',
    workspaces: ['ws'],
    excludeWorkspaces: [],
    maxConcurrent: 1,
    pollSeconds: 15,
    permissionMode: 'acceptEdits',
    claudeArgs: [],
    maxSessionMinutes: 60,
    sessionIdleMinutes: 15,
    maxAttempts: 2,
    staleClaimMinutes: 120,
    cleanupCancelled: true,
    ...overrides,
  };
}

export interface DepsOverrides {
  now?: () => number;
  console?: FakeConsole;
  spawn?: SpawnFn;
  writeMcp?: (path: string, contents: string) => void;
  removeFile?: (path: string) => void;
  baseEnv?: NodeJS.ProcessEnv;
  uuid?: () => string;
  findTranscript?: (cwd: string, sessionId: string) => string | null;
  tailFile?: (path: string, offset: number) => { chunk: string; offset: number } | null;
  readFile?: (path: string) => string | null;
  terminateProcessTree?: DispatcherDeps['terminateProcessTree'];
  host?: string | null;
}

export function makeDeps(core: Core, spawn: SpawnFn, overrides: DepsOverrides = {}): DispatcherDeps {
  return {
    core,
    spawn,
    resolveClaude: () => 'claude.exe',
    resolveCodex: () => ({ command: 'codex.exe', args: [] }),
    mcp: { command: 'node', args: ['/abs/mcp/dist/index.js'] },
    openLog: () => noopLog(),
    writeMcp: overrides.writeMcp ?? (() => {}),
    removeFile: overrides.removeFile,
    ...(overrides.host !== undefined ? { host: overrides.host } : {}),
    logDir: '/logs',
    now: overrides.now ?? (() => 0),
    baseEnv: overrides.baseEnv ?? {},
    console: overrides.console,
    // transcript capture: off by default (no file) so existing tests are unaffected
    // default mirrors the pre-tree behavior so kill assertions on the fake child keep working
    terminateProcessTree: overrides.terminateProcessTree ?? ((child, signal) => void child.kill(signal)),
    uuid: overrides.uuid ?? (() => 'sess-test'),
    findTranscript: overrides.findTranscript ?? (() => null),
    tailFile: overrides.tailFile ?? (() => null),
    readFile: overrides.readFile ?? (() => null),
  };
}
