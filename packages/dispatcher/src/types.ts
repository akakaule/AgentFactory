import type { QuotaTicket, QuotaView, ExecutionProfile, EngineSettings, AgentModels, AgentModelDefaults, AgentModelDefaultsReport, ResolvedCommand, QuotaStopInput, QuotaStopResult, ReleaseClaimOpts } from '@agentfactory/core';
import type { Status, Actor, Task, Workspace, TaskDetail, Activity, AgentSessionView, AddTaskMetricsInput, UpsertSupervisor, AppendTranscriptInput, SaveTranscriptInput, GitAuth, AgentPromptKey } from '@agentfactory/core';
import type { FolderGuardDeps } from './folderGuard.js';

export interface ExecutionLike {
  id: string; taskKey: string; operation: string; generation: number; attempt: number; maxAttempts: number;
  state: 'reserved' | 'running' | 'succeeded' | 'failed' | 'cancelled'; reservedAt: string;
}
export interface RetryReservationLike {
  id: string; taskKey: string; operation: string; generation: number; attempt: number; maxAttempts: number;
  state: 'reserved' | 'running' | 'succeeded' | 'failed' | 'cancelled'; reservedAt: string;
}

/** T or a promise of T — a sync core and the networked HttpCore both satisfy the slice (#45);
 *  the supervisor awaits every call. */
type Awaitable<T> = T | Promise<T>;

/**
 * The slice of `@agentfactory/core` the dispatcher drives. Declaring the surface
 * (instead of importing the concrete `Core`) lets tests pass a real in-memory core
 * OR a fake — and documents exactly which ops the supervisor touches.
 */
export interface DispatcherCore {
  listTasks(opts: { status?: Status | undefined; workspace?: string | undefined; archived?: boolean | undefined }): Awaitable<Task[]>;
  getTask(key: string): Awaitable<TaskDetail>;
  listWorkspaces(): Awaitable<Workspace[]>;
  // git auth for the worker's push/fetch: the workspace's stored PAT (or env fallback) shaped as
  // an http.extraheader, or null when none resolves (worker uses ambient git credentials).
  resolveGitAuth(workspace: string): Awaitable<GitAuth | null>;
  // the effective agent system prompt (workspace override → global default → '') for this role.
  resolveAgentPrompt(key: AgentPromptKey, workspace: string): Awaitable<string>;
  /** Board-wide engine availability, re-read every tick so an operator toggle applies live. */
  getEngineSettings(): Awaitable<EngineSettings>;
  beginQuotaRead?(host: string | null): Awaitable<QuotaTicket | null>;
  recordQuotaRead?(input: unknown): Awaitable<boolean>;
  getQuota?(): Awaitable<QuotaView>;
  setQuotaWaits?(input: unknown): Awaitable<void>;
  /** Board per-role engine/model/effort (app_kv agent_models), re-read every tick. Optional: a
   *  core without it leaves the dispatcher on its config file alone. */
  getAgentModels?(): Awaitable<AgentModels>;
  getAgentModelDefaults?(): Awaitable<AgentModelDefaults>;
  /** Report this dispatcher's config-file model defaults so the board can show them. */
  reportAgentModelDefaults?(report: AgentModelDefaultsReport): Awaitable<void>;
  // claim recovery: the system release edge (crash/timeout reaper + stale-claim scan) — a
  // dedicated op so the supervisor never asserts actor:'human' itself (#45 actor-from-token rule)
  releaseClaim(key: string, now?: () => string, executionId?: string, stale?: ReleaseClaimOpts): Awaitable<TaskDetail>;
  recordQuotaStop?(key: string, input: QuotaStopInput): Awaitable<QuotaStopResult>;
  completeDelivery(key: string, note: string): Awaitable<TaskDetail>;
  reserveExecution?(key: string, input: { operation: string; maxAttempts: number; owner?: string | null; startImmediately?: boolean; host?: string | null; profile?: ExecutionProfile | null }): Awaitable<ExecutionLike | null>;
  reconcileExecutions?(graceMs: number): Awaitable<number>;
  touchExecution?(id: string): Awaitable<boolean>;
  /** The claim's current execution — how a restarted supervisor fences the release of an orphan it never spawned. */
  getCurrentExecution?(key: string): Awaitable<{ id: string } | null>;
  /** One execution by id, whatever its state, so a dispatcher sees why its own child's run ended. */
  getExecution?(id: string): Awaitable<{ id: string; state: ExecutionLike['state']; terminalReason: string | null } | null>;
  reserveRetry(key: string, input: { operation: string; maxAttempts: number }): Awaitable<RetryReservationLike | null>;
  reconcileRetry?(id: string, input: { actualKey: string; operation: string; maxAttempts: number }): Awaitable<RetryReservationLike | null>;
  reconcileAbandonedRetryReservations?(graceMs: number): Awaitable<number>;
  getRetryBudget?(key: string, operation: string): Awaitable<{ maxAttempts: number; attemptsUsed: number } | null>;
  recordRetryFailure?(key: string, input: { operation: string; maxAttempts: number; attempt: number; reason: string }): Awaitable<void>;
  settleRetry(id: string, input: { state: 'running' | 'succeeded' | 'failed' | 'cancelled'; reason?: string | undefined }): Awaitable<boolean>;
  addComment(key: string, input: { actor: Actor; body: string; executionId?: string }): Awaitable<Activity>;
  addTaskMetrics(key: string, input: AddTaskMetricsInput): Awaitable<TaskDetail>;
  // live agent status: keep a running session warm, and end it when the process exits
  touchAgentSession(key: string): Awaitable<void>;
  endAgentSession(key: string, executionId?: string): Awaitable<void>;
  // stale-claim reaper: read live-session heartbeats to detect orphaned in_progress claims
  listLiveAgents(): Awaitable<AgentSessionView[]>;
  // supervisor health: report a heartbeat each poll so the board knows the loop is alive
  recordSupervisorHeartbeat(input: UpsertSupervisor): Awaitable<void>;
  // agent transcript: tail the running session's raw JSONL live, then persist it whole at exit
  appendTranscript(key: string, input: AppendTranscriptInput): Awaitable<void>;
  saveTranscript(key: string, input: SaveTranscriptInput): Awaitable<void>;
}

/** Minimal readable-stream surface (node's `Readable` satisfies it). */
export interface StreamLike {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

/** Minimal child-process surface the supervisor needs (node's `ChildProcess` satisfies it). */
export interface SpawnedChild {
  readonly pid?: number | undefined;
  stdout: StreamLike | null;
  stderr: StreamLike | null;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  /** After 'exit', once stdout/stderr are fully read. */
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface SpawnRequest {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
}

export type SpawnFn = (req: SpawnRequest) => SpawnedChild;

/** A per-session log file sink (stdout+stderr streamed in). */
export interface LogWriter {
  write(chunk: string): void;
  end(): void;
}

/** How to launch the agentfactory MCP server inside each worker session. */
export interface McpServerSpec {
  command: string;
  args: string[];
}

/** Everything the supervisor needs from the outside world — all injectable for tests. */
export interface DispatcherDeps {
  /** Asks the providers for their quota in the background (core's QuotaReader); absent in most tests. */
  quota?: { tick(): void; stop(): void } | undefined;
  core: DispatcherCore;
  /** The machine this supervisor runs on, shown on the board. Default: resolveHost() (AGENTFACTORY_HOST, else the OS hostname). */
  host?: string | null | undefined;
  /** The version of this supervisor's build, reported on the heartbeat. Default: core's buildVersion(). */
  version?: string | undefined;
  spawn: SpawnFn;
  /** Resolves the `claude` CLI command (cached after first call). */
  resolveClaude: () => string | ResolvedCommand;
  resolveCodex: () => { command: string; args: string[] };
  /** Resolves the `agy` executable for Antigravity workers (resolveAgyCommand). */
  resolveAgy?: () => string;
  /** How long after a session's 'exit' to wait for its output pipes to close (a lingering
   *  descendant can hold them open) before reaping anyway. Default 2000 ms. */
  stdioCloseGraceMs?: number | undefined;
  /** How to launch the Antigravity ACP runner (`node <core>/dist/bin/antigravityRunner.js`). */
  agyRunner?: McpServerSpec;
  /** The agentfactory MCP server launch spec, inlined into each session's --mcp-config. */
  mcp: McpServerSpec;
  /** Opens a per-session log file. */
  openLog: (path: string) => LogWriter;
  /** Writes a per-session MCP config file (passed to `claude --mcp-config <path>`). */
  writeMcp: (path: string, contents: string) => void;
  /** Removes temporary per-session config files (`*.mcp.json`, `*.agy.json`) on reap/stop. */
  removeFile?: ((path: string) => void) | undefined;
  /** Directory for per-session log + MCP config files. */
  logDir: string;
  /** Epoch milliseconds — injected so session timeouts are testable without real time. */
  now: () => number;
  /** Base environment merged into each spawned session (production: `process.env`). */
  baseEnv?: NodeJS.ProcessEnv | undefined;
  /** Terminates a session and its descendants — on Windows the tracked child may be a cmd.exe
   *  shim, so a bare kill() would orphan the actual worker (see processTree.ts). */
  terminateProcessTree: (child: SpawnedChild, signal: NodeJS.Signals) => void;
  /** Console sink (injectable so tests can assert skip-list warnings). */
  console?: Pick<Console, 'log' | 'warn' | 'error'> | undefined;
  /** Fresh session id (UUID) per spawn — forced via `--session-id` to pin the transcript path. */
  uuid: () => string;
  /** Resolve a running session's transcript JSONL path (cwd + session id), or null if not yet present. */
  findTranscript: (cwd: string, sessionId: string) => string | null;
  /** Read new bytes of a transcript from `offset` to the last complete line; null if the file is absent. */
  tailFile: (path: string, offset: number) => { chunk: string; offset: number } | null;
  /** Read a transcript file in full; null if absent. */
  readFile: (path: string) => string | null;
  /** Optional overrides for task-folder worker record checks (tests). */
  folderGuard?: FolderGuardDeps | undefined;
}
