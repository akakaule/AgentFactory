import { existsSync } from 'node:fs';
import { removeCancelledWorktree, listTaskWorktreeKeys, buildFailureComment, InvalidTransitionError, NotFoundError, resolveServedWorkspaces, gitAuthConfigPairs, EXECUTION_LEASE_MS, claudeOtelEnv, resolveHost, buildVersion, sanitizeSessionEnv, type ResolvedCommand } from '@agentfactory/core';
import type { AddTaskMetricsInput, Stage, FailureReason, TaskDetail, Task, AgentPromptKey, AgentSessionView, EngineSettings, AgentModels, AgentModelDefaults, ModelProfile, ReportedRoles, QuotaView, QuotaSkip, ReleaseClaimOpts } from '@agentfactory/core';
import { defaultEngineSettings, normalizeEngineSettings, emptyAgentModels, resolveAgentModel, resolveReviewers, modelProfileArgs, profileFromArgs, stripModelArgs, chooseModelForQuota, isResolvedExecutable, toExecutionProfile, quotaSwitchNote, detectQuotaStop, parseClaudeResultError } from '@agentfactory/core';
import { parseAgyMetrics, agyFailed, agyError, agyPermissionDenials, ANTIGRAVITY_REPORTER_PREFIX } from '@agentfactory/core';
import type { DispatcherConfig, WorkerEngine } from './config.js';
import type { DispatcherDeps, SpawnedChild, LogWriter, RetryReservationLike, ExecutionLike } from './types.js';
import { buildWorkerPrompt, buildMcpConfig, buildSpawnArgs } from './claude.js';
import { parseCliMetrics, parseCliResultText, hasMetrics, parsePermissionDenials, type ParsedMetrics } from './metrics.js';
import { buildCodexArgs, parseCodexMetrics, codexFailed } from './codex.js';
import { buildAgyRunnerConfig } from './antigravity.js';
import { ensureFolderFree, recordWorkerStart, removeWorkerRecordIfMatches, worktreePath, type ProbeCache } from './folderGuard.js';

/** Live state for one spawned worker session. */
interface Session {
  engine: WorkerEngine;
  profile: ModelProfile;
  label: string;
  workspace: string;
  /** The queued key this session's MCP claim is pinned to. */
  predictedKey: string;
  attempt: number;
  maxAttempts: number;
  reservationId: string;
  executionId: string | null;
  child: SpawnedChild;
  logWriter: LogWriter;
  startedAtMs: number;
  /** Wall-clock ms when the session was spawned (fallback cutoff when deps.now() is 0-based in tests). */
  spawnedAtWallMs: number;
  /** Accumulated stdout — the JSON result envelope is parsed from here for metrics. */
  stdout: string;
  /** Bounded tail of stdout+stderr quoted in the release comment on a crash. */
  logTail: string;
  settled: boolean;
  timedOut: boolean;
  /** Workspace repo path = the session's `claude` cwd, which fixes its transcript dir. */
  cwd: string;
  /** Forced session id (UUID) — the transcript filename, passed via `--session-id`. */
  sessionId: string;
  /** Resolved transcript JSONL path once the file appears; null until then. */
  transcriptPath: string | null;
  /** Bytes of the transcript already tailed into the board. */
  transcriptOffset: number;
  /** The task key the transcript attaches to (the resolved claim); null until claimed. */
  transcriptKey: string | null;
  /** The task actually claimed by this worker, once observed. */
  claimedKey: string | null;
  /** Set when a completed merged delivery cancels this worker before it can publish. */
  cancelled: boolean;
  /** Set when a human cancels this worker's task: core already settled the attempt and the fence. */
  humanCancelled: boolean;
  /** Set when this worker's execution is no longer the current one for its task. */
  superseded: boolean;
  /** Temporary per-session config files (`*.mcp.json`, `*.agy.json`) deleted on reap/stop. */
  tempConfigPaths: string[];
  workerRecord?: { repo: string; key: string; pid: number; executionId: string | null } | undefined;
  /** The board's `running` mark for this attempt; a reap waits for it so `failed` never lands first. */
  marked?: Promise<void>;
  spawnRefund?: string | undefined;
  spawnError?: string | undefined;
}

/** Strip board/service tokens and host PAT env vars before merging a worker's scoped env. */
export function sanitizeWorkerBaseEnv(
  baseEnv: NodeJS.ProcessEnv | undefined,
  board?: { tokenEnv?: string | undefined; workerTokenEnv?: string | undefined } | undefined,
): NodeJS.ProcessEnv {
  return sanitizeSessionEnv(baseEnv, { extraStrip: [board?.tokenEnv, board?.workerTokenEnv] });
}

export const HOST_SHORTAGE_CODES = new Set(['ENOSPC', 'EMFILE', 'ENFILE', 'ENOMEM', 'EAGAIN']);
export const errorCode = (err: unknown): string | null =>
  err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code.trim() || null : null;
const formatLaunchError = (engine: WorkerEngine, err: unknown): string => {
  const code = errorCode(err);
  if (code) return `could not start ${engine}: ${code}`;
  return (((err instanceof Error ? err.message : String(err)).split(/\r?\n/, 1)[0] ?? '').trim() || `could not start ${engine}`).slice(0, 300);
};

const LOG_TAIL_CHARS = 4000;
const COMMENT_TAIL_LINES = 40;
/** Attempts (incl. the first) to land a claim release or reap before deferring to the stale reaper. */
const RELEASE_RETRIES = 60;
const REAP_RETRIES = 60;
const RETRY_RESERVATION_GRACE_MS = 30_000;
/** The cancelled-worktree cleanup runs in tick 1 and then every this many ticks (1, 21, 41, …). */
const CANCEL_CLEANUP_EVERY_TICKS = 20;

/** What a release posts to the board alongside the recovery edge. */
interface ReleaseOpts { reason: FailureReason | string; detail: string; body: string; attempt?: number | undefined; maxAttempts?: number | undefined; reservationId?: string | undefined; executionId?: string | undefined; stale?: ReleaseClaimOpts | undefined }

type LaunchReservation = RetryReservationLike & { executionId?: string | undefined };

interface ClaimedTask {
  key: string;
  status: string;
  stage: Stage;
  mergedCompletion?: boolean;
  cancelled?: boolean;
}

interface TickClaimCache {
  workspaceTasks: Map<string, Task[]>;
  claimed: Map<string, ClaimedTask | undefined>;
  details: Map<string, TaskDetail | null>;
}

/**
 * The supervisor. Polls the queue read-only and spawns one fresh headless worker
 * session per task (the session claims — the dispatcher never does), reaps each exit
 * to record measured metrics, and releases + retries the claim of any session that
 * dies mid-task. All side effects (spawn, clock, logs, console) are injected via deps.
 */
export class Dispatcher {
  private readonly running = new Map<string, Session>(); // label -> session
  /** UI/test cache only; retry decisions come from core's durable budget. */
  private readonly skipped = new Map<string, number>(); // task key → when it was observed at the persisted cap (ms)

  private engineSettings: EngineSettings = defaultEngineSettings();
  /** Board per-role model settings, read once per tick (empty = the config file decides). */
  private agentModels: AgentModels = emptyAgentModels();
  private modelDefaults: AgentModelDefaults = {};
  private quotaView: QuotaView | null = null;
  private warnedQuotaRead = false;
  private warnedQuotaWaits = false;
  private warnedQuotaStop = false;
  private reportedDefaults = false;

  private warnedNoEngine = false;
  /** Held task keys already logged, so the wait is reported once rather than every tick. */
  private readonly warnedIntakeHold = new Set<string>();
  private readonly warnedHost = new Set<string>();
  private readonly notedFolderWait = new Map<string, string>();
  private readonly folderProbedAt: ProbeCache = new Map();
  /** In-flight async reaps kicked off by child exit/error events. The next tick awaits them
   *  first, so reap ordering stays deterministic (and tests see settled state after a tick). */
  private readonly settling = new Set<Promise<void>>();
  private ticking = false; // re-entrancy guard (same shape as the reviewer's/watcher's)
  /** Releases that failed transiently (e.g. a board 503) — retried at the top of each tick so a
   *  claim is never stranded until the stale reaper's horizon just because one write failed. */
  private readonly pendingReleases: Array<{ key: string; opts: ReleaseOpts; tries: number }> = [];
  /** Exited sessions whose reap failed transiently (e.g. board unreachable when the worker exited) —
   *  retried on subsequent ticks so transcripts, failure summaries, and claim releases still land
   *  once the board recovers instead of stranding tasks until staleClaimMinutes. */
  private readonly pendingReaps: Array<{ session: Session; code: number | null; tries: number }> = [];
  private readonly prompt = buildWorkerPrompt();
  /** board-mode workspaces already warned about a missing repoPathOverride (once per run). */
  private readonly warnedNoOverride = new Set<string>();
  /** Ticks run so far; the cancelled-worktree cleanup runs on tick 1, 21, 41, … */
  private tickCount = 0;
  /** `<path>\0<reason>` of worktrees already reported as left, so each is logged once per run. */
  private readonly reportedLeftWorktrees = new Set<string>();
  private claudeCommand: ResolvedCommand | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly config: DispatcherConfig,
    private readonly deps: DispatcherDeps,
  ) {}

  /** Where this dispatcher runs: on its heartbeat, and handed to its workers so their sessions match. */
  private get host(): string | null {
    return this.deps.host === undefined ? resolveHost() : this.deps.host;
  }

  private get console(): Pick<Console, 'log' | 'warn' | 'error'> {
    return this.deps.console ?? console;
  }

  /** Begin polling on the configured interval. Runs one tick immediately. */
  start(): void {
    if (this.timer) return;
    if (this.config.staleClaimMinutes > 0 && this.config.staleClaimMinutes < this.config.maxSessionMinutes) {
      this.console.warn(
        `[dispatcher] staleClaimMinutes (${this.config.staleClaimMinutes}) < maxSessionMinutes (${this.config.maxSessionMinutes}); ` +
          `the reaper may release a still-alive orphaned worker mid-gap — raise it to at least maxSessionMinutes`,
      );
    }
    void this.safeTick();
    this.timer = setInterval(() => void this.safeTick(), this.config.pollSeconds * 1000);
  }

  /** Stop polling and kill any in-flight sessions. */
  stop(): void {
    this.deps.quota?.stop();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const session of this.running.values()) {
      try {
        this.deps.terminateProcessTree(session.child, 'SIGTERM');
      } catch {
        /* best-effort */
      }
      this.removeTempFiles(session.tempConfigPaths);
    }
  }

  /** One tick; never overlaps itself (over HTTP a slow board call outlives the poll interval —
   *  two interleaved ticks each saw a free slot and double-spawned) and never lets an error
   *  kill the interval. */
  async safeTick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.tick();
    } catch (err) {
      this.console.error(`[dispatcher] tick failed: ${(err as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  /** One poll cycle: settle pending reaps, enforce session timeouts, then spawn for each
   *  workspace's free slots. */
  async tick(): Promise<void> {
    const cleanupPass = this.tickCount++ % CANCEL_CLEANUP_EVERY_TICKS === 0;
    await Promise.all([...this.settling]); // exits since the last tick finish reaping first
    await this.touchLiveSessions();
    await this.reconcileExecutions();
    const tickClaims: TickClaimCache = { workspaceTasks: new Map(), claimed: new Map(), details: new Map() };
    await this.cancelCompletedSessions(tickClaims);
    await Promise.all([...this.settling]);
    await this.refreshEngineSettings();
    await this.refreshAgentModels();
    await this.refreshQuota();
    await this.reportModelDefaults();
    await this.reconcileAbandonedReservations();
    await this.drainPendingReaps();
    await this.drainPendingReleases();
    await this.enforceTimeouts();
    // Timeout kills emit child exit synchronously on some platforms; finish that reap before
    // polling so a freed slot can be used in this cycle without competing with the old session.
    await Promise.all([...this.settling]);
    await this.tailTranscripts(tickClaims);
    const served = await this.servedWorkspaces();
    await this.recordHeartbeat(served);
    this.deps.quota?.tick();
    await this.reapStaleClaims(served);
    if (cleanupPass) await this.cleanupCancelledWorktrees(served);
    for (const workspace of served) await this.pollWorkspace(workspace);
    await Promise.all([...this.settling]); // exits fired during this tick (fast sessions) too
  }

  /** Board engine toggles, read once per tick. A failed read keeps the previous tick's answer. */
  private async refreshEngineSettings(): Promise<void> {
    try {
      // normalized: a board older than an engine omits its key (a missing engine reads as its default)
      this.engineSettings = normalizeEngineSettings(await this.deps.core.getEngineSettings());
    } catch (err) {
      this.console.warn(`[dispatcher] could not read engine settings; keeping previous: ${(err as Error).message}`);
    }
  }

  /** Board model settings, read once per tick. A failed read keeps the previous tick's answer. */
  private async refreshAgentModels(): Promise<void> {
    if (!this.deps.core.getAgentModels) return;
    try {
      this.agentModels = await this.deps.core.getAgentModels();
    } catch (err) {
      this.console.warn(`[dispatcher] could not read agent model settings; keeping previous: ${(err as Error).message}`);
    }
    if (this.deps.core.getAgentModelDefaults) {
      try { this.modelDefaults = await this.deps.core.getAgentModelDefaults(); } catch { /* older board */ }
    }
  }

  /** Tell the board what this config file sets per stage (shown next to unset roles). Sent on the
   *  first tick that reaches the board; best-effort and informational. */
  private async reportModelDefaults(): Promise<void> {
    if (this.reportedDefaults || !this.deps.core.reportAgentModelDefaults) return;
    const stages: NonNullable<ReportedRoles['stages']> = {};
    for (const stage of ['description', 'plan', 'implementation'] as const) {
      const engine = this.config.stageEngines?.[stage] ?? 'claude';
      const globalArgs = this.engineGlobalArgs(engine);
      stages[stage] = profileFromArgs(engine, globalArgs, this.config.stageArgs?.[stage] ?? []);
    }
    try {
      await this.deps.core.reportAgentModelDefaults({ supervisor: this.config.name || 'dispatcher', kind: 'dispatcher', roles: { stages } });
      this.reportedDefaults = true;
    } catch (err) {
      this.console.warn(`[dispatcher] could not report model defaults: ${(err as Error).message}`);
    }
  }

  /** Provider quota & fallback lists, read once per tick. On error, quota reads unknown so work never stops. */
  private async refreshQuota(): Promise<void> {
    if (!this.deps.core.getQuota) return;
    try { this.quotaView = await this.deps.core.getQuota(); this.warnedQuotaRead = false; } catch (err) {
      this.quotaView = null;
      if (!this.warnedQuotaRead) { this.warnedQuotaRead = true; this.console.warn(`[dispatcher] could not read quota; treating as unknown: ${(err as Error).message}`); }
    }
  }

  /** Effective configured reviewers for exclusion: board -> reported reviewer file defaults -> default (codex). */
  private effectiveReviewers(workspace: string): ModelProfile[] {
    const board = resolveReviewers<ModelProfile>(this.agentModels, workspace);
    if (board?.length) return board;
    const file = Object.values(this.modelDefaults).filter((d) => d.kind === 'reviewer').flatMap((d) => d.roles.reviewers ?? [])
      .map((p) => ({ engine: p.engine, ...(p.model ? { model: p.model } : {}) }));
    return file.length > 0 ? file : [{ engine: 'codex' }];
  }

  private availableEngines(): ReadonlySet<WorkerEngine> {
    const out = new Set<WorkerEngine>();
    try { if (isResolvedExecutable(this.resolveCommand().command)) out.add('claude'); } catch { /* not installed */ }
    try { if (isResolvedExecutable(this.deps.resolveCodex().command)) out.add('codex'); } catch { /* not installed */ }
    if (this.deps.resolveAgy && this.deps.agyRunner) try { if (isResolvedExecutable(this.deps.resolveAgy())) out.add('antigravity'); } catch { /* not installed */ }
    return out;
  }

  /** Resolve engine, model, effort and CLI args ONCE before reservation: engine-off rule first, then quota + fallbacks. */
  private resolveLaunch(stage: Stage, workspace: string):
    | { kind: 'run'; engine: WorkerEngine; profile: ModelProfile; globalArgs: string[]; stageArgs: string[]; switchedFrom?: QuotaSkip | undefined; engineFallbackFrom?: WorkerEngine | undefined }
    | { kind: 'wait'; engine: WorkerEngine; pool: string | null; resetsAt: string | null; reason: string }
    | { kind: 'disabled' } {
    const board = resolveAgentModel(this.agentModels, stage, workspace);
    const fileEngine = this.config.stageEngines?.[stage] ?? 'claude';
    const fileToProfile = (engine: WorkerEngine, stageArgs: readonly string[]): ModelProfile => {
      const p = profileFromArgs(engine, this.engineGlobalArgs(engine), stageArgs);
      return { engine: p.engine, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort as NonNullable<ModelProfile['effort']> } : {}) };
    };
    const configured = board ?? fileToProfile(fileEngine, this.config.stageArgs?.[stage] ?? []);
    const choice = chooseModelForQuota({
      role: 'worker', configured: [configured], engines: this.engineSettings, available: this.availableEngines(),
      entries: this.quotaView?.entries ?? [], holds: this.quotaView?.holds, host: this.host, fallbacks: this.quotaView?.fallbacks?.[workspace] ?? [],
      exclude: this.effectiveReviewers(workspace), engineDefault: (e) => fileToProfile(e, []), now: this.deps.now(),
    });
    if (choice.kind !== 'run') return choice;
    const chosen = choice.profiles[0]!;
    const override = Boolean(choice.switchedFrom || (!choice.engineFallbackFrom && board));
    const globalArgs = override ? stripModelArgs(chosen.engine, this.engineGlobalArgs(chosen.engine)) : this.engineGlobalArgs(chosen.engine);
    const stageArgs = choice.switchedFrom ? modelProfileArgs(chosen) : choice.engineFallbackFrom ? [] : board ? modelProfileArgs(board) : (this.config.stageArgs?.[stage] ?? []);
    return { kind: 'run', engine: chosen.engine, profile: chosen, globalArgs, stageArgs, switchedFrom: choice.switchedFrom, engineFallbackFrom: choice.engineFallbackFrom };
  }

  private async syncQuotaWaits(workspace: string, waits: Array<{ taskKey: string; engine: WorkerEngine; pool: string | null; resetsAt: string | null }>): Promise<void> {
    if (!this.deps.core.setQuotaWaits) return;
    try { await this.deps.core.setQuotaWaits({ host: this.host ?? '', role: 'worker', workspace, waits }); this.warnedQuotaWaits = false; } catch (err) {
      if (!this.warnedQuotaWaits) { this.warnedQuotaWaits = true; this.console.warn(`[dispatcher] could not report quota waits: ${(err as Error).message}`); }
    }
  }

  private async reconcileAbandonedReservations(): Promise<void> {
    if (!this.deps.core.reconcileAbandonedRetryReservations) return;
    try {
      await this.deps.core.reconcileAbandonedRetryReservations(RETRY_RESERVATION_GRACE_MS);
    } catch (err) {
      this.console.warn(`[dispatcher] could not reconcile abandoned retry reservations: ${(err as Error).message}`);
    }
  }

  /** A live pre-claim execution is touched once per owning tick — possibly by another dispatcher
   *  with its own pollSeconds — so it is only called abandoned once its heartbeat outlived the
   *  execution lease (or two of this cadence, if longer): the same lease that guards claims. */
  private async reconcileExecutions(): Promise<void> {
    if (!this.deps.core.reconcileExecutions) return;
    const graceMs = Math.max(EXECUTION_LEASE_MS, 2 * this.config.pollSeconds * 1000);
    try { await this.deps.core.reconcileExecutions(graceMs); }
    catch (err) { this.console.warn(`[dispatcher] could not reconcile abandoned executions: ${(err as Error).message}`); }
  }

  /** Retry full session reaps that failed transiently (e.g. board down when worker exited). */
  private async drainPendingReaps(): Promise<void> {
    const pending = this.pendingReaps.splice(0);
    for (const entry of pending) {
      try {
        await this.reapSettled(entry.session, entry.code);
      } catch (err) {
        if (entry.tries + 1 < REAP_RETRIES) {
          this.pendingReaps.push({ ...entry, tries: entry.tries + 1 });
          this.console.warn(
            `[dispatcher] retry reap of ${entry.session.label} failed (${(err as Error).message}); ` +
              `will retry next tick (${entry.tries + 1}/${REAP_RETRIES})`,
          );
        } else {
          this.console.error(
            `[dispatcher] reap of ${entry.session.label} failed after ${REAP_RETRIES} tries: ${(err as Error).message} — the stale-claim reaper is the fallback`,
          );
        }
      }
    }
  }

  /** Retry releases that failed transiently on a previous tick (bounded per entry). */
  private async drainPendingReleases(): Promise<void> {
    const pending = this.pendingReleases.splice(0);
    for (const p of pending) await this.releaseClaim(p.key, p.opts, p.tries);
  }

  /** Run a child-exit reap in the background, tracked so tick() can await stragglers. */
  private trackReap(session: Session, code: number | null): void {
    const p = this.reap(session, code).catch((err) => {
      this.console.error(`[dispatcher] reap of ${session.label} failed: ${(err as Error).message}`);
    });
    this.settling.add(p);
    void p.finally(() => this.settling.delete(p));
  }

  /**
   * The workspace slugs to serve this tick: the explicit `workspaces` allowlist if set, else every
   * workspace in the DB, minus `excludeWorkspaces`. Re-read each tick so a newly-created workspace
   * is dispatched automatically (opt-out model).
   */
  async servedWorkspaces(): Promise<string[]> {
    return resolveServedWorkspaces(
      (await this.deps.core.listWorkspaces()).map((w) => w.name),
      { workspaces: this.config.workspaces, exclude: this.config.excludeWorkspaces },
    );
  }

  /** Report a heartbeat so the board's health view knows this supervisor is alive. Best-effort. */
  private async recordHeartbeat(served: string[]): Promise<void> {
    try {
      await this.deps.core.recordSupervisorHeartbeat({
        name: this.config.name,
        kind: 'dispatcher',
        workspaces: served,
        inFlight: this.running.size,
        capacity: this.config.maxConcurrent * served.length,
        pollSeconds: this.config.pollSeconds,
        host: this.host,
        version: this.deps.version ?? buildVersion(),
      });
    } catch {
      /* health is advisory — never let a heartbeat write break the poll loop */
    }
  }

  /** Number of live sessions currently serving a workspace. */
  runningCount(workspace?: string): number {
    if (workspace === undefined) return this.running.size;
    let n = 0;
    for (const s of this.running.values()) if (s.workspace === workspace) n += 1;
    return n;
  }

  /** True once a task has burned its attempts and is no longer served. */
  isSkipListed(key: string): boolean {
    return this.skipped.has(key);
  }

  // -- timeouts --------------------------------------------------------------

  /**
   * Kill sessions past maxSessionMinutes whose worker has also gone quiet on the board. Process
   * liveness (this supervisor's own touches) and the board heartbeat are deliberately separate:
   * only the worker's own report_progress (`phaseAt`) proves it is still making progress.
   */
  private async enforceTimeouts(): Promise<void> {
    const capMs = this.config.maxSessionMinutes * 60_000;
    const idleMs = this.config.sessionIdleMinutes * 60_000;
    const now = this.deps.now();
    const overdue = [...this.running.values()].filter((s) => !s.timedOut && !s.settled && !s.cancelled && !s.humanCancelled && !s.superseded && now - s.startedAtMs > capMs);
    if (overdue.length === 0) return;
    const progressAt = idleMs > 0 ? await this.workerProgress() : new Map<string, string>();
    for (const session of overdue) {
      const seenMs = Date.parse(progressAt.get(session.claimedKey ?? session.predictedKey) ?? '');
      if (Number.isFinite(seenMs) && now - seenMs <= idleMs) continue; // slow but alive
      session.timedOut = true;
      this.appendLog(session, `\n[dispatcher] session exceeded maxSessionMinutes (${this.config.maxSessionMinutes}m) with no worker heartbeat in the last ${this.config.sessionIdleMinutes}m; killing\n`);
      try {
        // kill the TREE: on Windows the tracked child is a cmd.exe shim — killing only it
        // would leave the actual claude/codex worker running against a re-queued task
        this.deps.terminateProcessTree(session.child, 'SIGKILL');
      } catch {
        /* the exit handler still runs the crash path */
      }
    }
  }

  /** Task key → the worker's last report_progress on the board. An unreadable board yields no
   *  heartbeats, so overdue sessions fall back to the plain wall-clock cap. */
  private async workerProgress(): Promise<Map<string, string>> {
    const progressAt = new Map<string, string>();
    try {
      for (const a of await this.deps.core.listLiveAgents()) if (a.phaseAt) progressAt.set(a.key, a.phaseAt);
    } catch (err) {
      this.console.warn(`[dispatcher] could not read worker heartbeats; enforcing the plain session cap: ${(err as Error).message}`);
    }
    return progressAt;
  }

  // -- stale-claim reaping ---------------------------------------------------

  /**
   * Release `in_progress` claims that have gone silent — a dispatcher orphan left by a restart
   * (this process no longer holds the child, so enforceTimeouts/reap can never see it) or an
   * abandoned interactive `/work-task` claim. Staleness = now − (live agent_session heartbeat,
   * else claimed_at) > staleClaimMinutes. A claim this dispatcher is actively running is skipped
   * (governed by enforceTimeouts, kept warm by touchLiveSessions). Runs each tick before
   * pollWorkspace so a freed task is re-served in the same cycle. The execution fence cannot stop
   * an orphaned worker from writing to Git; this reaper currently releases stale claims without
   * confirming process-tree termination, so a replacement worker may reuse a worktree the orphan
   * is still editing.
   */
  private async reapStaleClaims(served: string[]): Promise<void> {
    if (this.config.staleClaimMinutes <= 0) return;
    const thresholdMs = this.config.staleClaimMinutes * 60_000;
    const now = this.deps.now();

    // task key -> last live session snapshot. Best-effort: an observability read must never break the tick.
    const heartbeats = new Map<string, { heartbeatAt: string; agentSessionId: number }>();
    try {
      for (const a of await this.deps.core.listLiveAgents()) heartbeats.set(a.key, { heartbeatAt: a.heartbeatAt, agentSessionId: a.agentSessionId });
    } catch (err) {
      this.console.error(`[dispatcher] stale-claim scan skipped: listLiveAgents failed: ${(err as Error).message}`);
      return;
    }

    for (const workspace of served) {
      for (const task of await this.deps.core.listTasks({ status: 'in_progress', workspace })) {
        if (task.claimedAt === null) continue; // not claimed yet (no worker claim to reap)
        if (task.claimedBy !== null && this.running.has(task.claimedBy)) continue; // our own live child
        if (this.hasRunningFor(task.key)) continue; // a session we just spawned, not yet claimed

        const initial = heartbeats.get(task.key);
        const lastSeen = initial?.heartbeatAt ?? task.claimedAt;
        if (!lastSeen) continue; // no signal at all — leave it for a human
        const seenMs = Date.parse(lastSeen);
        if (!Number.isFinite(seenMs) || now - seenMs <= thresholdMs) continue;

        // Read the execution first, then re-verify claim and live heartbeat above recordRetryFailure:
        // a replacement claim landing anywhere in between either aborts here or makes releaseClaim
        // fail closed on the stale executionId.
        const orphanExecution = await this.deps.core.getCurrentExecution?.(task.key);
        const fresh = await this.tryGetTask(task.key);
        if (!fresh || fresh.status !== 'in_progress' || fresh.claimedAt === null
            || fresh.claimedBy !== task.claimedBy || fresh.claimedAt !== task.claimedAt) continue;
        let freshLive: AgentSessionView | undefined;
        try {
          freshLive = (await this.deps.core.listLiveAgents()).find((a) => a.key === task.key);
        } catch {
          continue;
        }
        if (freshLive?.agentSessionId !== initial?.agentSessionId) continue;
        const freshSeen = freshLive?.heartbeatAt ?? fresh.claimedAt;
        const freshSeenMs = Date.parse(freshSeen);
        if (!Number.isFinite(freshSeenMs) || now - freshSeenMs <= thresholdMs) continue;
        if (task.stage === 'implementation' && !(await this.guardTaskFolder(workspace, task.key, async () => fresh, orphanExecution?.id ?? null)).ok) continue;

        const ageMinutes = Math.round((now - freshSeenMs) / 60_000);
        const label = task.claimedBy ?? 'unknown';
        const retryOperation = `dispatcher:${task.stage}`;
        const labelAttempt = this.parseAttempt(task.claimedBy);
        let orphanAttempt = this.parseAttempt(task.claimedBy, task.key);
        let orphanMaxAttempts = task.failure?.maxAttempts ?? this.config.maxAttempts;
        if (labelAttempt !== undefined && this.deps.core.recordRetryFailure) {
          const budget = await this.deps.core.getRetryBudget?.(task.key, retryOperation);
          orphanMaxAttempts = budget?.maxAttempts ?? orphanMaxAttempts;
          // If the label names another task (worker claimed a different task than predicted),
          // trust this task's recorded retry budget instead of the other task's attempt number.
          orphanAttempt ??= budget && budget.attemptsUsed > 0 ? budget.attemptsUsed : 1;
          if (!orphanExecution) await this.deps.core.recordRetryFailure(task.key, {
            operation: retryOperation,
            maxAttempts: orphanMaxAttempts,
            attempt: orphanAttempt,
            reason: 'stale claim reclaimed',
          });
        }
        this.console.log(`[dispatcher] reaping stale claim ${task.key} (claimed by ${label}, no heartbeat for ${ageMinutes}m)`);
        await this.releaseClaim(task.key, {
          ...(orphanExecution ? { executionId: orphanExecution.id } : {}),
          stale: {
            staleBefore: new Date(now - thresholdMs).toISOString(),
            ...(initial?.agentSessionId !== undefined ? { agentSessionId: initial.agentSessionId } : {}),
            ...(orphanAttempt !== undefined ? { attempt: orphanAttempt, maxAttempts: orphanMaxAttempts } : {}),
          },
          reason: 'stale',
          detail: `claim by \`${label}\` looks abandoned — no heartbeat for ${ageMinutes}m (staleClaimMinutes ${this.config.staleClaimMinutes})`,
          body:
            'The supervisor found this task `in_progress` with no live agent activity — typically an ' +
            'orphaned claim after a supervisor or session crash. Releasing it back to the queue for pickup.',
          attempt: orphanAttempt,
          ...(orphanAttempt !== undefined ? { maxAttempts: orphanMaxAttempts } : {}),
        });
      }
    }
  }

  /** getTask that swallows a NotFound race (the task vanished under us), returning null. */
  private async tryGetTask(key: string): Promise<TaskDetail | null> {
    try {
      return await this.deps.core.getTask(key);
    } catch {
      return null;
    }
  }

  /**
   * Attempt number embedded in a dispatcher worker label (`ws#KEY-aN`), or undefined for a plain
   * (interactive `/work-task`) label. When `taskKey` is given, only matches labels for that task.
   */
  private parseAttempt(label: string | null, taskKey?: string): number | undefined {
    const m = label?.match(/^.+#(.+)-a(\d+)$/);
    if (!m) return undefined;
    if (taskKey !== undefined && m[1] !== taskKey) return undefined;
    return Number(m[2]);
  }

  // -- liveness --------------------------------------------------------------

  /** Keep each running session's live row warm between agent milestones (best-effort liveness). */
  private async touchLiveSessions(): Promise<void> {
    for (const s of this.running.values()) {
      if (s.settled) continue;
      try {
        await this.deps.core.touchAgentSession(s.predictedKey);
        if (s.executionId && this.deps.core.touchExecution) await this.deps.core.touchExecution(s.executionId);
      } catch {
        /* best-effort — a missing live row (not yet claimed / already ended) is fine */
      }
    }
  }

  /**
   * Remove the worktrees a cancelled task left under each served workspace's local clone
   * (`<repoPath>/.worktrees/<key>`; path overrides apply), but only when nothing unpublished would
   * be lost: a merge in progress is aborted, and the worktree goes only if it is clean and its head
   * is on origin (core's `removeCancelledWorktree`; never `--force`, the branch is kept). A worktree
   * whose task is in any other status, or that one of this dispatcher's sessions still owns, is not
   * touched. Never throws: a failure is logged and the pass and the tick go on.
   */
  private async cleanupCancelledWorktrees(served: readonly string[]): Promise<void> {
    if (!this.config.cleanupCancelled) return;
    try {
      const busy = new Set<string>();
      for (const session of this.running.values()) {
        busy.add(session.predictedKey);
        if (session.claimedKey) busy.add(session.claimedKey);
      }
      for (const workspace of served) {
        const repo = await this.repoPath(workspace);
        if (!repo) continue;
        let keys: string[];
        try {
          keys = listTaskWorktreeKeys(repo);
        } catch (err) {
          this.console.warn(`[dispatcher] could not list the worktrees in ${repo}: ${(err as Error).message}`);
          continue;
        }
        for (const key of keys) {
          if (busy.has(key)) continue;
          // read per key: the task listing hides archived rows, and a cancelled task is often archived
          const task = await this.tryGetTask(key);
          if (task?.status !== 'cancelled') continue;
          try {
            const result = await removeCancelledWorktree(repo, key);
            if (result.outcome === 'removed') {
              this.console.log(`[dispatcher] ${key}: removed the worktree of the cancelled task`);
            } else if (result.outcome === 'uncommitted' || result.outcome === 'unpublished') {
              const reason = result.outcome === 'uncommitted' ? 'uncommitted changes' : 'head not published';
              const seen = `${result.path}\0${reason}`;
              if (!this.reportedLeftWorktrees.has(seen)) {
                this.reportedLeftWorktrees.add(seen);
                this.console.log(`[dispatcher] ${key}: left the worktree of the cancelled task at ${result.path}: ${reason}`);
              }
            }
          } catch (err) {
            this.console.warn(`[dispatcher] ${key}: cleanup of the cancelled task's worktree failed: ${(err as Error).message}`);
          }
        }
      }
    } catch (err) {
      this.console.warn(`[dispatcher] cancelled-worktree cleanup failed: ${(err as Error).message}`);
    }
  }

  /** Stop a worker whose approved delivery was completed by another supervisor while it ran,
   *  whose task a human cancelled, or whose execution was cancelled (e.g. human release/reassign). */
  private async cancelCompletedSessions(tickClaims?: TickClaimCache): Promise<void> {
    for (const session of this.running.values()) {
      if (session.settled || session.cancelled || session.humanCancelled || session.superseded) continue;
      const claimed = await this.findClaimed(session, tickClaims);
      const key = claimed?.key ?? session.claimedKey ?? session.predictedKey;
      if (session.executionId !== null && key === session.predictedKey && this.deps.core.getExecution) {
        let own: { id: string; state: ExecutionLike['state']; terminalReason: string | null } | null;
        try { own = await this.deps.core.getExecution(session.executionId); } catch (err) {
          if (err instanceof NotFoundError) own = null; // older board without GET /executions/:id
          else {
            this.console.warn(`[dispatcher] could not read execution ${session.executionId} for ${key}: ${(err as Error).message}`);
            continue;
          }
        }
        if (own !== null) {
          if (own.state === 'cancelled') {
            if (own.terminalReason === 'task cancelled') {
              this.terminateSession(session, 'humanCancelled', `\n[dispatcher] ${key} was cancelled by a human; terminating worker\n`, `cancelled ${key}`);
            } else if (own.terminalReason === 'delivery already merged') {
              this.terminateSession(session, 'cancelled', '\n[dispatcher] merged delivery completed elsewhere; terminating repair worker\n', `completed repair ${key}`);
            } else {
              this.terminateSession(session, 'superseded', `\n[dispatcher] ${key} execution ${session.executionId} was cancelled (${own.terminalReason ?? 'superseded'}); terminating worker\n`, `superseded ${key}`);
            }
          }
          continue;
        }
      }
      const cachedRow = tickClaims?.workspaceTasks.get(session.workspace)?.find((t) => t.key === key);
      const task = cachedRow
        ?? (tickClaims?.details.has(key) ? tickClaims.details.get(key) : await this.tryGetTask(key));
      if (task?.status === 'cancelled' || claimed?.cancelled) {
        this.terminateSession(session, 'humanCancelled', `\n[dispatcher] ${key} was cancelled by a human; terminating worker\n`, `cancelled ${key}`);
        continue;
      }
      const merged = task?.status === 'done' && task.delivery?.prState === 'merged';
      if (!merged && !claimed?.mergedCompletion) continue;
      this.terminateSession(session, 'cancelled', '\n[dispatcher] merged delivery completed elsewhere; terminating repair worker\n', `completed repair ${key}`);
    }
  }

  private terminateSession(session: Session, flag: 'cancelled' | 'humanCancelled' | 'superseded', note: string, desc: string): void {
    session[flag] = true;
    this.appendLog(session, note);
    try { this.deps.terminateProcessTree(session.child, 'SIGKILL'); } catch (err) {
      session[flag] = false;
      this.console.warn(`[dispatcher] could not stop ${desc}: ${(err as Error).message}`);
    }
  }

  /**
   * Tail each running session's transcript JSONL into the board so the drawer shows what the
   * agent is actually doing, live. We attach to the *claimed* task (not the predicted one), so
   * we wait until the session has claimed; the small pre-claim portion is caught up from offset 0
   * once we resolve the file. Wholly best-effort — capture must never break the poll loop.
   */
  private async tailTranscripts(tickClaims?: TickClaimCache): Promise<void> {
    for (const s of this.running.values()) {
      if (s.settled) continue;
      try {
        if (s.engine === 'codex' || s.engine === 'antigravity') {
          const claimed = await this.findClaimed(s, tickClaims);
          if (claimed && s.stdout.length > s.transcriptOffset) {
            const end = s.stdout.lastIndexOf('\n') + 1;
            if (end > s.transcriptOffset) {
              await this.deps.core.appendTranscript(claimed.key, {
                chunk: s.stdout.slice(s.transcriptOffset, end), attempt: s.attempt, sessionId: s.sessionId, engine: s.engine,
                ...(s.executionId ? { executionId: s.executionId } : {}),
              });
              s.transcriptOffset = end;
            }
          }
          continue;
        }
        if (s.transcriptKey === null) {
          const claimed = await this.findClaimed(s, tickClaims);
          if (!claimed) continue; // not claimed yet — attach once we know the task
          s.transcriptKey = claimed.key;
        }
        if (s.transcriptPath === null) {
          s.transcriptPath = this.deps.findTranscript(s.cwd, s.sessionId);
          if (s.transcriptPath === null) continue; // file not written yet
        }
        const slice = this.deps.tailFile(s.transcriptPath, s.transcriptOffset);
        if (slice && slice.chunk) {
          await this.deps.core.appendTranscript(s.transcriptKey, { chunk: slice.chunk, attempt: s.attempt, sessionId: s.sessionId, ...(s.executionId ? { executionId: s.executionId } : {}) });
          s.transcriptOffset = slice.offset;
        }
      } catch {
        /* best-effort — transcript capture is observability, never control flow */
      }
    }
  }

  /** Persist a session's full transcript at exit so it survives worktree prune + ~/.claude GC. */
  private async persistTranscript(session: Session, key: string): Promise<void> {
    try {
      if (session.engine === 'codex' || session.engine === 'antigravity') {
        if (session.stdout.trim()) await this.deps.core.saveTranscript(key, {
          raw: session.stdout, attempt: session.attempt, sessionId: session.sessionId, engine: session.engine,
          ...(session.executionId ? { executionId: session.executionId } : {}),
        });
        return;
      }
      const path = session.transcriptPath ?? this.deps.findTranscript(session.cwd, session.sessionId);
      if (!path) return;
      const raw = this.deps.readFile(path);
      if (raw && raw.trim()) await this.deps.core.saveTranscript(key, { raw, attempt: session.attempt, sessionId: session.sessionId, ...(session.executionId ? { executionId: session.executionId } : {}) });
    } catch {
      /* best-effort */
    }
  }

  // -- spawning --------------------------------------------------------------

  private async pollWorkspace(workspace: string): Promise<void> {
    const queued = await this.deps.core.listTasks({ status: 'queued', workspace });
    this.clearRestarted(queued); // an operator restart forgives a task's burned attempts before we decide to skip it
    const slots = this.config.maxConcurrent - this.runningCount(workspace);
    if (slots <= 0) return;
    let spawned = 0;
    const waits: Array<{ taskKey: string; engine: WorkerEngine; pool: string | null; resetsAt: string | null }> = [];
    for (const task of queued) {
      if (spawned >= slots) break;
      if (task.delivery?.prState === 'merged') {
        try {
          await this.deps.core.completeDelivery(task.key, 'Reconciled before dispatch; no implementation worker needed.');
          continue;
        } catch (err) {
          if (!(err instanceof InvalidTransitionError)) throw err;
          // It may have a replacement PR or have moved since listTasks. Only the former is work.
          if ((await this.deps.core.getTask(task.key)).status !== 'queued') continue;
        }
      }
      if (task.unmetDependencyCount > 0) continue;
      if (task.intakeHold) {
        // Intake pending hold: claims are refused until the current revision is assessed (bounded
        // by maxHoldMinutes) — spawning would only produce a worker that claims nothing.
        if (!this.warnedIntakeHold.has(task.key)) this.console.log(`[dispatcher] ${task.key}: waiting for its intake assessment (at most until ${task.intakeHold.until})`);
        this.warnedIntakeHold.add(task.key);
        continue;
      }
      this.warnedIntakeHold.delete(task.key);
      // Worker host: a task bound to another machine is left for the dispatcher there (core would
      // refuse the reservation anyway). Names compare case-insensitively, as core does.
      const workerHost = task.workerHost ?? null;
      if (workerHost !== null && workerHost.toLowerCase() !== (this.host ?? '').toLowerCase()) {
        if (!this.warnedHost.has(task.key)) this.console.log(`[dispatcher] ${task.key}: runs on host ${workerHost}; leaving it for a dispatcher there`);
        this.warnedHost.add(task.key);
        continue;
      }
      this.warnedHost.delete(task.key);
      if (this.skipped.has(task.key)) continue;
      if (this.hasRunningFor(task.key)) continue; // already spawned this cycle / not yet claimed
      await this.refreshQuota();
      const launch = this.resolveLaunch(task.stage, workspace);
      if (launch.kind === 'disabled') {
        // Every engine is switched off on the board: leave the task queued and untouched (no
        // attempt burned) until an operator re-enables one.
        if (!this.warnedNoEngine) this.console.warn('[dispatcher] all agent engines are disabled on the board; leaving queued tasks untouched');
        this.warnedNoEngine = true;
        continue;
      }
      this.warnedNoEngine = false;
      if (launch.kind === 'wait') {
        waits.push({ taskKey: task.key, engine: launch.engine, pool: launch.pool, resetsAt: launch.resetsAt });
        continue;
      }
      const folder = task.stage === 'implementation' ? await this.guardTaskFolder(workspace, task.key, () => this.tryGetTask(task.key)) : { ok: true };
      if (!folder.ok) continue;
      const execProfile = toExecutionProfile(launch.profile, launch.switchedFrom);
      let reservation: LaunchReservation | null;
      if (this.deps.core.reserveExecution) {
        let execution: ExecutionLike | null;
        try {
          execution = await this.deps.core.reserveExecution(task.key, {
            operation: `dispatcher:${task.stage}`, maxAttempts: this.config.maxAttempts,
            owner: `${workspace}#${task.key}`, startImmediately: true, host: this.host ?? null, profile: execProfile,
          });
        } catch (err) {
          // Another supervisor's live execution owns the task, or it left the queue since
          // listTasks: not this task's turn — and not an exhausted budget, so no skip-list.
          if (err instanceof InvalidTransitionError) continue;
          throw err;
        }
        reservation = execution ? ({ ...execution, executionId: execution.id } as LaunchReservation) : null;
      } else {
        reservation = await this.deps.core.reserveRetry(task.key, { operation: `dispatcher:${task.stage}`, maxAttempts: this.config.maxAttempts });
      }
      if (reservation === null) {
        await this.reportSpentBudget(task);
        this.skipList(task.key);
        continue;
      }
      let outcome: 'started' | 'no-pid' | false | { failed: string } | { refund: string } = 'started';
      try {
        const launched = await this.spawnSession(workspace, task.key, task.stage, reservation, launch, folder.replaces);
        if (launched === 'started' || launched === 'no-pid') {
          spawned += 1;
          if (launched === 'started' && launch.switchedFrom) {
            try { await this.deps.core.addComment(task.key, { actor: 'agent', body: quotaSwitchNote('worker', launch.profile, launch.switchedFrom), ...(reservation.executionId ? { executionId: reservation.executionId } : {}) }); } catch { /* best-effort */ }
          }
        }
        outcome = launched;
      } catch (err) {
        outcome = { refund: formatLaunchError(launch.engine, err) };
      }
      if (outcome === false) await this.deps.core.settleRetry(reservation.id, { state: 'cancelled', reason: 'workspace could not be launched' });
      else if (typeof outcome === 'object') await ('refund' in outcome ? this.refundStart(task.key, reservation.id, outcome.refund) : this.recordLaunchFailure(task.key, reservation, outcome.failed));
    }
    await this.syncQuotaWaits(workspace, waits);
  }

  /**
   * Forget the in-memory skip-list entry for any queued task that has moved on since it was
   * skip-listed, so it is retried (against its persisted budget) without bouncing the dispatcher:
   * - an operator restart posts a `restart/v1` marker that supersedes the failure note, so the
   *   board's derived `failure` goes null;
   * - a newer failure from another supervisor (e.g. the watcher bouncing a PR with merge conflicts)
   *   means the task came back as new work — core gives that repair a fresh dispatcher budget
   *   (unless that failure is itself terminal: then the board refuses claims until a human acts).
   * A task whose latest failure is our own (mid-retry, or genuinely skip-listed) is left alone, so
   * the maxAttempts guard still holds. (The board-derived `failure` is the single source of truth
   * for "is this stuck"; the dispatcher's maps merely track live retry state and defer to it.)
   */
  private clearRestarted(queued: Task[]): void {
    for (const task of queued) {
      const skippedAt = this.skipped.get(task.key);
      if (skippedAt === undefined) continue;
      const failure = task.failure;
      if (failure === null) {
        this.skipped.delete(task.key);
        this.console.log(`[dispatcher] ${task.key} was restarted from the board; cleared attempt budget, will retry`);
      } else if (failure.source !== 'dispatcher' && !failure.skipListed && Date.parse(failure.at) > skippedAt) {
        this.skipped.delete(task.key);
        this.console.log(`[dispatcher] ${task.key} came back after skip-listing (${failure.reason} from ${failure.source ?? 'unknown'}); will retry`);
      }
    }
  }

  private hasRunningFor(key: string): boolean {
    for (const s of this.running.values()) if (s.predictedKey === key) return true;
    return false;
  }

  private async guardTaskFolder(workspace: string, key: string, getDetail: () => Promise<TaskDetail | null>, expectedExecutionId?: string | null): Promise<{ ok: boolean; replaces?: string | undefined }> {
    const repo = await this.repoPath(workspace);
    if (!repo) return { ok: true };
    const res = await ensureFolderFree({ repo, key, host: this.host, now: this.deps.now(), probedAt: this.folderProbedAt, lastNoted: this.notedFolderWait.get(key), expectedExecutionId, getDetail, deps: this.deps.folderGuard });
    if (res.ok) { this.notedFolderWait.delete(key); return { ok: true, ...(res.replaces ? { replaces: res.replaces } : {}) }; }
    if (!res.silent && !res.alreadyNoted) {
      this.console.warn(`[dispatcher] ${key}: ${res.note}`);
      try { await this.deps.core.addComment(key, { actor: 'agent', body: res.note, ...(expectedExecutionId ? { executionId: expectedExecutionId } : {}) }); this.notedFolderWait.set(key, res.noteKey); } catch { /* retry next tick */ }
    }
    return { ok: false };
  }

  private async repoPath(workspace: string): Promise<string | undefined> {
    // The machine-local clone wins over the board-central path (#46 remote dispatch). This is
    // also what makes the transcript tail work remotely: Session.cwd → findTranscript's
    // encoded-cwd guess resolves against THIS machine's path.
    const override = this.config.repoPathOverrides?.[workspace];
    if (override) return override;
    if (this.config.board && !this.warnedNoOverride.has(workspace)) {
      // Board mode without an override means "same machine as the board" — legitimate for the
      // localhost flip, a silent nonexistent-cwd spawn failure for a truly remote machine.
      this.warnedNoOverride.add(workspace);
      this.console.warn(`[dispatcher] board mode: workspace '${workspace}' has no repoPathOverride — using the board's repoPath as a local path`);
    }
    return (await this.deps.core.listWorkspaces()).find((w) => w.name === workspace)?.repoPath;
  }

  private resolveCommand(): ResolvedCommand {
    if (this.claudeCommand === null) {
      const resolved = this.deps.resolveClaude();
      this.claudeCommand = typeof resolved === 'string' ? { command: resolved, args: [] } : resolved;
    }
    return this.claudeCommand;
  }

  private removeTempFiles(paths: string[]): void {
    if (!this.deps.removeFile) return;
    for (const p of paths.splice(0)) {
      try {
        this.deps.removeFile(p);
      } catch {
        /* best-effort cleanup */
      }
    }
  }

  /** An engine's global args from the config file (each engine only ever sees its own). */
  private engineGlobalArgs(engine: WorkerEngine): string[] {
    return engine === 'codex' ? (this.config.codexArgs ?? [])
      : engine === 'antigravity' ? (this.config.antigravityArgs ?? [])
      : this.config.claudeArgs;
  }

  /** Spawn one session using the pre-resolved launch plan; false = workspace cannot be launched; { failed } / { refund } = pre-spawn start error. */
  private async spawnSession(
    workspace: string, key: string, stage: Stage, reservation: LaunchReservation,
    launch: { engine: WorkerEngine; profile: ModelProfile; globalArgs: string[]; stageArgs: string[]; engineFallbackFrom?: WorkerEngine | undefined },
    replaces?: string,
  ): Promise<'started' | 'no-pid' | false | { failed: string } | { refund: string }> {
    const attempt = reservation.attempt;
    const cwd = await this.repoPath(workspace);
    if (!cwd) {
      this.console.warn(`[dispatcher] workspace '${workspace}' has no repoPath; cannot spawn for ${key}`);
      return false;
    }
    const identitySuffix = reservation.executionId ? `-${reservation.executionId.slice(0, 8)}` : '';
    const { engine, globalArgs, stageArgs } = launch;
    if (launch.engineFallbackFrom) this.console.log(`[dispatcher] ${key}: ${launch.engineFallbackFrom} is disabled on the board; falling back to ${engine} for ${stage}`);
    const systemPrompt = await this.deps.core.resolveAgentPrompt(`worker.${stage}` as AgentPromptKey, workspace);
    const auth = await this.deps.core.resolveGitAuth(workspace);
    const label = `${workspace}#${key}-a${attempt}`;
    const logPath = `${this.deps.logDir}/${key}-attempt-${attempt}${identitySuffix}.log`;
    const mcpConfigPath = `${this.deps.logDir}/${key}-attempt-${attempt}${identitySuffix}.mcp.json`;
    const agyConfigPath = `${this.deps.logDir}/${key}-attempt-${attempt}${identitySuffix}.agy.json`;

    // ALL backend keys are written every time, the unused ones as '' (the MCP entry treats
    // blank as unset) — an inherited shell export can never flip a worker's backend or trip
    // the half-configured fail-fast. Workers get the PLAIN worker token, not the supervisor's.
    const board = this.config.board;
    const mcpEnv: Record<string, string> = {
      AGENTFACTORY_DB: board ? '' : (this.config.db ?? ''),
      AGENTFACTORY_BOARD_URL: board?.url ?? '',
      AGENTFACTORY_TOKEN: board?.workerToken ?? '',
      AGENTFACTORY_WORKSPACE: workspace,
      AGENTFACTORY_WORKER: label,
      AGENTFACTORY_TASK_KEY: key,
      AGENTFACTORY_STAGE: stage,
      // blank = the worker's MCP falls back to its own hostname
      AGENTFACTORY_HOST: this.host ?? '',
    };
    if (reservation.executionId) mcpEnv['AGENTFACTORY_EXECUTION_ID'] = reservation.executionId;
    const localRepo = this.config.repoPathOverrides?.[workspace];
    if (localRepo) mcpEnv['AGENTFACTORY_REPO_PATH'] = localRepo;
    // The MCP config is written to a file rather than inlined: cmd.exe (the Windows .cmd
    // spawn path) strips the JSON's embedded quotes from argv. Only Claude reads it, and it holds
    // the worker token, so no other engine gets one on disk.
    const tempConfigPaths: string[] = [];
    let logWriter: LogWriter | null = null;
    let child: SpawnedChild;
    const sessionId = this.deps.uuid();
    try {
      const codexCommand = engine === 'codex' ? this.deps.resolveCodex() : null;
      const agy = engine === 'antigravity' ? (this.deps.resolveAgy && this.deps.agyRunner ? this.deps.resolveAgy() : (() => { throw new Error('Antigravity is not wired into this dispatcher'); })()) : null;
      if (engine === 'claude') {
        tempConfigPaths.push(mcpConfigPath);
        this.deps.writeMcp(mcpConfigPath, buildMcpConfig(this.deps.mcp, mcpEnv));
      }
      const env: NodeJS.ProcessEnv = {
        ...sanitizeWorkerBaseEnv(this.deps.baseEnv, board),
        ...mcpEnv,
      };
      // Export token usage over OTLP (captured even for streamed/interactive turns), tagged with the
      // task/workspace/worker so the receiver attributes it — same wiring as the reviewer's spawns.
      const otelSession = { taskKey: key, workspace, worker: label, role: 'worker' as const, ...(reservation.executionId ? { executionId: reservation.executionId } : {}) };
      if (this.config.otel && engine === 'claude') Object.assign(env, claudeOtelEnv(this.config.otel, otelSession));
      // Git auth for the worker's push/fetch: the board resolves this workspace's PAT (stored, else
      // env) and hands git an http.extraheader (+ a url.insteadOf rewrite that strips any stale
      // credential embedded in the on-disk origin URL) via GIT_CONFIG_* — so the worker authenticates
      // with the managed credential without the secret ever touching the claim payload or `.git/config`.
      // Null (no PAT anywhere) injects nothing — the worker uses ambient git credentials.
      const shellEnvKeys: string[] = [];
      if (auth) {
        const pairs = gitAuthConfigPairs(auth);
        const n = Number(env['GIT_CONFIG_COUNT'] ?? '0') || 0;
        env['GIT_CONFIG_COUNT'] = String(n + pairs.length);
        pairs.forEach(([k, v], i) => {
          env[`GIT_CONFIG_KEY_${n + i}`] = k;
          env[`GIT_CONFIG_VALUE_${n + i}`] = v;
        });
        shellEnvKeys.push(...Object.keys(mcpEnv), 'GIT_CONFIG_COUNT');
        for (let i = 0; i < n + pairs.length; i++) {
          shellEnvKeys.push(`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`);
        }
        if (auth.provider === 'github') {
          // Reuse the resolved PAT (including env fallback) for gh, whose API calls
          // do not use Git's extraheader. Secrets stay in env, never worker argv.
          const basic = Buffer.from(auth.configValue.slice('Authorization: Basic '.length), 'base64').toString('utf8');
          env['GH_TOKEN'] = basic.slice(basic.indexOf(':') + 1);
          shellEnvKeys.push('GH_TOKEN');
        }
      }

      if (agy !== null) {
        // the runner reads every MCP env value from its own (spawn) env by key, so the file holds no secret
        tempConfigPaths.push(agyConfigPath);
        this.deps.writeMcp(agyConfigPath, JSON.stringify(buildAgyRunnerConfig({
          agy, cwd, mcp: this.deps.mcp, mcpEnvKeys: Object.keys(mcpEnv),
          permissionMode: this.config.antigravityPermissionMode ?? this.config.permissionMode,
          profileArgs: [...globalArgs, ...stageArgs],
        }), null, 2));
      }
      const args = agy !== null ? [...this.deps.agyRunner!.args, '--config', agyConfigPath] : engine === 'codex' ? buildCodexArgs({
        mcp: this.deps.mcp, mcpEnv, permissionMode: this.config.codexPermissionMode ?? this.config.permissionMode,
        codexArgs: [...globalArgs, ...stageArgs],
        otel: this.config.otel ? { ...this.config.otel, ...otelSession } : undefined,
        shellEnvKeys,
      }) : buildSpawnArgs({
        prompt: this.prompt,
        permissionMode: this.config.permissionMode,
        mcpConfigPath,
        claudeArgs: [...globalArgs, ...stageArgs],
        sessionId,
        appendSystemPrompt: systemPrompt,
      });

      const claudeCommand = agy === null && codexCommand === null ? this.resolveCommand() : null;
      logWriter = this.deps.openLog(logPath);
      child = this.deps.spawn({
        command: agy !== null ? this.deps.agyRunner!.command : codexCommand?.command ?? claudeCommand!.command,
        args: [...(codexCommand?.args ?? claudeCommand?.args ?? []), ...args], cwd, env,
        ...(engine !== 'claude' ? { stdin: [systemPrompt, this.prompt].filter(Boolean).join('\n\n') } : {}),
      });
    } catch (err) {
      try { logWriter?.end(); } catch { /* best-effort */ }
      this.removeTempFiles(tempConfigPaths);
      const detail = formatLaunchError(engine, err);
      return HOST_SHORTAGE_CODES.has(errorCode(err) ?? '') ? { refund: detail } : { failed: detail };
    }
    const session: Session = {
      engine,
      profile: launch.profile,
      label,
      workspace,
      predictedKey: key,
      attempt,
      maxAttempts: reservation.maxAttempts,
      reservationId: reservation.id,
      executionId: reservation.executionId ?? null,
      child,
      logWriter,
      startedAtMs: this.deps.now(),
      spawnedAtWallMs: Date.now(),
      stdout: '',
      logTail: '',
      settled: false,
      timedOut: false,
      cwd,
      sessionId,
      transcriptPath: null,
      transcriptOffset: 0,
      transcriptKey: null,
      claimedKey: null,
      cancelled: false,
      humanCancelled: false,
      superseded: false,
      tempConfigPaths,
    };
    this.running.set(label, session);
    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString();
      session.stdout += text;
      this.appendLog(session, text);
    });
    child.stderr?.on('data', (chunk) => this.appendLog(session, chunk.toString()));
    child.on('error', (err) => {
      const detail = formatLaunchError(engine, err);
      if (!child.pid && HOST_SHORTAGE_CODES.has(errorCode(err) ?? '')) session.spawnRefund = detail;
      else if (!child.pid) session.spawnError = detail;
      this.appendLog(session, `\n[dispatcher] spawn error: ${detail}\n`);
      this.trackReap(session, null);
    });
    // Reap on 'close' — every output line read, so a final result line printed just before exit
    // still counts — falling back shortly after 'exit' if a descendant keeps the pipes open.
    let exitCode: number | null = null;
    let closeTimer: NodeJS.Timeout | null = null;
    child.on('exit', (code) => {
      exitCode = code;
      closeTimer = setTimeout(() => this.trackReap(session, exitCode), this.deps.stdioCloseGraceMs ?? 2000);
      closeTimer.unref?.();
    });
    child.on('close', (code) => {
      if (closeTimer) clearTimeout(closeTimer);
      this.trackReap(session, closeTimer ? exitCode : code);
    });
    if (stage === 'implementation' && child.pid && Number.isInteger(child.pid) && child.pid > 0 && existsSync(cwd)
        && recordWorkerStart(cwd, key, this.host, child.pid, session.executionId, (m) => this.console.warn(`[dispatcher] ${m}`), this.deps.folderGuard, replaces))
      session.workerRecord = { repo: cwd, key, pid: child.pid, executionId: session.executionId };
    session.marked = Promise.resolve().then(() => this.deps.core.settleRetry(reservation.id, { state: 'running' })).then(() => {}, (err: unknown) => {
      this.console.warn(`[dispatcher] could not mark ${label} running: ${(err as Error).message}`);
    });
    await session.marked;

    this.console.log(`[dispatcher] spawned ${label} via ${engine} (${stage}, cwd ${cwd}, log ${logPath})`);
    return child.pid && Number.isInteger(child.pid) && child.pid > 0 ? 'started' : 'no-pid';
  }

  private appendLog(session: Session, text: string): void {
    session.logWriter.write(text);
    session.logTail = (session.logTail + text).slice(-LOG_TAIL_CHARS);
  }

  // -- reaping ---------------------------------------------------------------

  /** Handle a session exit: record metrics, then either confirm success or release + retry.
   *  The session HOLDS its `running` slot (and its hasRunningFor guard) until the reap fully
   *  settles — freeing it at entry let pollWorkspace spawn a same-attempt duplicate while the
   *  release/comment writes were still in flight. */
  private async reap(session: Session, code: number | null): Promise<void> {
    if (session.settled) return;
    session.settled = true;
    try {
      await session.marked;
      session.logWriter.end();
      try {
        await this.reapSettled(session, code);
      } catch (err) {
        if (REAP_RETRIES > 1) {
          this.pendingReaps.push({ session, code, tries: 1 });
          this.console.warn(
            `[dispatcher] reap of ${session.label} failed (${(err as Error).message}); ` +
              `will retry next tick (1/${REAP_RETRIES})`,
          );
        } else {
          throw err;
        }
      }
    } finally {
      if (session.workerRecord && !existsSync(worktreePath(session.workerRecord.repo, session.workerRecord.key)))
        removeWorkerRecordIfMatches(session.workerRecord.repo, session.workerRecord.key, session.workerRecord);
      this.removeTempFiles(session.tempConfigPaths);
      this.running.delete(session.label);
    }
  }

  private async reapSettled(session: Session, code: number | null): Promise<void> {
    let own: { id: string; state: ExecutionLike['state']; terminalReason: string | null } | null = null;
    if (session.executionId && this.deps.core.getExecution) {
      try { own = await this.deps.core.getExecution(session.executionId); } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
      }
    }
    let claimed = await this.findClaimed(session);
    if (own !== null && own.state !== 'cancelled' && claimed?.key === session.predictedKey && (claimed.cancelled || claimed.mergedCompletion)) {
      claimed = undefined;
    }
    const metrics = session.engine === 'codex' ? parseCodexMetrics(session.stdout)
      : session.engine === 'antigravity' ? parseAgyMetrics(session.stdout)
      : parseCliMetrics(session.stdout);

    // Persist the whole transcript before anything else — covers success, crash, timeout, and the
    // unclaimed-denial path equally, so a stranded/failed task stays reviewable post-mortem.
    await this.persistTranscript(session, claimed?.key ?? session.predictedKey);

    // End only this exiting execution's live session (never another worker's). Skip when
    // executionId is null or the worker claimed a different task than predicted (no fence for it).
    // An older board without the scoped route returns 404 (NotFoundError): catch it and never fall
    // back to ending by key.
    if (session.executionId && (!claimed || claimed.key === session.predictedKey)) {
      try {
        await this.deps.core.endAgentSession(claimed?.key ?? session.claimedKey ?? session.predictedKey, session.executionId);
      } catch (err) {
        if (err instanceof NotFoundError) {
          this.console.warn(`[dispatcher] board lacks scoped session-end route for ${session.label}; leaving live session untouched`);
        }
      }
    }

    if (own !== null && (own.state === 'succeeded' || own.state === 'cancelled') && (!claimed || claimed.key === session.predictedKey)) {
      const key = session.claimedKey ?? session.predictedKey;
      if (this.recordsOwnMetrics(session) && hasMetrics(metrics)) await this.recordMetrics(key, session, metrics);
      const state = own.state === 'succeeded' || own.terminalReason === 'delivery already merged' ? 'succeeded'
        : own.terminalReason === 'task cancelled' ? 'cancelled' : 'failed';
      if (session.reservationId) {
        try { await this.deps.core.settleRetry(session.reservationId, { state, reason: own.terminalReason ?? `execution ${own.state}` }); } catch { /* settled */ }
      }
      this.console.log(`[dispatcher] ${session.label} ${own.state === 'succeeded' ? 'finished' : 'stopped'} ${key} (${own.terminalReason ?? own.state})`);
      return;
    }

    // A human cancelled the task — whether this dispatcher killed the worker or it exited on its
    // own first: core already refunded the attempt, fenced the execution and ended the live
    // session. Not a crash — no failure note, no release, no retry, no skip-list. (A worker that
    // instead holds a claim on another live task falls through to the normal handling below.)
    const cancelledKey = claimed?.cancelled ? claimed.key
      : !claimed && (session.humanCancelled || (await this.tryGetTask(session.predictedKey))?.status === 'cancelled') ? session.claimedKey ?? session.predictedKey
      : null;
    if (cancelledKey) {
      if (this.recordsOwnMetrics(session) && hasMetrics(metrics)) await this.recordMetrics(cancelledKey, session, metrics);
      if (session.reservationId) {
        try {
          await this.deps.core.settleRetry(session.reservationId, { state: 'cancelled', reason: 'task cancelled by a human' });
        } catch { /* best-effort: the cancel itself already settled it */ }
      }
      this.console.log(`[dispatcher] ${session.label} stopped: ${cancelledKey} was cancelled`);
      return;
    }

    if (!claimed) {
      if (session.cancelled) {
        if (session.reservationId) {
          await this.deps.core.settleRetry(session.reservationId, { state: 'succeeded', reason: 'merged delivery completed while repair was running' });
        }
        this.console.log(`[dispatcher] ${session.label} stopped after merged delivery completion`);
        return;
      }
      if (session.spawnRefund) { await this.refundStart(session.predictedKey, session.reservationId, session.spawnRefund); return; }
      if (session.spawnError) { await this.recordUnclaimedFailure(session, session.spawnError, session.spawnError); return; }
      // The session never claimed: empty queue, a lost race, a permission denial,
      // or a crash before claim. A denial is a misconfiguration — respawning would
      // burn a session per poll forever, so it consumes an attempt like a crash.
      const denials = session.engine === 'antigravity' ? agyPermissionDenials(session.stdout) : parsePermissionDenials(session.stdout);
      const claudeErr = session.engine === 'claude' ? parseClaudeResultError(session.stdout) : null;
      if (denials.length > 0) {
        await this.recordDenial(session, denials);
      } else if (await this.tryQuotaStop(session, session.predictedKey, denials)) {
        return;
      } else if (session.engine === 'codex' && (code !== 0 || codexFailed(session.stdout) || session.timedOut)) {
        // A Codex startup/model/MCP failure must not spawn forever without a claim.
        // Reuse the existing bounded pre-claim failure path.
        await this.recordUnclaimedFailure(session, 'Codex exited before claiming its task; inspect the worker log', 'codex exited before claiming');
      } else if (session.engine === 'antigravity' && (code !== 0 || agyFailed(session.stdout) || session.timedOut)) {
        // Same bound for an agy/runner failure (not logged in, unknown model, ACP error).
        const error = agyError(session.stdout);
        await this.recordUnclaimedFailure(session,
          `Antigravity exited before claiming its task${error ? `: ${error}` : ''}; inspect the worker log`, 'antigravity exited before claiming');
      } else if (claudeErr || code !== 0 || session.timedOut) {
        await this.recordUnclaimedFailure(session,
          claudeErr ? `Claude returned an error before claiming: ${claudeErr.slice(0, 300)}` : `Claude exited (code ${code ?? 'null'}) before claiming its task; inspect the worker log`,
          claudeErr ? 'claude returned error before claiming' : `claude exited code ${code ?? 'null'} without claiming`);
      } else {
        if (session.reservationId) {
          await this.deps.core.settleRetry(session.reservationId, { state: 'cancelled', reason: 'exited clean without claiming' });
        }
        this.console.log(`[dispatcher] ${session.label} claimed nothing (queue empty or lost race); exiting clean`);
      }
      return;
    }

    // The worker may have raced the prediction and claimed another queued task. Move the active
    // reservation before any settle so only the actual task pays for the attempt.
    if (claimed.key !== session.predictedKey && this.deps.core.reconcileRetry) {
      const moved = await this.deps.core.reconcileRetry(session.reservationId, {
        actualKey: claimed.key,
        operation: `dispatcher:${claimed.stage}`,
        maxAttempts: session.maxAttempts,
      });
      if (moved) {
        session.attempt = moved.attempt;
        session.maxAttempts = moved.maxAttempts;
        // The actual task was claimed through the compatibility path and owns a different
        // execution row. Release it through the task's current claim, not the predicted fence.
        session.executionId = null;
      } else {
        // The predicted reservation was refunded by reconciliation when the actual budget was
        // exhausted; do not later settle that now-obsolete id as a failure for the wrong task.
        session.reservationId = '';
      }
    }

    if (session.cancelled && (claimed.status !== 'in_progress' || claimed.mergedCompletion)) {
      if (session.reservationId) {
        await this.deps.core.settleRetry(session.reservationId, { state: 'succeeded', reason: 'merged delivery completed while repair was running' });
      }
      return;
    }

    // OTel (when configured) owns token capture — skip the stdout parse to avoid double-counting.
    if (this.recordsOwnMetrics(session) && hasMetrics(metrics)) await this.recordMetrics(claimed.key, session, metrics);

    if (claimed.status === 'in_progress') {
      if (session.executionId) {
        const denials = session.engine === 'antigravity' ? agyPermissionDenials(session.stdout) : parsePermissionDenials(session.stdout);
        if (await this.tryQuotaStop(session, claimed.key, denials)) return;
        await this.releaseAndRetry(session, claimed.key, code);
      } else {
        if (session.reservationId) {
          await this.deps.core.settleRetry(session.reservationId, { state: 'failed', reason: `exited code ${code ?? 'null'} without an execution fence` });
        }
        this.console.warn(`[dispatcher] ${session.label} exited on ${claimed.key} without an execution fence; leaving release to the stale-claim scan`);
      }
    } else {
      if (session.reservationId) {
        await this.deps.core.settleRetry(session.reservationId, { state: 'succeeded', reason: `task advanced to ${claimed.status}` });
      }
      const note = code === 0 ? '' : ` (exited code ${code ?? 'null'} after advancing)`;
      this.console.log(`[dispatcher] ${session.label} finished ${claimed.key} -> ${claimed.status}${note}`);
    }
  }

  private async tryQuotaStop(session: Session, key: string, permissionDenials: readonly string[]): Promise<boolean> {
    if (!session.executionId || !this.deps.core.recordQuotaStop) return false;
    const stop = detectQuotaStop({ engine: session.engine, stdout: session.stdout, timedOut: session.timedOut, permissionDenials, profile: session.profile, entries: this.quotaView?.entries, host: this.host, now: this.deps.now() });
    if (!stop) return false;
    try {
      const res = await this.deps.core.recordQuotaStop(key, { executionId: session.executionId, host: this.host, ...stop });
      if (!res.applied) {
        const own = await Promise.resolve(this.deps.core.getExecution?.(session.executionId)).catch(() => null);
        if (!own || own.state === 'reserved' || own.state === 'running') return false;
      } else if (res.skipListed) this.skipList(key);
      this.console.log(`[dispatcher] ${session.label} quota stop on ${key}: ${res.applied ? (res.refunded ? 'credit granted' : 'attempt spent') : 'already settled'}`);
      return true;
    } catch (err) {
      if (err instanceof NotFoundError) { if (!this.warnedQuotaStop) { this.warnedQuotaStop = true; this.console.warn('[dispatcher] board lacks /quota-stop route; falling back to ordinary failure'); } return false; }
      throw err;
    }
  }

  private async refundStart(key: string, reservationId: string, detail: string): Promise<void> {
    this.console.warn(`[dispatcher] ${key}: ${detail} (attempt refunded)`);
    if (reservationId) await this.deps.core.settleRetry(reservationId, { state: 'cancelled', reason: detail.slice(0, 200) });
  }

  /** A session that could not even be launched: note it on the task, spend the attempt, skip-list at the cap. */
  private async recordLaunchFailure(key: string, reservation: LaunchReservation, detail: string): Promise<void> {
    this.console.warn(`[dispatcher] ${key}: ${detail}`);
    await this.deps.core.settleRetry(reservation.id, { state: 'failed', reason: detail.slice(0, 200) });
    await this.deps.core.addComment(key, { actor: 'agent', body: buildFailureComment({
      source: 'dispatcher', reason: 'crashed', detail,
      attempt: reservation.attempt, maxAttempts: reservation.maxAttempts,
    }), ...(reservation.executionId ? { executionId: reservation.executionId } : {}) });
    if (reservation.attempt >= reservation.maxAttempts) this.skipList(key);
  }

  private async recordUnclaimedFailure(session: Session, detail: string, reason: string): Promise<void> {
    const task = await this.deps.core.getTask(session.predictedKey);
    if (task.status !== 'queued') { // another worker already took/settled it
      await this.deps.core.settleRetry(session.reservationId, { state: 'cancelled', reason: 'task already advanced' });
      return;
    }
    await this.deps.core.addComment(task.key, { actor: 'agent', body: buildFailureComment({
      source: 'dispatcher', reason: session.timedOut ? 'timeout' : 'crashed',
      detail,
      attempt: session.attempt, maxAttempts: session.maxAttempts,
      body: session.logTail,
    }), ...(session.executionId ? { executionId: session.executionId } : {}) });
    await this.deps.core.settleRetry(session.reservationId, { state: 'failed', reason });
    if (session.attempt >= session.maxAttempts) this.skipList(task.key);
  }

  /** The task this session claimed — matched on the worker label persisted as claimed_by. */
  private async findClaimed(session: Session, tickClaims?: TickClaimCache): Promise<ClaimedTask | undefined> {
    if (tickClaims?.claimed.has(session.label)) return tickClaims.claimed.get(session.label);

    const getWorkspaceTasks = async (): Promise<Task[]> => {
      const cached = tickClaims?.workspaceTasks.get(session.workspace);
      if (cached) return cached;
      const list = await this.deps.core.listTasks({ workspace: session.workspace });
      tickClaims?.workspaceTasks.set(session.workspace, list);
      return list;
    };

    const getDetail = async (key: string): Promise<TaskDetail | null> => {
      if (tickClaims?.details.has(key)) return tickClaims.details.get(key) ?? null;
      const detail = await this.tryGetTask(key);
      tickClaims?.details.set(key, detail);
      return detail;
    };

    const inspectActivity = async (key: string): Promise<ClaimedTask | undefined> => {
      const detail = await getDetail(key);
      if (!detail) return undefined;
      if (detail.claimedBy === session.label) {
        session.claimedKey = detail.key;
        return { key: detail.key, status: detail.status, stage: detail.stage };
      }
      let claimed = false;
      let mergedCompletion = false;
      let cancelled = false;
      for (const activity of detail.activity) {
        if (activity.type === 'status_change' && activity.toStatus === 'in_progress' && activity.body === session.label)
          claimed = true;
        if (claimed && activity.type === 'status_change' && activity.actor === 'agent' && activity.fromStatus === 'in_progress' && activity.toStatus === 'done')
          mergedCompletion = true;
        // A cancel clears claimed_by, and a reopen may follow before this poll: the claim then a
        // cancel in the log is what proves this worker's task was dropped under it.
        if (claimed && activity.type === 'status_change' && activity.toStatus === 'cancelled')
          cancelled = true;
      }
      if (mergedCompletion) {
        session.claimedKey = detail.key;
        return { key: detail.key, status: detail.status, stage: detail.stage, mergedCompletion: true };
      }
      if (cancelled) {
        session.claimedKey = detail.key;
        return { key: detail.key, status: detail.status, stage: detail.stage, cancelled: true };
      }
      return undefined;
    };

    const resolve = async (): Promise<ClaimedTask | undefined> => {
      const all = await getWorkspaceTasks();
      const row = all.find((t) => t.claimedBy === session.label);
      if (row) {
        session.claimedKey = row.key;
        return { key: row.key, status: row.status, stage: row.stage };
      }

      // A merged completion clears the live session, and an intentional reopen may replace the
      // claim before this poll. Keep the old worker fenced by the durable activity episode rather
      // than letting a later claim hide the completed repair. Once claimedKey is known, a session
      // can only ever belong to that task; otherwise check predictedKey first before scanning only
      // tasks mutated at or after session startup.
      if (session.claimedKey !== null) {
        return inspectActivity(session.claimedKey);
      }

      const predicted = await inspectActivity(session.predictedKey);
      if (predicted) return predicted;

      const cutoffMs = session.startedAtMs > 0 ? session.startedAtMs : session.spawnedAtWallMs;
      for (const task of all) {
        if (task.key === session.predictedKey) continue;
        if (task.status === 'backlog') continue;
        const updatedMs = Date.parse(task.updatedAt);
        if (Number.isFinite(updatedMs) && updatedMs < cutoffMs) continue;
        const hit = await inspectActivity(task.key);
        if (hit) return hit;
      }
      return undefined;
    };

    const result = await resolve();
    tickClaims?.claimed.set(session.label, result);
    return result;
  }

  /** OTel carries Claude/Codex usage when configured; agy exports none, so its runner result always counts. */
  private recordsOwnMetrics(session: Session): boolean {
    return !this.config.otel || session.engine === 'antigravity';
  }

  private async recordMetrics(key: string, session: Session, m: ParsedMetrics): Promise<void> {
    const executionId = session.executionId;
    const reportedBy = session.engine === 'antigravity' ? `${ANTIGRAVITY_REPORTER_PREFIX}${session.label}` : session.label;
    const input: AddTaskMetricsInput & { executionId?: string } = { reportedBy, role: 'worker' };
    if (executionId) input.executionId = executionId;
    if (m.model !== undefined) input.model = m.model;
    if (m.tokensIn !== undefined) input.tokensIn = m.tokensIn;
    if (m.tokensOut !== undefined) input.tokensOut = m.tokensOut;
    if (m.tokensCached !== undefined) input.tokensCached = m.tokensCached;
    if (m.costUsd !== undefined) input.costUsd = m.costUsd;
    try {
      await this.deps.core.addTaskMetrics(key, input);
    } catch (err) {
      this.console.warn(`[dispatcher] failed to record metrics for ${key}: ${(err as Error).message}`);
    }
  }

  /** An unclaimed session was permission-denied: warn, surface it on the task, burn an attempt. */
  private async recordDenial(session: Session, denials: string[]): Promise<void> {
    const key = session.predictedKey;
    const attempt = session.attempt;
    this.console.warn(
      `[dispatcher] ${session.label} exited without claiming — permission denied for ${denials.join(', ')}; ` +
        `check --allowedTools / permission settings`,
    );
    try {
      await this.deps.core.addComment(key, {
        actor: 'agent',
        body: buildFailureComment({
          reason: 'permission_denied',
          detail: `permission denied for ${denials.join(', ')}`,
          source: 'dispatcher',
          attempt,
          maxAttempts: session.maxAttempts,
          body:
            `Session \`${session.label}\` was permission denied for ${denials.map((d) => `\`${d}\``).join(', ')} ` +
            `and exited without claiming. The worker's tool allowlist or permission mode is misconfigured.`,
        }),
        ...(session.executionId ? { executionId: session.executionId } : {}),
      });
    } catch {
      /* the console warning is the contract; the board comment is a bonus */
    }
    await this.deps.core.settleRetry(session.reservationId, { state: 'failed', reason: 'permission denied' });
    if (attempt >= session.maxAttempts) {
      this.skipList(key);
      this.console.warn(
        `[dispatcher] ${key} reached maxAttempts (${session.maxAttempts}); skip-listing — left queued for a human`,
      );
    }
  }

  /** A dead session's claim: build the crash/timeout note and release it through releaseClaim. */
  private async releaseAndRetry(session: Session, key: string, code: number | null): Promise<void> {
    const reasonCode: FailureReason = session.timedOut ? 'timeout' : 'crashed';
    const detail = session.timedOut
      ? `session \`${session.label}\` timed out after ${this.config.maxSessionMinutes}m with the task still in progress`
      : `session \`${session.label}\` exited with code ${code ?? 'null'} with the task still in progress`;
    const workerSummary = session.engine === 'claude' ? parseCliResultText(session.stdout) : null;
    const tail = this.commentTail(session.logTail);
    const body = workerSummary
      ? `Releasing the claim for retry.\n\nWorker summary:\n${workerSummary}\n\nLog tail:\n\`\`\`\n${tail}\n\`\`\``
      : `Releasing the claim for retry.\n\nLog tail:\n\`\`\`\n${tail}\n\`\`\``;
    await this.releaseClaim(key, {
      reason: reasonCode,
      detail,
      body,
      attempt: session.attempt,
      maxAttempts: session.maxAttempts,
      reservationId: session.reservationId,
      executionId: session.executionId ?? undefined,
    });
  }

  /**
   * Release a stranded `in_progress` claim back to `queued` and post the explanatory `failure/v1`
   * note. Shared by the crash/timeout reaper (releaseAndRetry) and the DB-scan reaper
   * (reapStaleClaims). Order matters: release FIRST so a claim that lost a race to a concurrent
   * settle posts no spurious failure note; `in_progress→queued` (human) is the recovery edge, and
   * if it is no longer valid the task already moved on, so we leave it untouched. When `attempt`
   * is supplied (a dispatcher-labelled claim) the retry budget is bookkept and the task is
   * skip-listed at `maxAttempts`; a foreign/interactive claim (no attempt) just returns to the queue.
   */
  private async releaseClaim(key: string, opts: ReleaseOpts, tries = 0): Promise<void> {
    try {
      await this.deps.core.releaseClaim(key, undefined, opts.executionId, opts.stale); // the system recovery edge (stamped system-reap in activity)
    } catch (err) {
      if (err instanceof InvalidTransitionError) {
        if (opts.reservationId) await this.deps.core.settleRetry(opts.reservationId, { state: 'succeeded', reason: 'claim already advanced' });
        this.console.log(`[dispatcher] release of ${key} raced a concurrent move; leaving as-is`);
        return;
      }
      // Transient failure (e.g. the board briefly unreachable over HTTP): queue a retry —
      // giving up here stranded the claim until the stale reaper's horizon (staleClaimMinutes).
      if (tries + 1 < RELEASE_RETRIES) {
        this.pendingReleases.push({ key, opts, tries: tries + 1 });
        this.console.warn(`[dispatcher] failed to release ${key} (${(err as Error).message}); will retry next tick (${tries + 1}/${RELEASE_RETRIES})`);
      } else {
        this.console.error(`[dispatcher] failed to release ${key} after ${RELEASE_RETRIES} tries: ${(err as Error).message} — the stale-claim reaper is the fallback`);
      }
      return;
    }

    const attempt = opts.attempt;
    const maxAttempts = attempt !== undefined ? (opts.maxAttempts ?? this.config.maxAttempts) : undefined;
    try {
      await this.deps.core.addComment(key, {
        actor: 'agent',
        body: buildFailureComment({ reason: opts.reason, detail: opts.detail, source: 'dispatcher', attempt, maxAttempts, body: opts.body }),
        ...(opts.executionId ? { executionId: opts.executionId } : {}),
      });
    } catch {
      /* the release is the contract; the board comment is a bonus */
    }

    if (opts.reservationId) await this.deps.core.settleRetry(opts.reservationId, { state: 'failed', reason: opts.detail });

    if (attempt === undefined) return; // foreign/interactive claim: no attempt budget to bookkeep
    if (attempt >= (maxAttempts ?? this.config.maxAttempts)) {
      this.skipList(key);
      this.console.warn(
        `[dispatcher] ${key} reached maxAttempts (${maxAttempts}); skip-listing — left queued for a human`,
      );
      try {
        await this.deps.core.addComment(key, {
          actor: 'agent',
          body: buildFailureComment({
            reason: 'max_attempts',
            detail: `reached maxAttempts (${maxAttempts}) and is skip-listed`,
            source: 'dispatcher',
            attempt,
            maxAttempts,
            body: 'No further sessions will be spawned until a human intervenes.',
          }),
          ...(opts.executionId ? { executionId: opts.executionId } : {}),
        });
      } catch {
        /* the console warning is the contract; the board comment is a bonus */
      }
    } else {
      this.console.log(`[dispatcher] released ${key} after attempt ${attempt}; will retry`);
    }
  }

  private commentTail(buf: string): string {
    const lines = buf.split(/\r?\n/);
    return lines.slice(-COMMENT_TAIL_LINES).join('\n').trim();
  }

  private skipList(key: string): void {
    this.skipped.set(key, this.deps.now());
  }

  /**
   * The board offers Restart only for a task whose latest failure note says it is out of
   * attempts. An attempt can be spent without such a note: a human moves a running task back to
   * the queue, or the dispatcher restarts before it sees the session end. When the budget is
   * spent but the board does not show it, post the note once so a human can restart the task.
   */
  private async reportSpentBudget(task: Task): Promise<void> {
    if (task.failure?.skipListed === true) return;
    const budget = await this.deps.core.getRetryBudget?.(task.key, `dispatcher:${task.stage}`);
    const maxAttempts = budget?.maxAttempts ?? this.config.maxAttempts;
    const attempt = budget?.attemptsUsed ?? maxAttempts;
    await this.deps.core.addComment(task.key, { actor: 'agent', body: buildFailureComment({
      source: 'dispatcher', reason: 'max_attempts',
      detail: `all ${maxAttempts} attempts are spent; left queued for a human to restart`,
      attempt, maxAttempts,
      body: 'The last attempt ended without a failure note (the task was moved back to the queue, ' +
        'or the dispatcher restarted while it ran), so the board did not show the task as out of attempts.',
    }) });
    this.console.warn(`[dispatcher] ${task.key} has no attempts left; posted a skip-list note — left queued for a human`);
  }
}
