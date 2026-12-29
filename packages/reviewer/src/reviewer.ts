import { resolve } from 'node:path';
import { buildFailureComment, refFromLabel, resolveServedWorkspaces, isPrFeedbackMarker, isFeedbackEvalMarker, parsePrFeedbackComment, InvalidTransitionError, NotFoundError } from '@agentfactory/core';
import type { Task, TaskDetail, Stage, RetryReservation, EngineSettings, Execution, ExecutionProfile, ReviewRevision, AgentModels, AgentModelDefaults, ModelProfile, ResolvedCommand, QuotaView } from '@agentfactory/core';
import { formatReviewRevision, formatChangeText, claudeOtelEnv, resolveHost, buildVersion, type AgentRole, type ChangeText, type OtelSession } from '@agentfactory/core';
import { resolveEngine, defaultEngineSettings, normalizeEngineSettings, emptyAgentModels, resolveAgentModel, resolveReviewers, chooseModelForQuota, isResolvedExecutable, formatModelProfile, toExecutionProfile, quotaSwitchNote, detectQuotaStop, parseClaudeResult, parseClaudeResultError } from '@agentfactory/core';
import { parseAgyMetrics, agyFailed, agyError, ANTIGRAVITY_REPORTER_PREFIX } from '@agentfactory/core';
import type { ReviewerConfig, ReviewEngine, ReasoningEffort, ReviewerProfile } from './config.js';
import { collectReview, combinedReview, reviewFingerprint, selectRoundChangeText, validateReview, type ReviewRound } from './reviewRound.js';
import { createConsensus, collectBallot, consensusReview } from './consensus.js';
import { buildConsensusPrompt } from './consensusPrompt.js';
import type { ReviewerDeps, SpawnedChild, LogWriter } from './types.js';
import { buildEngineArgs, buildAgyReviewConfig } from './engine.js';
import { buildReviewPrompt, buildFeedbackEvalPrompt, ensureFeedbackEvalMarker } from './review.js';
import { buildVisualizationPrompt, extractHtml, sanitizeMermaid, MAX_VISUALIZATION_BYTES } from './viz.js';
import type { BranchDiff } from '@agentfactory/core';

/** A session is one of three things: a review of a task's deliverable (`review` → ai-review/v1),
 *  an evaluation of a forwarded PR-review comment on a delivering task (`feedback-eval` →
 *  feedback-eval/v1), or the authoring of a task's HTML change-visualization (`visualize` →
 *  attachVisualization, no comment). */
type ReviewMode = 'review' | 'feedback-eval' | 'visualize';
/** The role each session's token usage is saved under. */
const OTEL_ROLE: Record<ReviewMode, AgentRole> = { review: 'review', 'feedback-eval': 'feedback', visualize: 'visualization' };

/** Live state for one spawned review session. */
interface ReviewSession {
  label: string;
  workspace: string;
  key: string;
  stage: Stage;
  mode: ReviewMode;
  attempt: number;
  maxAttempts: number;
  reservationId: string;
  executionId: string | null;
  engine: ReviewEngine;
  profile: ModelProfile;
  child: SpawnedChild;
  logPath: string;
  logWriter: LogWriter;
  startedAtMs: number;
  /** codex final-message file (read for the verdict); null for claude (verdict = stdout). */
  outputFile: string | null;
  /** Accumulated stdout: the verdict for claude; the session transcript for codex. */
  stdout: string;
  /** Bounded tail of stdout+stderr for the transcript log. */
  logTail: string;
  settled: boolean;
  timedOut: boolean;
  /** Set when a human cancels the task: core already settled the attempt and fenced the execution. */
  humanCancelled?: boolean;
  round?: ReviewRound | undefined;
  /** review sessions: the submission reviewed and the head actually diffed (core binds the verdict to it);
   *  visualize sessions: the submission visualized and the head its diff showed (stamped on attach). */
  bound?: ReviewRevision | undefined;
  includeChange?: boolean | undefined;
  partial?: boolean | undefined;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  /** visualize sessions only: the vizAttempts budget key, pinned at spawn so a result submitted
   *  mid-session cannot shift it. */
  vizKey?: string | undefined;
  /** Temporary Antigravity runner config file deleted on reap/stop. */
  agyConfigPath?: string | undefined;
  /** Resolves once the reservation's 'running' transition settles; reap awaits it so a fast exit
   *  cannot race ahead and get overwritten by a late 'running' update. */
  marked?: Promise<void> | undefined;
}

const REVIEW_STRIP_ENV = /^(?:AGENTFACTORY_TOKEN|AGENTFACTORY_SUPERVISOR_TOKEN|GH_TOKEN|GITHUB_TOKEN(?:_.*)?|AZDO_PAT(?:_.*)?|AGENTFACTORY_GIT_PAT.*|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/i;

/** Strip board tokens, host PATs, and managed git credentials from spawned review child env. */
export function sanitizeReviewEnv(
  baseEnv: NodeJS.ProcessEnv | undefined,
  board?: { tokenEnv?: string | undefined } | undefined,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...(baseEnv ?? {}) };
  const tokenEnv = board?.tokenEnv?.toUpperCase();
  for (const key of Object.keys(out)) {
    if (REVIEW_STRIP_ENV.test(key) || (tokenEnv !== undefined && key.toUpperCase() === tokenEnv)) {
      delete out[key];
    }
  }
  return out;
}

const LOG_TAIL_CHARS = 4000;
const RETRY_RESERVATION_GRACE_MS = 30_000;

/**
 * The review supervisor. Polls the queue read-only for `in_review` tasks that still need a
 * review, spawns one fresh headless engine (codex/claude) per task with the prompt on STDIN,
 * and reaps each exit to post an `ai-review/v1` verdict via `add_comment`. The board's
 * add_comment hook does the rest: a doc-stage verdict with no error finding auto-advances; an
 * error finding and the implementation stage escalate to the human gate. The reviewer is ADVISORY — it never
 * approves, requests changes, or changes status. All side effects are injected via deps.
 */
export class Reviewer {
  private readonly running = new Map<string, ReviewSession>(); // label -> session
  private readonly skipped = new Set<string>(); // task keys past maxAttempts

  private engineSettings: EngineSettings = defaultEngineSettings();
  /** Board per-role model settings, read once per tick (empty = the config file decides). */
  private agentModels: AgentModels = emptyAgentModels();
  private modelDefaults: AgentModelDefaults = {};
  private quotaView: QuotaView | null = null;
  private warnedQuotaRead = false;
  private warnedQuotaWaits = false;
  private warnedQuotaStop = false;
  private reportedDefaults = false;
  /** Partially-completed multi-reviewer rounds paused on a member's quota stop, keyed by task key. */
  private readonly pausedRounds = new Map<string, ReviewRound>();

  private warnedNoEngine = false;
  /** Visualization budget, keyed `${key}@${latestResultAt}` — a new submission gets a fresh
   *  budget, and there is no skip-set for clearRestarted's failure-null forgiveness to resurrect. */
  /** Visualization retries are durable; this cache only supports the local diagnostic log. */
  private readonly vizAttempts = new Map<string, number>();
  private readonly engineCommands = new Map<ReviewEngine, ResolvedCommand>(); // cached resolutions
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false; // re-entrancy guard (same shape as the watcher's)
  private stopping = false;
  /** In-flight async reaps kicked off by child exit/error events (awaited by tick()). */
  private readonly settling = new Set<Promise<void>>();

  constructor(
    private readonly config: ReviewerConfig,
    private readonly deps: ReviewerDeps,
  ) {}

  private get host(): string | null {
    return this.deps.host === undefined ? resolveHost() : this.deps.host;
  }

  private get console(): Pick<Console, 'log' | 'warn' | 'error'> {
    return this.deps.console ?? console;
  }

  /** Begin polling on the configured interval. Runs one tick immediately. */
  start(): void {
    if (this.timer) return;
    this.stopping = false;
    void this.safeTick();
    this.timer = setInterval(() => void this.safeTick(), this.config.pollSeconds * 1000);
  }

  /** Stop polling and kill any in-flight reviews. */
  stop(): void {
    this.stopping = true;
    this.deps.quota?.stop();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const session of this.running.values()) {
      this.deps.terminateProcessTree(session.child, 'SIGTERM');
      if (session.agyConfigPath) {
        try { this.deps.clearOutput(session.agyConfigPath); } catch { /* best-effort */ }
      }
    }
  }

  /** One tick; never overlaps itself and never lets an error kill the interval. Without the
   *  guard, a `computeDiff`/`fetchRef` slower than pollSeconds let the next tick pass
   *  `hasRunningFor` (the session registers in `running` only after the diff) and spawn a
   *  duplicate review engine for the same task. */
  async safeTick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.tick();
    } catch (err) {
      this.console.error(`[reviewer] tick failed: ${(err as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  /** One poll cycle: enforce review timeouts, then start reviews for each workspace's free slots. */
  async tick(): Promise<void> {
    await Promise.all([...this.settling]); // exits since the last tick finish reaping first
    // No execution reconcile here: review executions start running and a crashed one is superseded
    // after its lease (reserveExecution), so a reconcile from this cadence could only cancel the
    // dispatcher's healthy pre-claim executions between its touches.
    await this.touchLiveSessions();
    await this.stopCancelledSessions();
    await this.refreshEngineSettings();
    await this.refreshAgentModels();
    await this.refreshQuota();
    await this.reportModelDefaults();
    await this.reconcileAbandonedReservations();
    await this.enforceTimeouts();
    const served = await this.servedWorkspaces();
    await this.recordHeartbeat(served);
    this.deps.quota?.tick();
    const activeInReview = new Set<string>();
    for (const workspace of served) {
      const keys = await this.pollWorkspace(workspace);
      for (const k of keys) activeInReview.add(k);
    }
    this.pruneVizAttempts(activeInReview);
    await Promise.all([...this.settling]); // exits fired during this tick too
  }

  /** Board engine toggles, read once per tick. A failed read keeps the previous tick's answer. */
  private async refreshEngineSettings(): Promise<void> {
    try {
      // normalized: a board older than an engine omits its key (a missing engine reads as its default)
      this.engineSettings = normalizeEngineSettings(await this.deps.core.getEngineSettings());
    } catch (err) {
      this.console.warn(`[reviewer] could not read engine settings; keeping previous: ${(err as Error).message}`);
    }
  }

  /** Board model settings, read once per tick. A failed read keeps the previous tick's answer. */
  private async refreshAgentModels(): Promise<void> {
    if (!this.deps.core.getAgentModels) return;
    try {
      this.agentModels = await this.deps.core.getAgentModels();
    } catch (err) {
      this.console.warn(`[reviewer] could not read agent model settings; keeping previous: ${(err as Error).message}`);
    }
    if (this.deps.core.getAgentModelDefaults) {
      try { this.modelDefaults = await this.deps.core.getAgentModelDefaults(); } catch { /* older board */ }
    }
  }

  /** Tell the board what this config file sets per role (shown next to unset roles). Sent on the
   *  first tick that reaches the board; best-effort and informational. */
  private async reportModelDefaults(): Promise<void> {
    if (this.reportedDefaults || !this.deps.core.reportAgentModelDefaults) return;
    const c = this.config;
    const reported = (engine: ReviewEngine, model?: string, effort?: string) => ({ engine, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
    try {
      await this.deps.core.reportAgentModelDefaults({
        supervisor: c.name || 'reviewer', kind: 'reviewer',
        roles: {
          reviewers: (c.reviewers ?? [{ engine: c.engine, model: c.model }]).map((p: ReviewerProfile) => reported(p.engine, p.model, p.reasoningEffort)),
          consensus: c.consensus?.enabled ?? false,
          visualization: reported(c.visualization.engine ?? c.engine, c.visualization.model ?? c.model),
          feedbackEval: reported(c.engine, c.model),
        },
      });
      this.reportedDefaults = true;
    } catch (err) {
      this.console.warn(`[reviewer] could not report model defaults: ${(err as Error).message}`);
    }
  }

  /**
   * The engine (and the model + effort that belong to it) a session runs on right now: the configured
   * engine when the board has it enabled, else the other enabled engine on its default model and
   * effort (a model name is meaningless to the other CLI), else null — nothing may run.
   */
  private engineChoice(configured: ReviewEngine, model: string | undefined, reasoningEffort?: ReasoningEffort): { engine: ReviewEngine; model: string | undefined; reasoningEffort: ReasoningEffort | undefined } | null {
    const engine = resolveEngine(configured, this.engineSettings);
    if (!engine) { this.warnNoEngine(); return null; }
    this.warnedNoEngine = false;
    return engine === configured ? { engine, model, reasoningEffort } : { engine, model: undefined, reasoningEffort: undefined };
  }

  /** A single-session role's settings: the board profile (workspace → global) or the file's. */
  private roleProfile(role: 'visualization' | 'feedbackEval', workspace: string, fileEngine: ReviewEngine, fileModel: string | undefined): { engine: ReviewEngine; model: string | undefined; reasoningEffort: ReasoningEffort | undefined } {
    const board = resolveAgentModel(this.agentModels, role, workspace);
    return board ? { engine: board.engine, model: board.model, reasoningEffort: board.effort } : { engine: fileEngine, model: fileModel, reasoningEffort: undefined };
  }

  /** Provider quota & fallback lists, read once per tick. On error, quota reads unknown so work never stops. */
  private async refreshQuota(): Promise<void> {
    if (!this.deps.core.getQuota) return;
    try { this.quotaView = await this.deps.core.getQuota(); this.warnedQuotaRead = false; } catch (err) {
      this.quotaView = null;
      if (!this.warnedQuotaRead) { this.warnedQuotaRead = true; this.console.warn(`[reviewer] could not read quota; treating as unknown: ${(err as Error).message}`); }
    }
  }

  private availableEngines(): ReadonlySet<ReviewEngine> {
    const out = new Set<ReviewEngine>();
    for (const e of ['codex', 'claude', 'antigravity'] as const) {
      if (e === 'antigravity' && (!this.deps.agyRunner || !this.deps.writeFile)) continue;
      try { if (isResolvedExecutable(this.resolveCommand(e).command)) out.add(e); } catch { /* not installed */ }
    }
    return out;
  }

  /** Author models to exclude from review fallbacks; older tasks without stored models exclude effective configured worker models of every stage. */
  private authorModelsFor(detail: TaskDetail, workspace: string): ModelProfile[] {
    const list: ModelProfile[] = [...(detail.authorModels?.models ?? [])];
    if (!detail.authorModels || detail.authorModels.hasUnknown) {
      const dispatchers = Object.values(this.modelDefaults).filter((d) => d.kind === 'dispatcher');
      for (const s of ['description', 'plan', 'implementation'] as const) {
        const board = resolveAgentModel(this.agentModels, s, workspace);
        if (board) { list.push(board); continue; }
        const file = dispatchers.flatMap((d) => (d.roles.stages?.[s] ? [d.roles.stages[s]!] : []));
        if (file.length > 0) list.push(...file.map((p) => ({ engine: p.engine, ...(p.model ? { model: p.model } : {}) })));
        else list.push({ engine: 'claude' });
      }
    }
    return list;
  }

  private async syncQuotaWaits(workspace: string, waits: Array<{ taskKey: string; engine: ReviewEngine; pool: string | null; resetsAt: string | null }>): Promise<void> {
    if (!this.deps.core.setQuotaWaits) return;
    try { await this.deps.core.setQuotaWaits({ host: this.host ?? '', role: 'review', workspace, waits }); this.warnedQuotaWaits = false; } catch (err) {
      if (!this.warnedQuotaWaits) { this.warnedQuotaWaits = true; this.console.warn(`[reviewer] could not report quota waits: ${(err as Error).message}`); }
    }
  }

  /** The reviewer list for a workspace: the board's (workspace → global, replaced whole) or the file's. */
  private reviewersFor(workspace: string): ReviewerProfile[] | undefined {
    const board = resolveReviewers<ModelProfile>(this.agentModels, workspace);
    if (!board) return this.config.reviewers;
    return board.map((p) => ({ engine: p.engine, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { reasoningEffort: p.effort } : {}) }));
  }

  /** Whether reviews run the consensus round: the board's switch, else the file's. Global only. */
  private consensusEnabled(): boolean {
    return this.agentModels.global.consensus ?? this.config.consensus?.enabled ?? false;
  }

  /** Consensus timing stays file-driven; the schema's defaults apply when the file has no block. */
  private consensusLimits(): { totalMinutes: number; maxPromptChars: number } {
    return { totalMinutes: this.config.consensus?.totalMinutes ?? 30, maxPromptChars: this.config.consensus?.maxPromptChars ?? 500000 };
  }

  private warnNoEngine(): void {
    if (this.warnedNoEngine) return;
    this.warnedNoEngine = true;
    this.console.warn('[reviewer] all agent engines are disabled on the board; leaving reviews untouched');
  }

  private async reconcileAbandonedReservations(): Promise<void> {
    if (!this.deps.core.reconcileAbandonedRetryReservations) return;
    try {
      await this.deps.core.reconcileAbandonedRetryReservations(RETRY_RESERVATION_GRACE_MS);
    } catch (err) {
      this.console.warn(`[reviewer] could not reconcile abandoned retry reservations: ${(err as Error).message}`);
    }
  }

  /** Kill every live session (review, round member, visualization, feedback-eval) whose task a
   *  human cancelled since it started — even if it was reopened before this tick — or deleted;
   *  its reap settles without a failure note (see reapSettled). */
  private async stopCancelledSessions(): Promise<void> {
    for (const session of this.running.values()) {
      if (session.settled || session.humanCancelled) continue;
      let dropped: string | null = null;
      try {
        const detail = await this.deps.core.getTask(session.key);
        if (detail.status === 'cancelled' || detail.activity.some((a) => a.type === 'status_change' && a.toStatus === 'cancelled'
          && Date.parse(a.createdAt) >= session.startedAtMs)) dropped = 'cancelled';
      } catch (err) {
        if (err instanceof NotFoundError) dropped = 'deleted';
      }
      if (!dropped) continue;
      session.humanCancelled = true;
      this.appendLog(session, `
[reviewer] ${session.key} was ${dropped} by a human; terminating
`);
      try {
        this.deps.terminateProcessTree(session.child, 'SIGKILL');
      } catch (err) {
        session.humanCancelled = false;
        this.console.warn(`[reviewer] could not stop cancelled ${session.key}: ${(err as Error).message}`);
      }
    }
  }

  private async touchLiveSessions(): Promise<void> {
    if (!this.deps.core.touchExecution) return;
    for (const session of this.running.values()) {
      if (session.settled || !session.executionId) continue;
      try { await this.deps.core.touchExecution(session.executionId); } catch { /* best-effort liveness */ }
    }
  }

  /** Run a child-exit reap in the background, tracked so tick() can await stragglers. */
  private trackReap(session: ReviewSession, code: number | null): void {
    const p = this.reap(session, code).catch((err) => {
      this.console.error(`[reviewer] reap of ${session.label} failed: ${(err as Error).message}`);
    });
    this.settling.add(p);
    void p.finally(() => this.settling.delete(p));
  }

  /**
   * The workspace slugs to watch this tick: the explicit `workspaces` allowlist if set, else every
   * workspace in the DB, minus `excludeWorkspaces`. Re-read each tick so a newly-created workspace
   * is reviewed automatically (opt-out model).
   */
  async servedWorkspaces(): Promise<string[]> {
    return resolveServedWorkspaces(
      (await this.deps.core.listWorkspaces()).map((w) => w.name),
      { workspaces: this.config.workspaces, exclude: this.config.excludeWorkspaces },
    );
  }

  /** Report a heartbeat so the board's health view knows the reviewer is alive. Best-effort. */
  private async recordHeartbeat(served: string[]): Promise<void> {
    try {
      await this.deps.core.recordSupervisorHeartbeat({
        name: this.config.name,
        kind: 'reviewer',
        workspaces: served,
        inFlight: this.running.size,
        capacity: this.config.maxConcurrent * served.length,
        pollSeconds: this.config.pollSeconds,
        host: this.deps.host === undefined ? resolveHost() : this.deps.host,
        version: this.deps.version ?? buildVersion(),
      });
    } catch {
      /* health is advisory — never let a heartbeat write break the poll loop */
    }
  }

  /** Number of live reviews currently serving a workspace. */
  runningCount(workspace?: string): number {
    if (workspace === undefined) return this.running.size;
    let n = 0;
    for (const s of this.running.values()) if (s.workspace === workspace) n += 1;
    return n;
  }

  /** True once a task has burned its attempts and is no longer reviewed. */
  isSkipListed(key: string): boolean {
    return this.skipped.has(key);
  }

  // -- timeouts --------------------------------------------------------------

  /** A hard budget, unlike the dispatcher's heartbeat-gated cap: review engines run without the
   *  board MCP, so the only liveness signal is this supervisor's own — never proof of progress. */
  private async enforceTimeouts(): Promise<void> {
    const capMs = this.config.reviewMinutes * 60_000;
    const now = this.deps.now();
    for (const session of this.running.values()) {
      if (session.timedOut || session.settled) continue;
      if (now - session.startedAtMs > capMs || now >= (session.round?.deadlineMs ?? Infinity)) {
        // Codex writes --output-last-message only after completing its final answer. If that
        // artifact is already present at the polling boundary, keep the completed review and
        // merely terminate a wrapper/descendant that has not exited cleanly yet. Claude stdout
        // is streaming and may be partial, so it is intentionally not recovered this way.
        if (session.outputFile && this.readVerdict(session).trim()) {
          this.appendLog(session, `\n[reviewer] completed verdict found at timeout boundary; accepting and cleaning up process tree\n`);
          await this.reap(session, 0);
          this.deps.terminateProcessTree(session.child, 'SIGKILL');
          continue;
        }
        session.timedOut = true;
        this.appendLog(session, `\n[reviewer] review exceeded reviewMinutes (${this.config.reviewMinutes}m); killing\n`);
        this.deps.terminateProcessTree(session.child, 'SIGKILL');
      }
    }
  }

  // -- polling + spawning ----------------------------------------------------

  /** A task needs review iff no current AI review exists, or the latest is `pending` (superseded). */
  /** A 'stale' review names the current submission whose revision moved since (a later push,
   *  edited doc content): reviewing it again cannot bind, only a resubmission can — so skip it
   *  rather than burn an attempt every tick. Likewise an 'unverified' one: its submission recorded
   *  no head, so no review can bind to it. A superseded review (newer submission) is due. */
  private needsReview(task: Task): boolean {
    return !task.aiReview || (task.aiReview.verdict === 'pending' && task.aiReview.binding !== 'stale' && task.aiReview.binding !== 'unverified');
  }

  private hasRunningFor(key: string): boolean {
    for (const s of this.running.values()) if (s.key === key) return true;
    return false;
  }

  /** A delivering task needs evaluation iff its latest pr-feedback/v1 has no later feedback-eval/v1. */
  private needsEval(detail: TaskDetail): boolean {
    let lastFeedback = -1;
    let lastEval = -1;
    detail.activity.forEach((a, i) => {
      if (a.type !== 'comment') return;
      if (isPrFeedbackMarker(a.body)) lastFeedback = i;
      if (isFeedbackEvalMarker(a.body)) lastEval = i;
    });
    return lastFeedback !== -1 && lastFeedback > lastEval;
  }

  /** `createdAt` of the latest result activity — the submission a visualization belongs to. */
  private latestResultAt(detail: TaskDetail): string {
    return detail.activity.filter((a) => a.type === 'result').at(-1)?.createdAt ?? '';
  }

  /** A task needs a visualization iff it has a diffable implementation deliverable and no
   *  visualization generated since the latest submission (both timestamps are nowIso() strings,
   *  so lexicographic order is chronological order). */
  private needsVisualization(detail: TaskDetail): boolean {
    if (detail.stage !== 'implementation') return false;
    if (this.resolveBranch(detail) === null) return false;
    return detail.visualizationGeneratedAt === null || detail.visualizationGeneratedAt < this.latestResultAt(detail);
  }

  private vizKeyFor(detail: TaskDetail): string {
    return `${detail.key}@${this.latestResultAt(detail)}`;
  }

  private async pollWorkspace(workspace: string): Promise<string[]> {
    const inReview = await this.deps.core.listTasks({ status: 'in_review', workspace });
    const inReviewKeys = inReview.map((t) => t.key);
    let slots = this.config.maxConcurrent - this.runningCount(workspace);
    if (slots <= 0) return inReviewKeys;
    this.clearRestarted(inReview);

    // Visualization pass FIRST, so the page exists by the time the verdict posts (hasRunningFor
    // serialises per key: viz this tick, review next tick, link line on the verdict). Deliberately
    // ignores the review skip-list — a task left for a human reviewer wants the page most.
    if (this.config.visualization.enabled) {
      for (const task of inReview) {
        if (slots <= 0) break;
        if (this.hasRunningFor(task.key)) continue;
        const detail = await this.deps.core.getTask(task.key);
        if (!this.needsVisualization(detail)) continue;
        if (await this.startVisualization(workspace, task.key)) slots -= 1;
      }
    }

    const waits: Array<{ taskKey: string; engine: ReviewEngine; pool: string | null; resetsAt: string | null }> = [];
    for (const task of inReview) {
      if (slots <= 0) break;
      if (this.skipped.has(task.key)) continue;
      if (this.hasRunningFor(task.key)) continue; // already reviewing this cycle
      if (!this.needsReview(task)) continue; // already has a current verdict
      if (await this.startReview(workspace, task.key, 'review', waits)) slots -= 1;
    }
    await this.syncQuotaWaits(workspace, waits);

    // Delivering-feedback evaluation: a human forwarded a PR-review comment (pr-feedback/v1) onto a
    // delivering task — critically evaluate it and post a feedback-eval/v1 verdict.
    slots = this.config.maxConcurrent - this.runningCount(workspace);
    if (slots <= 0) return inReviewKeys;
    const delivering = await this.deps.core.listTasks({ status: 'delivering', workspace });
    this.clearRestarted(delivering);
    for (const task of delivering) {
      if (slots <= 0) break;
      if (this.skipped.has(task.key)) continue;
      if (this.hasRunningFor(task.key)) continue;
      if (!this.needsEval(await this.deps.core.getTask(task.key))) continue;
      if (await this.startReview(workspace, task.key, 'feedback-eval')) slots -= 1;
    }
    return inReviewKeys;
  }

  /** Drop cached viz attempt counts for tasks that have left `in_review` so the map stays bounded. */
  private pruneVizAttempts(activeInReviewKeys: Set<string>): void {
    for (const vizKey of this.vizAttempts.keys()) {
      const taskKey = vizKey.slice(0, vizKey.indexOf('@') === -1 ? vizKey.length : vizKey.indexOf('@'));
      if (!activeInReviewKeys.has(taskKey)) this.vizAttempts.delete(vizKey);
    }
    for (const key of this.pausedRounds.keys()) if (!activeInReviewKeys.has(key)) this.pausedRounds.delete(key);
  }

  /** A restart/v1 marker clears the derived failure; forgive the matching in-memory budget. */
  private clearRestarted(tasks: Task[]): void {
    for (const task of tasks) {
      if (!this.skipped.has(task.key) || task.failure !== null) continue;
      this.skipped.delete(task.key);
      this.console.log(`[reviewer] ${task.key} restarted by operator — attempt budget reset`);
    }
  }

  private resolveCommand(engine: ReviewEngine): ResolvedCommand {
    let cmd = this.engineCommands.get(engine);
    if (cmd === undefined) {
      const resolved = this.deps.resolveEngine(engine);
      cmd = typeof resolved === 'string' ? { command: resolved, args: [] } : resolved;
      this.engineCommands.set(engine, cmd);
    }
    return cmd;
  }

  /**
   * Bind a spawned review's token usage to its task for OTLP export. Engine-specific:
   * `claude` reads OTLP from the environment (so we set the full env, plus a `task.key`/
   * `af.workspace`/`af.worker` resource attribute); `codex` gets its exporter injected as a
   * `-c otel.exporter=...` override in buildEngineArgs (codex does not interpolate env vars
   * into config.toml headers) — the AF_TASK_KEY/AF_OTEL_TOKEN env vars remain as session
   * markers only.
   */
  private applyOtel(env: NodeJS.ProcessEnv, engine: ReviewEngine, session: OtelSession): void {
    const otel = this.config.otel;
    if (!otel || engine === 'antigravity') return; // agy exports no OTel: its usage comes from the runner result
    if (engine === 'claude') {
      Object.assign(env, claudeOtelEnv(otel, session));
    } else {
      env['AF_TASK_KEY'] = session.taskKey;
      if (otel.token) env['AF_OTEL_TOKEN'] = otel.token;
    }
  }

  /** The machine-local clone for a task's workspace (#46 remote review) — the board-central
   *  repoPath otherwise. Diffs and fetches always run against local git. */
  private repoFor(detail: { workspace: string; repoPath: string }): string {
    return this.config.repoPathOverrides?.[detail.workspace] ?? detail.repoPath;
  }

  /** Branch to diff: the last branch-kind link (as the board's diff view uses), else the named branch. */
  private resolveBranch(detail: TaskDetail): string | null {
    const link = detail.links.filter((l) => l.kind === 'branch').at(-1);
    // The label may be decorated (e.g. "feature/x (PR 4703 source — …)"); recover the bare
    // ref so the annotation never reaches git. Keep the raw label as the fallback so a truly
    // unparseable label still fails loudly in branchDiff, exactly as before.
    if (link) return refFromLabel(link.label) ?? link.label;
    return detail.branch ?? null;
  }

  /** Resolve + compute the task's deliverable diff (shared by review and visualize sessions).
   *  A pr-review task's branch link is a teammate's PR head, not in the local store: fetch it
   *  into origin/<head> and diff that. resolveBaseRef already yields origin/<default>, so the
   *  diff is origin/<base>...origin/<head> (default-base PRs; the producer skips others).
   *  An implementation submission that recorded its revision is reviewed exactly as submitted —
   *  base..head, fetching the branch once if this clone lacks the commits — so a moved or lagging
   *  branch tip never stands in for it; only an unresolved submission falls back to the tip. */
  private async prepareDiff(detail: TaskDetail): Promise<{ diffRef: string; diff: BranchDiff }> {
    const branch = this.resolveBranch(detail);
    if (!branch) throw new Error(`no branch recorded to diff`);
    const sub = detail.submission;
    if (detail.kind !== 'pr-review' && detail.stage === 'implementation' && sub?.stage === 'implementation' && sub.headSha && sub.baseSha) {
      const repo = this.repoFor(detail);
      const { headSha, baseSha } = sub;
      const diff = await this.deps.revisionDiff(repo, baseSha, headSha).catch(async (err: unknown) => {
        if (!(err instanceof NotFoundError)) throw err;
        await this.deps.fetchRef(repo, branch, detail.workspace);
        return this.deps.revisionDiff(repo, baseSha, headSha);
      });
      return { diffRef: `${branch} (submission #${sub.id}, ${baseSha.slice(0, 7)}..${headSha.slice(0, 7)})`, diff };
    }
    let diffRef = branch;
    if (detail.kind === 'pr-review') {
      await this.deps.fetchRef(this.repoFor(detail), branch, detail.workspace);
      diffRef = `origin/${branch}`;
    }
    const diff = await this.deps.computeDiff(this.repoFor(detail), diffRef);
    return { diffRef, diff };
  }

  /** Build the prompt + spawn one review/evaluation; returns false (no slot consumed) on a pre-spawn failure. */
  private async startReview(
    workspace: string, key: string, mode: ReviewMode = 'review',
    waits?: Array<{ taskKey: string; engine: ReviewEngine; pool: string | null; resetsAt: string | null }>,
  ): Promise<boolean> {
    let detail: TaskDetail;
    try {
      detail = await this.deps.core.getTask(key);
    } catch (err) {
      this.console.error(`[reviewer] could not load ${key}: ${(err as Error).message}`);
      return false;
    }
    const stage: Stage = detail.stage;
    const operation = mode === 'feedback-eval' ? 'reviewer:feedback-eval' : `reviewer:${stage}`;
    const deadlineMs = this.consensusEnabled() ? this.deps.now() + this.consensusLimits().totalMinutes * 60000 : undefined;
    let engine: ReviewEngine;
    let model = this.config.model;
    let reasoningEffort: ReasoningEffort | undefined;
    let members: ReviewerProfile[] | undefined;
    let paused: ReviewRound | undefined;
    let execProfile: ExecutionProfile | undefined;
    let switchNote: string | null = null;
    let skippedReviewers: Array<{ reviewer: string; reason: string }> | undefined;
    let prompt: string;
    let round: ReviewRound | undefined;
    let bound: ReviewRevision | undefined;
    let includeChange = false;
    let partial = false;
    let reservation: RetryReservation;
    let executionId: string | null;

    if (mode === 'feedback-eval') {
      const role = this.roleProfile('feedbackEval', workspace, this.config.engine, this.config.model);
      const choice = this.engineChoice(role.engine, role.model, role.reasoningEffort);
      if (!choice) return false;
      if (choice.engine !== role.engine) this.console.log(`[reviewer] ${key}: ${role.engine} disabled on the board; falling back to ${choice.engine} for ${mode}`);
      ({ engine, model, reasoningEffort } = choice);
    } else {
      await this.refreshQuota();
      const stored = this.pausedRounds.get(key);
      if (stored && reviewFingerprint(detail) === stored.fingerprint) paused = stored; else if (stored) this.pausedRounds.delete(key);
      const list = this.reviewersFor(workspace), toModel = (p: ReviewerProfile): ModelProfile => ({ engine: p.engine, ...(p.model ? { model: p.model } : {}), ...(p.reasoningEffort ? { effort: p.reasoningEffort } : {}) });
      const resumeAt = paused ? (paused.consensus ? paused.consensus.ballots.length : paused.results.length) : 0;
      const pending = paused ? (paused.consensus ? [paused.members[resumeAt]!] : paused.members.slice(resumeAt)) : undefined;
      const doneProfiles = paused ? paused.members.filter((_, i) => i !== resumeAt && (paused!.consensus || i < resumeAt)).map((m) => toModel(m.profile)) : [];
      const configured: ModelProfile[] = pending ? pending.map((m) => toModel(m.profile)) : list ? list.map(toModel) : [{ engine: this.config.engine, ...(this.config.model ? { model: this.config.model } : {}) }];
      const choice = chooseModelForQuota({
        role: 'review', configured, isReviewerList: Boolean(paused || list), engines: this.engineSettings, available: this.availableEngines(),
        entries: this.quotaView?.entries ?? [], holds: this.quotaView?.holds, host: this.host,
        fallbacks: this.quotaView?.fallbacks?.[workspace] ?? [],
        exclude: [...this.authorModelsFor(detail, workspace), ...doneProfiles],
        switchedExclude: detail.authorModels?.switched, now: this.deps.now(),
      });
      if (choice.kind === 'disabled') { this.warnNoEngine(); return false; }
      this.warnedNoEngine = false;
      if (choice.kind === 'wait') {
        const selfAuthor = choice.reason === 'same model as switched author';
        waits?.push({ taskKey: key, engine: choice.engine, pool: selfAuthor ? 'same_model' : choice.pool, resetsAt: choice.resetsAt });
        if (choice.skipped.some((s) => s.reason === 'same model as switched author')) {
          const why = (r: string) => (r === 'same model as switched author' ? 'wrote this itself' : r === 'refused included use' ? 'quota refused' : 'quota used up');
          const msg = `Review waits: no usable reviewer left (${choice.skipped.map((s) => `${formatModelProfile(s.profile)}: ${why(s.reason)}`).join('; ')})`;
          const lastResultIdx = detail.activity.map((a) => a.type).lastIndexOf('result');
          if (!detail.activity.slice(lastResultIdx + 1).some((a) => a.body === msg)) {
            try { await this.deps.core.addComment(key, { actor: 'agent', body: msg }); } catch { /* best-effort */ }
          }
        }
        return false;
      }
      const first = choice.profiles[0]!;
      if (paused || choice.profiles.length > 1) {
        members = choice.profiles.map((p) => ({ engine: p.engine, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { reasoningEffort: p.effort } : {}) }));
        engine = first.engine;
      } else {
        ({ engine, model, effort: reasoningEffort } = first);
        if (list) {
          const off = list.filter((p) => !this.engineSettings[p.engine].enabled).map((p) => p.engine);
          if (off.length > 0) this.console.log(`[reviewer] ${key}: ${[...new Set(off)].join(', ')} disabled on the board; single-reviewer mode via ${engine}`);
        } else if (choice.engineFallbackFrom && !choice.switchedFrom) {
          this.console.log(`[reviewer] ${key}: ${choice.engineFallbackFrom} disabled on the board; falling back to ${engine} for ${mode}`);
        }
      }
      execProfile = toExecutionProfile(first, choice.switchedFrom);
      if (choice.switchedFrom) {
        switchNote = quotaSwitchNote('review', first, choice.switchedFrom);
      } else if (choice.skipped?.length) {
        skippedReviewers = choice.skipped.map((s) => ({ reviewer: formatModelProfile(s.profile), reason: s.reason }));
        const out = choice.skipped[0]!;
        switchNote = `Quota skip (review): continuing without ${formatModelProfile(out.profile)} — ${out.reason}${out.resetsAt ? ` (resets ${out.resetsAt})` : ''}`;
      }
    }

    const reserved = await this.reserveSession(key, operation, workspace, execProfile);
    if (reserved === 'busy') return false;
    if (reserved === null) { this.pausedRounds.delete(key); this.skipList(key); return false; }
    ({ reservation, executionId } = reserved);
    const attempt = reservation.attempt;
    try {
      if (mode === 'feedback-eval') {
        const systemPrompt = await this.deps.core.resolveAgentPrompt('delivering-evaluator', detail.workspace);
        const branch = this.resolveBranch(detail);
        if (!branch) throw new Error('no branch recorded to diff');
        const feedback = [...detail.activity.filter((a) => a.type === 'comment')].reverse()
          .map((a) => parsePrFeedbackComment(a.body)).find((p) => p !== null);
        if (!feedback) throw new Error('no pr-feedback to evaluate');
        const diff = await this.deps.computeDiff(this.repoFor(detail), branch);
        prompt = buildFeedbackEvalPrompt({ task: detail, engine, feedback: feedback.feedback, branch, diff, maxDiffChars: this.config.maxDiffChars, systemPrompt });
      } else {
        const systemPrompt = await this.deps.core.resolveAgentPrompt('reviewer', detail.workspace);
        let makePrompt: (reviewEngine: ReviewEngine, withChange: boolean) => string;
        let revision: ReviewRound['revision'];
        const sub = detail.submission?.stage === detail.stage ? detail.submission : null;
        if (sub) bound = { submissionId: sub.id, headSha: null };
        includeChange = detail.stage === 'implementation' && detail.kind !== 'pr-review';
        if (detail.stage === 'implementation') {
          const { diffRef, diff } = await this.prepareDiff(detail);
          partial = this.config.maxDiffChars > 0 && diff.diff.length > this.config.maxDiffChars;
          if (sub) bound = { submissionId: sub.id, headSha: diff.headSha ?? null, baseSha: diff.baseSha ?? null };
          if (deadlineMs !== undefined) {
            if (!diff.headSha || !diff.baseSha) throw new Error('consensus requires immutable review revisions');
            revision = { headSha: diff.headSha, baseSha: diff.baseSha };
          }
          makePrompt = (reviewEngine, withChange) => buildReviewPrompt({ task: detail, engine: reviewEngine,
            branch: revision ? `${diffRef}\nRepository: ${this.repoFor(detail)}\nPinned head: ${revision.headSha}\nPinned base tip: ${revision.baseSha}\nInspect these immutable commits with git show; do not inspect the current working tree or edit files.` : diffRef,
            diff, maxDiffChars: this.config.maxDiffChars, systemPrompt, includeChange: withChange });
        } else {
          makePrompt = (reviewEngine) => buildReviewPrompt({ task: detail, engine: reviewEngine,
            repoPath: resolve(this.repoFor(detail)), maxDiffChars: this.config.maxDiffChars, systemPrompt });
        }
        const promptCap = this.config.consensus?.maxPromptChars ?? (deadlineMs !== undefined ? this.consensusLimits().maxPromptChars : undefined);
        const buildFor = (reviewEngine: ReviewEngine) => {
          const basePrompt = makePrompt(reviewEngine, false);
          const withChange = includeChange ? makePrompt(reviewEngine, true) : basePrompt;
          const fitted = promptCap !== undefined && withChange.length > promptCap && basePrompt.length <= promptCap ? basePrompt : withChange;
          return { prompt: fitted, basePrompt };
        };
        prompt = buildFor(engine).prompt;
        const built = members?.map((profile) => ({ profile, ...buildFor(profile.engine), ...(includeChange && partial ? { partial: true } : {}) }));
        if (paused && built) {
          const idx = paused.consensus ? paused.consensus.ballots.length : paused.results.length;
          const updated = [...paused.members];
          updated.splice(idx, paused.consensus ? 1 : updated.length - idx, ...built);
          round = { ...paused, members: updated, results: [...paused.results], ...(paused.changeTexts ? { changeTexts: [...paused.changeTexts] } : {}),
            ...(deadlineMs !== undefined ? { deadlineMs } : {}), ...(skippedReviewers ? { skipped: [...(paused.skipped ?? []), ...skippedReviewers] } : {}) };
        } else if (built) round = {
          fingerprint: reviewFingerprint(detail), members: built, results: [],
          ...(includeChange ? { includeChange: true } : {}),
          ...(deadlineMs !== undefined ? { deadlineMs } : {}),
          ...(revision ? { revision } : {}),
          ...(bound ? { bound } : {}),
          ...(skippedReviewers ? { skipped: skippedReviewers } : {}),
        };
      }
    } catch (err) {
      await this.burnAttempt(key, attempt, reservation.maxAttempts, `could not prepare ${mode}: ${(err as Error).message}`, reservation.id, executionId);
      return false;
    }

    if (round) {
      try { this.launchRoundMember(workspace, key, stage, attempt, { maxAttempts: reservation.maxAttempts, reservationId: reservation.id, executionId }, round); }
      catch (err) { await this.burnAttempt(key, attempt, reservation.maxAttempts, `could not launch review: ${(err as Error).message}`, reservation.id, executionId); return false; }
      if (paused) this.pausedRounds.delete(key);
      if (switchNote) try { await this.deps.core.addComment(key, { actor: 'agent', body: switchNote, ...(executionId ? { executionId } : {}) }); } catch { /* best-effort */ }
      return true;
    }
    const label = `${workspace}#${key}-r${attempt}`;
    const fileBase = `${this.deps.logDir}/${key}-review-${attempt}`;
    try { this.launchSession({ workspace, key, stage, mode, attempt, maxAttempts: reservation.maxAttempts, reservationId: reservation.id, executionId, engine, model, reasoningEffort, prompt, label, fileBase, bound, includeChange, partial }); }
    catch (err) { await this.burnAttempt(key, attempt, reservation.maxAttempts, `could not launch ${mode}: ${(err as Error).message}`, reservation.id, executionId); return false; }
    if (switchNote) try { await this.deps.core.addComment(key, { actor: 'agent', body: switchNote, ...(executionId ? { executionId } : {}) }); } catch { /* best-effort */ }
    this.console.log(`[reviewer] ${mode === 'feedback-eval' ? 'evaluating feedback on' : 'reviewing'} ${key} (${stage}) via ${engine} — ${label}, log ${fileBase}.log`);
    return true;
  }

  private launchRoundMember(workspace: string, key: string, stage: Stage, attempt: number, budget: { maxAttempts: number; reservationId: string; executionId: string | null }, round: ReviewRound): void {
    if (this.deps.now() >= (round.deadlineMs ?? Infinity)) throw new Error('consensus total deadline exceeded');
    const index = round.consensus ? round.consensus.ballots.length : round.results.length;
    const member = round.members[index]!;
    const { engine, model, reasoningEffort } = member.profile;
    const phase = round.consensus?.phase ?? 'discovery';
    const suffix = `r${attempt}-${index + 1}-${engine}${round.deadlineMs !== undefined ? `-${phase}` : ''}`;
    const { maxPromptChars } = this.consensusLimits();
    const prompt = round.consensus ? buildConsensusPrompt(member.basePrompt ?? member.prompt, round.consensus, maxPromptChars) : member.prompt;
    if (round.deadlineMs !== undefined && prompt.length > maxPromptChars) throw new Error('consensus prompt exceeds configured limit');
    this.launchSession({ workspace, key, stage, mode: 'review', attempt, maxAttempts: budget.maxAttempts, reservationId: budget.reservationId, executionId: budget.executionId, engine, model, reasoningEffort,
      prompt, label: `${workspace}#${key}-${suffix}`, fileBase: `${this.deps.logDir}/${key}-review-${suffix}`, round });
    this.console.log(`[reviewer] reviewing ${key} (${stage}, ${phase}) via ${engine}/${model ?? 'default'}${reasoningEffort ? ` (${reasoningEffort})` : ''}, reviewer ${index + 1}/${round.members.length}`);
  }

  /** Author the task's HTML change-visualization in one extra engine session; returns false
   *  (no slot consumed) on a pre-spawn failure. Failures are log-only (burnVizAttempt) — they
   *  never post a comment and never touch the review budget. */
  private async startVisualization(workspace: string, key: string): Promise<boolean> {
    let detail: TaskDetail;
    try {
      detail = await this.deps.core.getTask(key);
    } catch (err) {
      this.console.error(`[reviewer] could not load ${key} for visualization: ${(err as Error).message}`);
      return false;
    }
    if (!this.needsVisualization(detail)) return false; // superseded between list and load
    const vizKey = this.vizKeyFor(detail);
    if ((this.vizAttempts.get(vizKey) ?? 0) >= this.config.maxAttempts) return false;
    const role = this.roleProfile('visualization', workspace, this.config.visualization.engine ?? this.config.engine, this.config.visualization.model ?? this.config.model);
    const choice = this.engineChoice(role.engine, role.model, role.reasoningEffort);
    if (!choice) return false; // nothing may run; the review pass decides for itself
    if (choice.engine !== role.engine) this.console.log(`[reviewer] ${key}: ${role.engine} disabled on the board; visualizing via ${choice.engine}`);
    const { engine, model, reasoningEffort } = choice;

    const reserved = await this.reserveSession(key, `visualization:${vizKey}`, workspace);
    if (reserved === null || reserved === 'busy') return false;
    const { reservation, executionId } = reserved;
    const attempt = reservation.attempt;

    let prompt: string;
    let bound: ReviewRevision | undefined;
    try {
      const { diffRef, diff } = await this.prepareDiff(detail);
      // the head this diff depicts: the submitted one, or the live tip a fallback diff showed
      if (detail.submission) bound = { submissionId: detail.submission.id, headSha: diff.headSha ?? null };
      prompt = buildVisualizationPrompt({ task: detail, branch: diffRef, diff, maxDiffChars: this.config.maxDiffChars });
    } catch (err) {
      const reason = `could not prepare visualization: ${(err as Error).message}`;
      this.burnVizAttempt(key, vizKey, attempt, reservation.maxAttempts, reason);
      await this.deps.core.settleRetry(reservation.id, { state: 'failed', reason });
      return false;
    }

    const label = `${workspace}#${key}-viz${attempt}`;
    const fileBase = `${this.deps.logDir}/${key}-viz-${attempt}`;
    try {
      this.launchSession({ workspace, key, stage: detail.stage, mode: 'visualize', attempt, maxAttempts: reservation.maxAttempts, reservationId: reservation.id, executionId, engine, model, reasoningEffort, prompt, label, fileBase, vizKey, ...(bound ? { bound } : {}) });
    } catch (err) {
      const reason = `could not launch visualization: ${(err as Error).message}`;
      this.burnVizAttempt(key, vizKey, attempt, reservation.maxAttempts, reason);
      await this.deps.core.settleRetry(reservation.id, { state: 'failed', reason });
      return false;
    }
    this.console.log(`[reviewer] visualizing ${key} via ${engine} — ${label}, log ${fileBase}.log`);
    return true;
  }

  /** null = the operation's budget is spent (skip-list); 'busy' = another supervisor's live
   *  execution owns the task, or it moved on since listTasks (try again on a later tick). */
  private async reserveSession(key: string, operation: string, workspace: string, profile?: ExecutionProfile): Promise<{ reservation: RetryReservation; executionId: string | null } | null | 'busy'> {
    if (this.deps.core.reserveExecution) {
      let execution: Execution | null;
      try {
        execution = await this.deps.core.reserveExecution(key, {
          operation,
          maxAttempts: this.config.maxAttempts,
          owner: `${workspace}#reviewer`,
          // Mark it live before launch so the supervisor heartbeat can keep a slow/remote
          // pre-claim worker reservation alive; stale heartbeats are still reconciled after a crash.
          startImmediately: true,
          ...(profile ? { profile } : {}),
        });
      } catch (err) {
        if (err instanceof InvalidTransitionError) return 'busy';
        throw err;
      }
      if (!execution) return null;
      return {
        reservation: {
          id: execution.id, taskKey: execution.taskKey, operation: execution.operation,
          generation: execution.generation, attempt: execution.attempt, maxAttempts: execution.maxAttempts,
          state: execution.state, reservedAt: execution.reservedAt,
        },
        executionId: execution.id,
      };
    }
    const reservation = await this.deps.core.reserveRetry(key, { operation, maxAttempts: this.config.maxAttempts });
    return reservation ? { reservation, executionId: null } : null;
  }

  /** Spawn one engine session and register it — the shared tail of every session kind. */
  private launchSession(opts: {
    workspace: string;
    key: string;
    stage: Stage;
    mode: ReviewMode;
    attempt: number;
    maxAttempts: number;
    reservationId: string;
    executionId: string | null;
    engine: ReviewEngine;
    model: string | undefined;
    reasoningEffort?: ReasoningEffort | undefined;
    round?: ReviewRound | undefined;
    bound?: ReviewRevision | undefined;
    includeChange?: boolean | undefined;
    partial?: boolean | undefined;
    prompt: string;
    label: string;
    /** Log/output path base: `${fileBase}.log` + (codex) `${fileBase}.out`. */
    fileBase: string;
    vizKey?: string | undefined;
  }): void {
    const { workspace, key, stage, mode, attempt, maxAttempts, reservationId, executionId, engine, model, prompt, label, fileBase, vizKey } = opts;
    const outputFile = engine === 'codex' || engine === 'antigravity' ? `${fileBase}.out` : null;
    if (outputFile) this.deps.clearOutput(outputFile);
    const resolved = this.resolveCommand(engine);
    const logPath = `${fileBase}.log`;
    const logWriter = this.deps.openLog(logPath);
    const otelSession: OtelSession = { taskKey: key, workspace, worker: label, role: OTEL_ROLE[mode] };
    let spawnCommand = resolved.command;
    let args: string[];
    let agyConfigPath: string | undefined;
    if (engine === 'antigravity') {
      if (!this.deps.agyRunner || !this.deps.writeFile) throw new Error('Antigravity is not wired into this reviewer (agyRunner/writeFile)');
      agyConfigPath = `${fileBase}.agy.json`;
      this.deps.writeFile(agyConfigPath, JSON.stringify(buildAgyReviewConfig({
        agy: resolved.command, cwd: this.deps.logDir, outputFile: outputFile!, model, reasoningEffort: opts.reasoningEffort,
      }), null, 2));
      spawnCommand = this.deps.agyRunner.command;
      args = [...this.deps.agyRunner.args, '--config', agyConfigPath];
    } else args = [...resolved.args, ...buildEngineArgs({
      engine,
      model,
      reasoningEffort: opts.reasoningEffort,
      outputFile: outputFile ?? '',
      otel: this.config.otel ? { ...this.config.otel, ...otelSession } : undefined,
    })];
    const env: NodeJS.ProcessEnv = sanitizeReviewEnv(this.deps.baseEnv, this.config.board);
    if (this.config.otel) this.applyOtel(env, engine, otelSession);

    let child: SpawnedChild;
    try {
      child = this.deps.spawn({ command: spawnCommand, args, cwd: this.deps.logDir, env, stdin: prompt });
    } catch (err) {
      if (agyConfigPath) {
        try { this.deps.clearOutput(agyConfigPath); } catch { /* best-effort */ }
      }
      throw err;
    }
    const session: ReviewSession = {
      bound: opts.round?.bound ?? opts.bound,
      includeChange: opts.round?.includeChange ?? opts.includeChange,
      partial: opts.partial,
      label,
      workspace,
      key,
      stage,
      mode,
      attempt,
      maxAttempts,
      reservationId,
      executionId,
      engine,
      profile: { engine, ...(model ? { model } : {}) },
      child,
      logPath,
      logWriter,
      startedAtMs: this.deps.now(),
      outputFile,
      stdout: '',
      logTail: '',
      settled: false,
      timedOut: false,
      round: opts.round,
      vizKey,
      ...(agyConfigPath ? { agyConfigPath } : {}),
    };
    this.running.set(label, session);
    session.marked = Promise.resolve(this.deps.core.settleRetry(reservationId, { state: 'running' })).then(() => {}, (err: unknown) => {
      this.console.warn(`[reviewer] could not mark ${label} running: ${(err as Error).message}`);
    });

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString();
      session.stdout += text;
      this.appendLog(session, text);
    });
    child.stderr?.on('data', (chunk) => this.appendLog(session, chunk.toString()));
    child.on('error', (err) => {
      this.appendLog(session, `\n[reviewer] spawn error: ${err.message}\n`);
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
    if (opts.round?.deadlineMs !== undefined) {
      const remaining = Math.min(this.config.reviewMinutes * 60000, opts.round.deadlineMs - this.deps.now());
      session.deadlineTimer = setTimeout(() => {
        if (session.settled) return;
        session.timedOut = true;
        this.deps.terminateProcessTree(child, 'SIGKILL');
      }, Math.max(0, remaining));
      session.deadlineTimer.unref();
    }
  }

  private appendLog(session: ReviewSession, text: string): void {
    session.logWriter.write(text);
    session.logTail = (session.logTail + text).slice(-LOG_TAIL_CHARS);
  }

  // -- reaping ---------------------------------------------------------------

  /** CLI errors are not review JSON, even when a wrapper exits zero. Codex final-file
   * recovery keeps its existing semantics; Claude streaming output is not that artifact. */
  private claudeFailure(session: ReviewSession, code: number | null, output: string): string | null {
    if (session.engine === 'antigravity') {
      // the runner reports agy/ACP errors (not logged in, unknown model, refusal) as NDJSON events
      if (!agyFailed(session.stdout) && (code === 0 || output.trim())) return null;
      const error = agyError(session.stdout);
      return `antigravity ${code === 0 ? 'failed' : `exited code ${code ?? 'null'}`}${error ? `: ${error.slice(0, 500)}` : ''}`;
    }
    if (session.engine !== 'claude') return null;
    const errorLine = parseClaudeResultError(session.stdout) ?? output.trimStart().match(/^Error:[^\r\n]*/i)?.[0];
    if (code === 0 && !errorLine) return null;
    const detail = errorLine ?? session.logTail.match(/^Error:[^\r\n]*/im)?.[0];
    return `claude ${code === 0 ? 'failed' : `exited code ${code ?? 'null'}`}${detail ? `: ${detail.slice(0,500)}` : ''}`;
  }

  /** Handle a review exit: read the verdict and post it, or burn an attempt on failure.
   *  The session HOLDS its `running` slot (and its hasRunningFor guard) until the reap fully
   *  settles — freeing it at entry let pollWorkspace start a same-attempt duplicate review
   *  while the verdict/failure writes were still in flight. */
  private async reap(session: ReviewSession, code: number | null): Promise<void> {
    if (session.settled) return;
    session.settled = true;
    try {
      await session.marked;
      await this.reapSettled(session, code);
    } finally {
      if (session.agyConfigPath) {
        try { this.deps.clearOutput(session.agyConfigPath); } catch { /* best-effort */ }
      }
      this.running.delete(session.label);
    }
  }

  private async reapSettled(session: ReviewSession, code: number | null): Promise<void> {
    if (session.deadlineTimer) clearTimeout(session.deadlineTimer);
    session.logWriter.end();
    if (session.engine === 'antigravity') await this.recordAgyUsage(session);
    // A cancelled task is not a failed review: no failure note, no burnt attempt, no next round
    // member. Core already refunded the attempt; this settle is an idempotent no-op backstop.
    if (session.humanCancelled) {
      if (session.reservationId) {
        try {
          await this.deps.core.settleRetry(session.reservationId, { state: 'cancelled', reason: 'task cancelled by a human' });
        } catch { /* best-effort: the cancel itself already settled it */ }
      }
      this.console.log(`[reviewer] stopped ${session.label}: ${session.key} was cancelled`);
      return;
    }
    if (session.mode === 'visualize') return this.reapVisualization(session, code);

    if (session.round) {
      const detail = await this.deps.core.getTask(session.key);
      if (this.stopping || detail.status !== 'in_review' || !this.needsReview(detail)
        || reviewFingerprint(detail) !== session.round.fingerprint) {
        if (session.reservationId) {
          await this.deps.core.settleRetry(session.reservationId, {
            state: 'cancelled',
            reason: this.stopping ? 'reviewer stopping' : 'review round superseded',
          });
        }
        this.console.log(`[reviewer] discarded superseded/stopped review round for ${session.key}`);
        return;
      }
    }

    const verdict = this.readVerdict(session);
    if (this.deps.now() >= (session.round?.deadlineMs ?? Infinity)) {
      await this.burnAttempt(session.key, session.attempt, session.maxAttempts, 'consensus total deadline exceeded', session.reservationId, session.executionId);
      return;
    }
    const completedCodexVerdict = session.outputFile !== null && verdict.trim().length > 0;
    if (session.timedOut && !completedCodexVerdict) {
      await this.burnAttempt(session.key, session.attempt, session.maxAttempts, `timed out after ${this.config.reviewMinutes}m`, session.reservationId, session.executionId);
      return;
    }
    if (session.mode === 'review' && !session.timedOut && await this.tryQuotaStop(session)) return;

    if (session.round?.deadlineMs !== undefined && code !== 0 && !session.timedOut) {
      await this.burnAttempt(session.key, session.attempt, session.maxAttempts, `${session.engine} exited code ${code ?? 'null'} during consensus`, session.reservationId, session.executionId);
      return;
    }

    const cliFailure = this.claudeFailure(session, code, verdict);
    if (cliFailure) {
      await this.burnAttempt(session.key, session.attempt, session.maxAttempts, cliFailure, session.reservationId, session.executionId);
      return;
    }

    if (!verdict.trim()) {
      const reason = code === 0 ? 'engine produced no verdict' : `engine exited code ${code ?? 'null'} with no verdict`;
      await this.burnAttempt(session.key, session.attempt, session.maxAttempts, reason, session.reservationId, session.executionId);
      return;
    }

    const rawLocation = session.outputFile ? `Raw output: ${session.outputFile} (log: ${session.logPath})` : `Log: ${session.logPath}`;
    let body: string;
    let changeText: ChangeText | null = null;
    if (session.mode === 'feedback-eval') {
      body = ensureFeedbackEvalMarker(verdict);
    } else if (session.round) {
      try {
        if (session.round.consensus) collectBallot(session.round.consensus, verdict);
        else collectReview(session.round, verdict);
        if (session.round.results.length < session.round.members.length) {
          this.launchRoundMember(session.workspace, session.key, session.stage, session.attempt, { maxAttempts: session.maxAttempts, reservationId: session.reservationId, executionId: session.executionId }, session.round);
          return;
        }
        if (session.round.deadlineMs !== undefined) {
          session.round.consensus ??= createConsensus(session.round.results);
          if (session.round.consensus.phase !== 'complete') {
            this.launchRoundMember(session.workspace, session.key, session.stage, session.attempt, { maxAttempts: session.maxAttempts, reservationId: session.reservationId, executionId: session.executionId }, session.round);
            return;
          }
          if (session.round.revision) {
            const detail = await this.deps.core.getTask(session.key);
            const { diff } = await this.prepareDiff(detail);
            if (diff.headSha !== session.round.revision.headSha || diff.baseSha !== session.round.revision.baseSha) {
              this.console.log(`[reviewer] discarded consensus for changed revision of ${session.key}`);
              await this.deps.core.settleRetry(session.reservationId, { state: 'cancelled', reason: 'revision changed during consensus' });
              return;
            }
          }
          body = consensusReview(session.round.consensus, { key: session.key, fingerprint: session.round.fingerprint, ...session.round.revision }, session.round.skipped);
        } else body = combinedReview(session.round);
        changeText = selectRoundChangeText(session.round);
      } catch (err) {
        await this.burnAttempt(session.key, session.attempt, session.maxAttempts, `review round failed: ${(err as Error).message}`, session.reservationId, session.executionId, rawLocation);
        return;
      }
    } else {
      try {
        const validated = validateReview(verdict, session.engine);
        body = validated.body;
        changeText = validated.change ? { ...validated.change, ...(session.partial ? { partial: true } : {}) } : null;
      } catch (err) {
        await this.burnAttempt(session.key, session.attempt, session.maxAttempts, `invalid review output: ${(err as Error).message}`, session.reservationId, session.executionId, rawLocation);
        return;
      }
    }
    if (session.timedOut) {
      this.console.log(`[reviewer] accepting completed verdict for ${session.key} found while terminating timed-out process tree`);
    }
    if (session.mode === 'review') {
      // Link the auto-generated change visualization (attached by the viz pass one tick earlier).
      // parseAiReviewComment tolerates trailing text after the fenced JSON; never lose the verdict
      // over a failed lookup.
      try {
        const detail = await this.deps.core.getTask(session.key);
        if (detail.hasVisualization) body += `\n\nVisualization: /api/tasks/${session.key}/visualization`;
      } catch { /* link line is best-effort */ }
      // last line: which submission/head this verdict concerns (outside the JSON; core binds on it)
      if (session.bound) body += `\n\n${session.includeChange ? `${formatChangeText(changeText)}\n` : ''}${formatReviewRevision(session.bound)}`;
    }
    try {
      // A doc-stage verdict with no error finding auto-advances via core's add_comment hook;
      // implementation and error findings stay in_review for the human gate; a feedback-eval verdict is advisory on a
      // delivering task (the human clicks "Apply fix"). The reviewer only posts.
      if (session.round) {
        const detail = await this.deps.core.getTask(session.key);
        if (this.stopping || reviewFingerprint(detail) !== session.round.fingerprint) {
          await this.deps.core.settleRetry(session.reservationId, { state: 'cancelled', reason: 'submission changed before publication' });
          return;
        }
        if (this.deps.now() >= (session.round.deadlineMs ?? Infinity)) {
          await this.burnAttempt(session.key, session.attempt, session.maxAttempts, 'consensus total deadline exceeded before publication', session.reservationId, session.executionId);
          return;
        }
      }
      await this.deps.core.addComment(session.key, { actor: 'agent', body, ...(session.executionId ? { executionId: session.executionId } : {}) });
    } catch (err) {
      // The review succeeded but the post failed — don't burn an attempt; it still needs
      // review, so the next poll retries.
      await this.deps.core.settleRetry(session.reservationId, { state: 'cancelled', reason: 'verdict post failed' });
      this.console.error(`[reviewer] failed to post verdict for ${session.key}: ${(err as Error).message}`);
      return;
    }
    await this.deps.core.settleRetry(session.reservationId, { state: 'succeeded', reason: 'review posted' });
    this.console.log(`[reviewer] posted verdict for ${session.key} (${session.stage}) via ${session.engine}`);
  }

  /** Handle a visualize-session exit: salvage the HTML and attach it, or burn a viz attempt.
   *  Mirrors reapSettled's failure taxonomy, but log-only — no comment, no review budget. */
  private async reapVisualization(session: ReviewSession, code: number | null): Promise<void> {
    const vizKey = session.vizKey ?? session.key;
    const raw = this.readVerdict(session);
    const completedCodexOutput = session.outputFile !== null && raw.trim().length > 0;
    if (session.timedOut && !completedCodexOutput) {
      this.burnVizAttempt(session.key, vizKey, session.attempt, session.maxAttempts, `timed out after ${this.config.reviewMinutes}m`);
      await this.deps.core.settleRetry(session.reservationId, { state: 'failed', reason: 'visualization timed out' });
      return;
    }
    const cliFailure = this.claudeFailure(session, code, raw);
    if (cliFailure) {
      this.burnVizAttempt(session.key, vizKey, session.attempt, session.maxAttempts, cliFailure);
      await this.deps.core.settleRetry(session.reservationId, { state: 'failed', reason: cliFailure });
      return;
    }
    if (!raw.trim()) {
      const reason = code === 0 ? 'engine produced no visualization' : `engine exited code ${code ?? 'null'} with no visualization`;
      this.burnVizAttempt(session.key, vizKey, session.attempt, session.maxAttempts, reason);
      await this.deps.core.settleRetry(session.reservationId, { state: 'failed', reason });
      return;
    }
    const extracted = extractHtml(raw);
    if (extracted === null) {
      this.burnVizAttempt(session.key, vizKey, session.attempt, session.maxAttempts, 'engine did not produce an HTML document');
      await this.deps.core.settleRetry(session.reservationId, { state: 'failed', reason: 'no HTML document' });
      return;
    }
    const html = sanitizeMermaid(extracted);
    if (html.length > MAX_VISUALIZATION_BYTES) {
      this.burnVizAttempt(session.key, vizKey, session.attempt, session.maxAttempts, `visualization exceeds ${MAX_VISUALIZATION_BYTES} bytes`);
      await this.deps.core.settleRetry(session.reservationId, { state: 'failed', reason: 'visualization too large' });
      return;
    }
    try {
      await this.deps.core.attachVisualization(session.key, { html, ...(session.executionId ? { executionId: session.executionId } : {}),
        ...(session.bound ? { revision: { submissionId: session.bound.submissionId, headSha: session.bound.headSha } } : {}) });
    } catch (err) {
      // The page exists but the attach failed — don't burn; visualizationGeneratedAt is still
      // stale, so the next poll retries (same philosophy as a failed verdict post).
      await this.deps.core.settleRetry(session.reservationId, { state: 'cancelled', reason: 'visualization attach failed' });
      this.console.error(`[reviewer] failed to attach visualization for ${session.key}: ${(err as Error).message}`);
      return;
    }
    this.vizAttempts.delete(vizKey);
    await this.deps.core.settleRetry(session.reservationId, { state: 'succeeded', reason: 'visualization attached' });
    this.console.log(`[reviewer] posted visualization for ${session.key} (${html.length} bytes) via ${session.engine}`);
  }

  /** A visualization attempt failed: log-only budget burn, keyed per submission. At the cap the
   *  task simply gets no page until a new submission — never a failure/v1, never the review budget. */
  private burnVizAttempt(key: string, vizKey: string, attempt: number, maxAttempts: number, reason: string): void {
    this.vizAttempts.set(vizKey, attempt);
    this.console.warn(`[reviewer] visualization of ${key} failed (attempt ${attempt}/${maxAttempts}): ${reason}`);
    if (attempt >= maxAttempts) {
      this.console.warn(`[reviewer] giving up on visualization for ${key} until a new submission`);
    }
  }

  /** The verdict text: codex's captured final message (file), or claude's stdout. */
  /** Antigravity usage, read from the runner's ACP result (agy exports no OTel). Best-effort. */
  private async recordAgyUsage(session: ReviewSession): Promise<void> {
    if (!this.deps.core.addTaskMetrics) return;
    const m = parseAgyMetrics(session.stdout);
    if (m.tokensIn === undefined && m.tokensOut === undefined) return;
    try {
      await this.deps.core.addTaskMetrics(session.key, {
        reportedBy: `${ANTIGRAVITY_REPORTER_PREFIX}${session.label}`, role: OTEL_ROLE[session.mode],
        ...(m.model ? { model: m.model } : {}),
        ...(m.tokensIn !== undefined ? { tokensIn: m.tokensIn } : {}),
        ...(m.tokensOut !== undefined ? { tokensOut: m.tokensOut } : {}),
        ...(m.tokensCached !== undefined ? { tokensCached: m.tokensCached } : {}),
        ...(session.executionId ? { executionId: session.executionId } : {}),
      });
    } catch (err) {
      this.console.warn(`[reviewer] failed to record Antigravity usage for ${session.key}: ${(err as Error).message}`);
    }
  }

  private async tryQuotaStop(session: ReviewSession): Promise<boolean> {
    if (!session.executionId || !this.deps.core.recordQuotaStop) return false;
    const stop = detectQuotaStop({ engine: session.engine, stdout: session.stdout, timedOut: session.timedOut, profile: session.profile, entries: this.quotaView?.entries, host: this.host, now: this.deps.now() });
    if (!stop) return false;
    const cancelStale = async (): Promise<true> => {
      if (session.reservationId) await this.deps.core.settleRetry(session.reservationId, { state: 'cancelled', reason: 'quota stop superseded' });
      return true;
    };
    try {
      const res = await this.deps.core.recordQuotaStop(session.key, { executionId: session.executionId, host: this.host, engine: session.profile.engine, model: session.profile.model ?? null, ...stop });
      if (!res.applied) return cancelStale();
      if (res.skipListed) { this.pausedRounds.delete(session.key); this.skipList(session.key); }
      else if (session.round && session.round.results.length > 0) this.pausedRounds.set(session.key, session.round);
      this.console.log(`[reviewer] ${session.label} quota stop on ${session.key}: ${res.refunded ? 'credit granted' : 'attempt spent'}`);
      return true;
    } catch (err) {
      const msg = (err as Error).message ?? '';
      if (/current reviewer execution/i.test(msg)) return cancelStale();
      if (err instanceof NotFoundError || /\(403\)|supervisor/i.test(msg)) {
        if (!this.warnedQuotaStop) { this.warnedQuotaStop = true; this.console.warn(`[reviewer] board rejected /quota-stop (${msg}); falling back to ordinary failure`); }
        return false;
      }
      throw err;
    }
  }

  private readVerdict(session: ReviewSession): string {
    if (session.outputFile) return this.deps.readOutput(session.outputFile);
    const parsed = session.engine === 'claude' ? parseClaudeResult(session.stdout) : null;
    return parsed ? (parsed.isError ? '' : parsed.text) : session.stdout;
  }

  /**
   * A review failed (timeout, crash, empty output, or un-preparable): burn an attempt and
   * skip-list at the cap. The reviewer stays advisory (no verdict, no status change), but it
   * posts a `failure/v1` note so the operator sees the auto-review didn't run and the task
   * needs manual review — instead of it silently sitting in_review with no verdict. A later
   * successful review (an ai-review/v1 comment) supersedes the note (see failureByTaskIds).
   */
  private async burnAttempt(key: string, attempt: number, maxAttempts: number, reason: string, reservationId?: string, executionId?: string | null, note?: string): Promise<void> {
    this.console.warn(`[reviewer] review of ${key} failed (attempt ${attempt}/${maxAttempts}): ${reason}`);
    const atCap = attempt >= maxAttempts;
    try {
      await this.deps.core.addComment(key, {
        actor: 'agent',
        body: buildFailureComment({
          reason: 'review_failed',
          detail: reason,
          source: 'reviewer',
          attempt,
          maxAttempts,
          body: `${note ? `${note}\n` : ''}${atCap
            ? 'The automated reviewer is skip-listing this task — review it manually.'
            : 'The automated reviewer will retry on the next poll.'}`,
        }),
        ...(executionId ? { executionId } : {}),
      });
    } catch (err) {
      this.console.error(`[reviewer] failed to post failure note for ${key}: ${(err as Error).message}`);
    }
    if (reservationId) await this.deps.core.settleRetry(reservationId, { state: 'failed', reason });
    if (atCap) {
      this.skipList(key);
      this.console.warn(
        `[reviewer] ${key} reached maxAttempts (${maxAttempts}); skip-listing — left for a human reviewer`,
      );
    }
  }

  private skipList(key: string): void {
    this.skipped.add(key);
  }
}
