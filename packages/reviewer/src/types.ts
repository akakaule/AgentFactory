import type { QuotaTicket, QuotaView, QuotaStopInput, QuotaStopResult, ExecutionProfile, Status, Actor, Task, TaskDetail, Activity, BranchDiff, UpsertSupervisor, Workspace, AgentPromptKey, VisualizationMeta, RetryReservation, Execution, EngineSettings, AgentModels, AgentModelDefaults, AgentModelDefaultsReport, AddTaskMetricsInput, ResolvedCommand, GitAuth } from '@agentfactory/core';
import type { ReviewEngine } from './config.js';

/**
 * The slice of `@agentfactory/core` the reviewer drives. Declaring the surface (instead of
 * importing the concrete `Core`) lets tests pass a real in-memory core OR a fake, and
 * documents exactly which ops the supervisor touches. The reviewer is ADVISORY: it reads
 * tasks and posts one agent comment per review; it never approves, requests changes, or
 * changes status (a doc-stage verdict with no error finding auto-advances via core's add_comment hook).
 */
/** T or a promise of T — a sync core and the networked HttpCore both satisfy the slice (#45);
 *  the supervisor awaits every call. */
type Awaitable<T> = T | Promise<T>;

export interface ReviewerCore {
  listTasks(opts: { status?: Status | undefined; workspace?: string | undefined }): Awaitable<Task[]>;
  listWorkspaces(): Awaitable<Workspace[]>;
  getTask(key: string): Awaitable<TaskDetail>;
  // the configured reviewer/evaluator system prompt (workspace override → global default → '').
  resolveAgentPrompt(key: AgentPromptKey, workspace: string): Awaitable<string>;
  /** Managed git auth for fetching private remote refs (optional for fake test cores). */
  resolveGitAuth?(workspace: string): Awaitable<GitAuth | null>;
  /** Board-wide engine availability, re-read every tick so an operator toggle applies live. */
  getEngineSettings(): Awaitable<EngineSettings>;
  beginQuotaRead?(host: string | null): Awaitable<QuotaTicket | null>;
  recordQuotaRead?(input: unknown): Awaitable<boolean>;
  getQuota?(): Awaitable<QuotaView>;
  setQuotaWaits?(input: unknown): Awaitable<void>;
  /** Board per-role engine/model/effort (app_kv agent_models), re-read every tick. Optional: a
   *  core without it leaves the reviewer on its config file alone. */
  getAgentModels?(): Awaitable<AgentModels>;
  getAgentModelDefaults?(): Awaitable<AgentModelDefaults>;
  /** Report this reviewer's config-file model defaults so the board can show them. */
  reportAgentModelDefaults?(report: AgentModelDefaultsReport): Awaitable<void>;
  addComment(key: string, input: { actor: Actor; body: string; executionId?: string | undefined }): Awaitable<Activity>;
  /** Records a session's usage (Antigravity: read from the runner's ACP result; it exports no OTel). */
  addTaskMetrics?(key: string, input: AddTaskMetricsInput): Awaitable<unknown>;
  reserveExecution?(key: string, input: { operation: string; maxAttempts: number; owner?: string | null | undefined; startImmediately?: boolean | undefined; profile?: ExecutionProfile | null | undefined }): Awaitable<Execution | null>;
  touchExecution?(id: string): Awaitable<boolean>;
  reserveRetry(key: string, input: { operation: string; maxAttempts: number }): Awaitable<RetryReservation | null>;
  reconcileAbandonedRetryReservations?(graceMs: number): Awaitable<number>;
  settleRetry(id: string, input: { state: 'running' | 'succeeded' | 'failed' | 'cancelled'; reason?: string | undefined }): Awaitable<boolean>;
  recordQuotaStop?(key: string, input: QuotaStopInput): Awaitable<QuotaStopResult>;
  // store (or replace) a task's auto-generated change-visualization HTML (no actor axis)
  attachVisualization(key: string, input: { html: string; executionId?: string | undefined; revision?: { submissionId: number; headSha: string | null } | undefined }): Awaitable<VisualizationMeta>;
  // supervisor health: report a heartbeat each poll so the board knows the reviewer is alive
  recordSupervisorHeartbeat(input: UpsertSupervisor): Awaitable<void>;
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
  /** The review prompt, fed to the engine on STDIN (diffs are large/arbitrary — not argv). */
  stdin?: string | undefined;
}

export type SpawnFn = (req: SpawnRequest) => SpawnedChild;

/** A per-review log file sink (engine stdout+stderr streamed in for the transcript). */
export interface LogWriter {
  write(chunk: string): void;
  end(): void;
}

/** Everything the supervisor needs from the outside world — all injectable for tests. */
export interface ReviewerDeps {
  /** Asks the providers for their quota in the background (core's QuotaReader); absent in most tests. */
  quota?: { tick(): void; stop(): void } | undefined;
  core: ReviewerCore;
  /** The machine this supervisor runs on, shown on the board. Default: resolveHost() (AGENTFACTORY_HOST, else the OS hostname). */
  host?: string | null | undefined;
  /** The version of this supervisor's build, reported on the heartbeat. Default: core's buildVersion(). */
  version?: string | undefined;
  spawn: SpawnFn;
  /** Resolves a review engine CLI command (cached per engine after first call); for antigravity, the agy executable. */
  resolveEngine: (engine: ReviewEngine) => string | ResolvedCommand;
  /** How to launch core's Antigravity ACP runner (`node <core>/dist/bin/antigravityRunner.js`). */
  agyRunner?: { command: string; args: string[] } | undefined;
  /** Writes a per-session runner config file (Antigravity). */
  writeFile?: ((path: string, contents: string) => void) | undefined;
  /** How long after a session's 'exit' to wait for its output pipes to close (a lingering
   *  descendant can hold them open) before reaping anyway. Default 2000 ms. */
  stdioCloseGraceMs?: number | undefined;
  /** Computes a branch's merge-base diff (production: core's `branchDiff`). */
  computeDiff: (repoPath: string, branch: string) => Promise<BranchDiff>;
  /** Fetches a ref from origin into refs/remotes/origin/<ref> (production: core's `fetchRemoteRef`);
   *  used for pr-review tasks whose PR head isn't in the local store before diffing. */
  fetchRef: (repoPath: string, ref: string, workspace?: string) => Promise<void>;
  /** Diffs one recorded revision, base..head exactly as submitted (production: core's
   *  `revisionDiff`); throws NotFoundError when the commits are not in the local clone. */
  revisionDiff: (repoPath: string, baseSha: string, headSha: string) => Promise<BranchDiff>;
  /** Opens a per-review transcript log file. */
  openLog: (path: string) => LogWriter;
  /** Reads an engine's captured final message (codex `--output-last-message` file); '' if absent. */
  readOutput: (path: string) => string;
  /** Removes a prior Codex final-message file before an attempt number is reused. */
  clearOutput: (path: string) => void;
  /** Terminates the spawned engine and all descendants (important for Windows cmd shims). */
  terminateProcessTree: (child: SpawnedChild, signal: NodeJS.Signals) => void;
  /** Directory for per-review log + engine output files. */
  logDir: string;
  /** Epoch milliseconds — injected so review timeouts are testable without real time. */
  now: () => number;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Base environment merged into each spawned review (production: `process.env`). */
  baseEnv?: NodeJS.ProcessEnv | undefined;
  /** Console sink (injectable so tests can assert skip-list warnings). */
  console?: Pick<Console, 'log' | 'warn' | 'error'> | undefined;
}
