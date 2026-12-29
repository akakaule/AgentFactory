import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { AGENT_CAPABILITIES, AGENT_CAPABILITIES_HEADER, AGENT_ENGINES, CI_MODES, COORDINATED_RESTART, ValidationError, buildVersion, resolveReviewers, sanitizeHost } from '@agentfactory/core';
import type { Core } from '../types.js';
import { validated } from '../validate.js';
import { requireService, requireSupervisor, principalOf } from '../auth.js';

// Wire shapes for the ops core does NOT re-validate itself (heartbeat, progress, transcript,
// delivery observations) — without these a malformed body surfaced as a 500, not a 400.
// `.passthrough()` keeps core the authority on any extra fields it knows about.
const claimBody = z.object({ workspace: z.string().min(1).optional(), claimedBy: z.string().min(1).optional(),
  executionId: z.string().min(1).optional(),
  taskKey: z.string().min(1).optional(), stage: z.enum(['description', 'plan', 'implementation']).optional(),
  // Display-only; core sanitizes it (src/host.ts), so this bound only refuses abuse.
  host: z.string().max(200).nullable().optional() });
const progressBody = z.object({
  executionId: z.string().min(1).optional(),
  message: z.string().min(1).max(500),
  tokensIn: z.number().int().nonnegative().optional(),
  tokensOut: z.number().int().nonnegative().optional(),
});
const agentCommentBody = z.object({ body: z.string().min(1), executionId: z.string().min(1).optional() });
const agentStatusBody = z.object({ status: z.string().min(1), note: z.string().optional(), executionId: z.string().min(1).optional() });
const agentRestartBody = z.object({ reason: z.string().trim().min(1).max(500) });
const releaseClaimBody = z.object({ executionId: z.string().min(1).optional(), staleBefore: z.string().datetime().optional(), agentSessionId: z.number().int().positive().optional(), attempt: z.number().int().positive().optional(), maxAttempts: z.number().int().positive().optional() });
const quotaStopBody = z.object({ executionId: z.string().min(1), host: z.string().max(200).nullable().optional(), engine: z.enum(AGENT_ENGINES).optional(), model: z.string().max(200).nullable().optional(), pool: z.string().max(60).nullable().optional(), resetsAt: z.string().datetime().nullable().optional(), detail: z.string().min(1).max(400) });
const transcriptAppendBody = z.object({ chunk: z.string().min(1), attempt: z.number().int().positive().optional(), sessionId: z.string().nullable().optional(), engine: z.string().optional() }).passthrough();
const transcriptSaveBody = z.object({ raw: z.string().min(1), attempt: z.number().int().positive().optional(), sessionId: z.string().nullable().optional(), engine: z.string().optional() }).passthrough();
const heartbeatBody = z.object({
  name: z.string().min(1), kind: z.enum(['dispatcher', 'reviewer', 'watcher', 'intake']),
  workspaces: z.array(z.string()), inFlight: z.number().int().nonnegative(), capacity: z.number().int().nonnegative(),
  pollSeconds: z.number().nullable().optional(), version: z.string().nullable().optional(),
  host: z.string().max(200).nullable().optional(),
});
const deliveryBeginBody = z.object({ provider: z.enum(['github', 'azdo']), branch: z.string().min(1), prUrl: z.string().nullable().optional() });
const deliveryEpisode = z.object({
  status: z.enum(['backlog', 'queued', 'in_progress', 'in_review', 'delivering', 'done', 'blocked', 'cancelled']),
  branch: z.string(), prUrl: z.string().nullable(), stateChangedAt: z.string(),
});
const readTicket = z.object({ submissionId: z.number().int().positive(), ticket: z.number().int().positive() });
const deliveryCheckBody = z.object({
  expectedStateChangedAt: z.string().optional(),
  expected: deliveryEpisode.optional(),
  prUrl: z.string().nullable(), prId: z.string().nullable(),
  prState: z.string(), checksState: z.string(),
  checksTarget: z.enum(['head', 'merge_commit']).optional(),
  failing: z.array(z.object({ name: z.string(), url: z.string().nullable(), missing: z.boolean().optional() })),
  checks: z.array(z.object({ name: z.string(), state: z.enum(['passing', 'pending', 'failing']), url: z.string().nullable() })).optional(),
  ciMode: z.enum(CI_MODES).optional(), // the workspace ciMode the checks were judged under (AF-173)
  headSha: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/).nullable().optional(), // the PR head the provider reports
  mergeCommitSha: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/).nullable().optional(),
  readStartedAt: z.string().datetime().optional(), // when the provider request began, on the watcher's clock (display only)
  readTicket: readTicket.optional(), // the board-issued read ticket taken before the request (orders observations)
}).passthrough();
const deliveryCheckFailedBody = z.object({ error: z.string().min(1).max(2000), expected: deliveryEpisode.optional(), submissionId: z.number().int().positive().nullable().optional(), readStartedAt: z.string().datetime().optional(), readTicket: readTicket.optional() });
const readTicketBody = z.object({ submissionId: z.number().int().positive().optional() });
const earlyPrReserveBody = z.object({ submissionId: z.number().int().positive() });
const earlyPrRecordBody = z.object({ mark: z.string().min(1), state: z.enum(['open', 'closed', 'left']), prId: z.string().optional(), prUrl: z.string().optional(), readyHead: z.string().min(1).optional(), note: z.string().min(1).max(500).optional() });
const submissionCheckTicketBody = z.object({ submissionId: z.number().int().positive() });
const submissionChecksRecordBody = z.object({
  submissionId: z.number().int().positive(),
  commitSha: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/i).nullable(),
  state: z.enum(['not_run', 'running', 'passed', 'failed', 'unreadable']),
  suitesComplete: z.boolean(),
  checks: z.array(z.object({ name: z.string(), outcome: z.enum(['success', 'failed', 'running', 'skipped', 'neutral']) })),
  error: z.string().max(500).nullable().optional(),
  ticket: z.number().int().positive(),
});
const deliveryCompleteBody = z.object({ note: z.string(), expectedStateChangedAt: z.string().optional() });
const deliveryFailBody = z.object({ reason: z.string().min(1), detail: z.string(), body: z.string().optional() }).passthrough();
const retryReserveBody = z.object({ operation: z.string().min(1), maxAttempts: z.number().int().positive() });
const retryReconcileBody = z.object({ actualKey: z.string().min(1), operation: z.string().min(1), maxAttempts: z.number().int().positive() });
const retryReconcileAbandonedBody = z.object({ graceMs: z.number().finite().nonnegative() });
const retryRecordFailureBody = z.object({ operation: z.string().min(1), maxAttempts: z.number().int().positive(), attempt: z.number().int().positive(), reason: z.string() });
const retrySettleBody = z.object({ state: z.enum(['running', 'succeeded', 'failed', 'cancelled']), reason: z.string().optional() });
const intakeAssessmentBody = z.record(z.unknown());
const intakeBeginBody = z.object({ revision: z.string().min(1), maxAttempts: z.number().int().positive() });
const executionReconcileBody = z.object({ graceMs: z.number().finite().nonnegative() });
const executionProfileBody = z.object({
  engine: z.enum(AGENT_ENGINES),
  model: z.string().min(1).max(200).optional(),
  switchedFrom: z.object({ engine: z.enum(AGENT_ENGINES), model: z.string().min(1).max(200).optional() }).optional(),
  resetsAt: z.string().nullable().optional(),
});
const executionReserveBody = z.object({
  operation: z.string().trim().min(1),
  maxAttempts: z.number().int().positive(),
  owner: z.string().nullable().optional(),
  startImmediately: z.boolean().optional(),
  host: z.string().nullable().optional(), // the reserving supervisor's machine (worker host check)
  profile: executionProfileBody.nullable().optional(),
});

type AgentOpsCore = Core & {
  reportProgress(key: string, input: { message: string; tokensIn?: number; tokensOut?: number; executionId?: string }): void;
  reserveExecution(key: string, input: { operation: string; maxAttempts: number; owner?: string | null; startImmediately?: boolean; host?: string | null; profile?: unknown }): unknown;
  reconcileExecutions(graceMs: number): number;
  getCurrentExecution(key: string): unknown;
  getExecution(id: string): unknown;
  touchExecution(id: string): boolean;
  reserveRetry(key: string, input: { operation: string; maxAttempts: number }): unknown;
  reconcileRetry(id: string, input: { actualKey: string; operation: string; maxAttempts: number }): unknown;
  reconcileAbandonedRetryReservations(graceMs: number): number;
  getRetryBudget(key: string, operation: string): unknown;
  recordRetryFailure(key: string, input: { operation: string; maxAttempts: number; attempt: number; reason: string }): void;
  settleRetry(id: string, input: { state: 'running' | 'succeeded' | 'failed' | 'cancelled'; reason?: string | undefined }): boolean;
  releaseClaim(key: string, now?: () => string, executionId?: string, stale?: { staleBefore?: string; agentSessionId?: number }): unknown;
  recordQuotaStop(key: string, input: unknown): unknown;
};

/**
 * The agent-ops surface (#45): every board operation a worker MCP session or a remote supervisor
 * needs, over authenticated HTTP. Service tokens only (enforced router-wide); the `human|agent`
 * actor axis is fixed server-side — every op here runs as `actor: 'agent'` (or as the dedicated
 * system op), so a network caller can never assert an actor.
 *
 * Explicit REST routes (not generic RPC) keep per-route authorization a static, auditable table.
 * Bodies are deliberately passed through to core, whose own zod schemas are the single source of
 * validation truth (the same contract the in-process MCP server relies on); malformed input
 * surfaces as a core ValidationError → 400 via mapError.
 *
 * Reads (listTasks / getTask / listWorkspaces) are NOT duplicated here — service tokens use the
 * existing /api/tasks and /api/workspaces routes behind the same guard.
 */
export function agentOpsRoutes(core: Core, opts: { buildVersion?: string } = {}): Hono {
  const r = new Hono();
  const agentCore = core as AgentOpsCore;
  r.use('*', requireService);

  // ── identity probe ─────────────────────────────────────────────────────────
  // Lets a remote supervisor fail fast at STARTUP when its token lacks the supervisor
  // capability, instead of surfacing as a 403 mid-tick on release-claim/delivery (#46).
  r.get('/whoami', (c) => {
    // A supervisor build that predates a wire capability sends none: refuse its startup here, so
    // it exits naming the coordinated restart instead of running with unfenced, refused writes.
    const offered = (c.req.header(AGENT_CAPABILITIES_HEADER) ?? '').split(',').map((s) => s.trim());
    const missing = AGENT_CAPABILITIES.filter((cap) => !offered.includes(cap));
    if (missing.length > 0) return c.json({ message: `this supervisor build lacks ${missing.join(', ')}; ${COORDINATED_RESTART}` }, 426);
    const p = principalOf(c); // requireService guarantees kind === 'service'
    // The capabilities decide whether the two may work together. The build version only says which
    // build answers, so the supervisor can report a difference.
    return c.json({ label: p.kind === 'service' ? p.label : '', supervisor: p.kind === 'service' && p.supervisor, capabilities: AGENT_CAPABILITIES, buildVersion: opts.buildVersion ?? buildVersion() });
  });

  const body = async <T = Record<string, unknown>>(c: { req: { json(): Promise<unknown> } }): Promise<T> => {
    try {
      return (await c.req.json()) as T;
    } catch {
      throw new ValidationError('a JSON body is required');
    }
  };

  // ── claim / deliver ────────────────────────────────────────────────────────
  r.post('/claim', validated('json', claimBody), (c) => {
    const b = c.req.valid('json');
    const claim = core.claimNextTask({ workspace: b.workspace, claimedBy: b.claimedBy, executionId: b.executionId, taskKey: b.taskKey, stage: b.stage, host: b.host });
    return c.json(claim); // null = queue empty (the caller's idle signal, not an error)
  });

  r.post('/tasks/:key/execution/reserve', validated('json', executionReserveBody), (c) => {
    const b = c.req.valid('json');
    return c.json(agentCore.reserveExecution(c.req.param('key'), {
      operation: b.operation,
      maxAttempts: b.maxAttempts,
      ...(b.owner !== undefined ? { owner: b.owner } : {}),
      ...(b.startImmediately !== undefined ? { startImmediately: b.startImmediately } : {}),
      ...(b.host !== undefined ? { host: b.host } : {}),
      ...(b.profile !== undefined ? { profile: b.profile } : {}),
    }));
  });

  r.post('/tasks/:key/submit', async (c) =>
    c.json(core.submitResult(c.req.param('key'), await body<Parameters<Core['submitResult']>[1]>(c))));

  // agent-proposed follow-up work — backlog-only by core rule; actor pinned server-side
  r.post('/tasks', async (c) => {
    // the worker host is a person's routing decision: an agent's follow-up task never carries one
    const { targetHost: _ignored, ...b } = await body<Record<string, unknown>>(c);
    return c.json(core.createTask({ ...(b as object), actor: 'agent' } as Parameters<Core['createTask']>[0]), 201);
  });

  // agent backlog edit — backlog-only and brief-only by core rule; token label logged in activity
  r.patch('/tasks/:key', async (c) => {
    const p = principalOf(c);
    const label = p.kind === 'service' ? p.label : undefined;
    return c.json(core.updateTaskAsAgent(c.req.param('key'), await body<Parameters<Core['updateTaskAsAgent']>[1]>(c), label));
  });

  // tracker import (the watcher's ADO work-item sync): created and queued as the human-configured
  // import, not as an agent — so supervisor tokens only. Core validates and dedups the body.
  r.post('/import-task', requireSupervisor, async (c) =>
    c.json(core.importTask(await body<Parameters<Core['importTask']>[0]>(c))));

  // ── in-flight narration ────────────────────────────────────────────────────
  r.post('/tasks/:key/progress', validated('json', progressBody), (c) => {
    const b = c.req.valid('json');
    const input: Parameters<AgentOpsCore['reportProgress']>[1] = { message: b.message }; // explicit build for exactOptionalPropertyTypes
    if (b.executionId !== undefined) input.executionId = b.executionId;
    if (b.tokensIn !== undefined) input.tokensIn = b.tokensIn;
    if (b.tokensOut !== undefined) input.tokensOut = b.tokensOut;
    agentCore.reportProgress(c.req.param('key'), input);
    return c.json({ ok: true });
  });

  r.post('/tasks/:key/comments', validated('json', agentCommentBody), (c) => {
    const b = c.req.valid('json');
    return c.json(agentCore.addComment(c.req.param('key'), { actor: 'agent', body: b.body, ...(b.executionId ? { executionId: b.executionId } : {}) }), 201);
  });

  r.post('/tasks/:key/status', validated('json', agentStatusBody), (c) => {
    const b = c.req.valid('json');
    return c.json(core.updateStatus(c.req.param('key'), b.status as Parameters<Core['updateStatus']>[1], 'agent', null, b.note, b.executionId));
  });
  // Restart a skip-listed task as the agent: any service token, a reason, and once per task until a
  // human restarts it (core enforces both). The human restart stays on /api/tasks/:key/restart.
  r.post('/tasks/:key/restart', validated('json', agentRestartBody), (c) =>
    c.json(core.restartTaskAsAgent(c.req.param('key'), c.req.valid('json').reason)));
  // The execution id IS the ownership fence — supervisor-gated so a plain worker token can never
  // read the current fence and replay it from a superseded session.
  r.get('/tasks/:key/execution', requireSupervisor, (c) =>
    c.json(agentCore.getCurrentExecution(c.req.param('key'))));
  r.get('/executions/:id', requireSupervisor, (c) =>
    c.json(agentCore.getExecution(c.req.param('id'))));
  r.post('/executions/reconcile', validated('json', executionReconcileBody), (c) =>
    c.json({ count: agentCore.reconcileExecutions(c.req.valid('json').graceMs) }));
  r.post('/executions/:id/touch', (c) => {
    return c.json({ touched: agentCore.touchExecution(c.req.param('id')) });
  });

  // ── transcript / session / metrics ─────────────────────────────────────────
  r.post('/tasks/:key/transcript', validated('json', transcriptAppendBody), (c) => {
    core.appendTranscript(c.req.param('key'), c.req.valid('json') as Parameters<Core['appendTranscript']>[1]);
    return c.json({ ok: true });
  });
  r.put('/tasks/:key/transcript', validated('json', transcriptSaveBody), (c) => {
    core.saveTranscript(c.req.param('key'), c.req.valid('json') as Parameters<Core['saveTranscript']>[1]);
    return c.json({ ok: true });
  });

  r.post('/tasks/:key/metrics', async (c) =>
    c.json(core.addTaskMetrics(c.req.param('key'), await body<Parameters<Core['addTaskMetrics']>[1]>(c)), 201));

  // ── runner verification records (core validates the body and the live-execution fence) ──
  r.post('/tasks/:key/verifications', async (c) =>
    c.json(core.recordVerification(c.req.param('key'), await body<Parameters<Core['recordVerification']>[1]>(c)), 201));
  r.post('/tasks/:key/verifications/base', async (c) =>
    c.json(core.recordBaseCheck(c.req.param('key'), await body<Parameters<Core['recordBaseCheck']>[1]>(c))));
  r.get('/tasks/:key/verifications/latest', (c) => {
    const executionId = c.req.query('executionId');
    if (!executionId) throw new ValidationError('verification executionId query parameter is required');
    return c.json(core.latestVerification(c.req.param('key'), executionId));
  });

  r.post('/tasks/:key/session/touch', (c) => {
    core.touchAgentSession(c.req.param('key'));
    return c.json({ ok: true });
  });
  r.post('/tasks/:key/session/end', (c) => {
    core.endAgentSession(c.req.param('key'));
    return c.json({ ok: true });
  });
  r.post('/tasks/:key/executions/:executionId/session/end', (c) => {
    core.endAgentSession(c.req.param('key'), c.req.param('executionId'));
    return c.json({ ok: true });
  });

  // ── durable retry accounting ─────────────────────────────────────────────
  // Reservation/settlement is service-scoped so the plain reviewer token can use its own budget;
  // the operation name is supplied by the supervisor and core stores the decision atomically.
  r.post('/tasks/:key/retry/reserve', validated('json', retryReserveBody), (c) =>
    c.json(agentCore.reserveRetry(c.req.param('key'), c.req.valid('json'))));
  r.post('/retry/:id/reconcile', validated('json', retryReconcileBody), (c) =>
    c.json(agentCore.reconcileRetry(c.req.param('id'), c.req.valid('json'))));
  r.post('/retry/reconcile-abandoned', validated('json', retryReconcileAbandonedBody), (c) =>
    c.json({ count: agentCore.reconcileAbandonedRetryReservations(c.req.valid('json').graceMs) }));
  r.get('/tasks/:key/retry', (c) => {
    const operation = c.req.query('operation');
    if (!operation) throw new ValidationError('retry operation query parameter is required');
    return c.json(agentCore.getRetryBudget(c.req.param('key'), operation));
  });
  r.post('/tasks/:key/retry/record-failure', validated('json', retryRecordFailureBody), (c) => {
    agentCore.recordRetryFailure(c.req.param('key'), c.req.valid('json'));
    return c.json({ ok: true });
  });
  r.post('/retry/:id/settle', validated('json', retrySettleBody), (c) =>
    c.json({ settled: agentCore.settleRetry(c.req.param('id'), c.req.valid('json')) }));

  // Intake is service-only and provider-neutral at this boundary. Core validates the complete
  // assessment and rechecks the task revision/workspace eligibility in one transaction.
  r.get('/intake/settings', (c) => c.json(core.intakeRuntimeSettings()));
  r.post('/tasks/:key/intake/assessment', validated('json', intakeAssessmentBody), (c) =>
    c.json(core.recordIntakeAssessment(c.req.param('key'), c.req.valid('json'))));
  r.post('/tasks/:key/intake/begin', validated('json', intakeBeginBody), (c) =>
    c.json(core.beginIntakeAssessment(c.req.param('key'), c.req.valid('json').revision, c.req.valid('json').maxAttempts)));

  // ── supervisor surface ─────────────────────────────────────────────────────
  // the system recovery edge (reaper) — NOT an agent in_progress→queued transition
  r.post('/tasks/:key/release-claim', requireSupervisor, validated('json', releaseClaimBody), (c) => {
    const { executionId, ...rest } = c.req.valid('json');
    return c.json(agentCore.releaseClaim(c.req.param('key'), undefined, executionId, Object.keys(rest).length ? rest : undefined));
  });
  r.post('/tasks/:key/quota-stop', validated('json', quotaStopBody), (c) => {
    const key = c.req.param('key'), b = c.req.valid('json'), p = principalOf(c);
    if (p.kind === 'service' && p.supervisor) return c.json(agentCore.recordQuotaStop(key, b));
    let ws = '';
    const cur = ((): { id?: string; operation?: string; profile?: { engine: string; model?: string; host?: string | null } } | null => { try { ws = core.getTask(key).workspace; return agentCore.getCurrentExecution(key) as never; } catch { return null; } })();
    const execHost = sanitizeHost(cur?.profile?.host ?? null), bodyHost = sanitizeHost(b.host ?? null);
    const peers = cur ? (resolveReviewers(core.getAgentModels(), ws) ?? Object.values(core.getAgentModelDefaults()).filter((d) => d.kind === 'reviewer').flatMap((d) => d.roles.reviewers ?? [])) : [];
    const known = [...(cur?.profile ? [cur.profile] : []), ...peers];
    if (!cur || cur.id !== b.executionId || !cur.operation?.startsWith('reviewer:') || cur.operation === 'reviewer:feedback-eval'
      || (bodyHost !== null && (execHost === null || bodyHost.toLowerCase() !== execHost.toLowerCase()))
      || (b.model !== undefined && b.engine === undefined) || (b.engine !== undefined && !known.some((m) => m.engine === b.engine && (m.model ?? null) === (b.model ?? null))))
      throw new HTTPException(403, { res: Response.json({ message: "quota-stop requires a supervisor token or the task's current reviewer execution" }, { status: 403 }) });
    return c.json(agentCore.recordQuotaStop(key, { ...b, host: execHost }));
  });

  r.post('/supervisors/heartbeat', validated('json', heartbeatBody), (c) => {
    core.recordSupervisorHeartbeat(c.req.valid('json') as Parameters<Core['recordSupervisorHeartbeat']>[0]);
    return c.json({ ok: true });
  });

  // Provider quota as this supervisor's computer sees it. Core checks every field.
  r.get('/quota', (c) => c.json(core.getQuota()));
  r.put('/quota/waits', async (c) => { core.setQuotaWaits(await body(c)); return c.json({ ok: true }); });
  r.post('/quota/begin', async (c) => {
    const { host } = (await body(c) ?? {}) as { host?: unknown };
    return c.json(core.beginQuotaRead(typeof host === 'string' ? host : null));
  });
  r.post('/quota/record', async (c) => c.json(core.recordQuotaRead(await body(c))));

  r.get('/live-agents', (c) => c.json(core.listLiveAgents()));

  // Read-only for agents/supervisors: the board (a human) decides which engines may run.
  r.get('/engines', (c) => c.json(core.getEngineSettings()));

  // Read-only for supervisors: the board (a human) decides which model each role runs with.
  r.get('/agent-models', (c) => c.json(core.getAgentModels()));
  r.get('/agent-models/defaults', (c) => c.json(core.getAgentModelDefaults()));
  // A supervisor's config-file defaults, shown on the board next to unset roles. Informational,
  // so a plain service token is enough; core validates the shape.
  r.post('/agent-models/defaults', async (c) => {
    core.reportAgentModelDefaults(await body(c));
    return c.json({ ok: true });
  });

  r.get('/prompts/:key', (c) => {
    const workspace = c.req.query('workspace');
    if (!workspace) throw new ValidationError('workspace query parameter is required');
    return c.json({ prompt: core.resolveAgentPrompt(c.req.param('key') as Parameters<Core['resolveAgentPrompt']>[0], workspace) });
  });

  // ── secrets (service-only) ─────────────────────────────────────────────────
  // Workspace credentials leave the box here and nowhere else. Direct workspace PAT reads are
  // logged with the calling principal; git-auth reads are high-frequency and not logged.
  const audit = (c: { req: { path: string } }, what: string, workspace: string): void => {
    const p = principalOf(c as never);
    const label = p.kind === 'service' ? p.label : p.kind;
    console.log(`[audit] ${what} read for workspace '${workspace}' by service token '${label}'`);
  };

  r.get('/workspaces/:name/git-auth', (c) => {
    const name = c.req.param('name');
    const p = principalOf(c);
    if (p.kind !== 'service') {
      throw new HTTPException(403, { res: Response.json({ message: 'agent ops require a service token' }, { status: 403 }) });
    }
    if (!p.supervisor) {
      // Plain service tokens (workers) may only read git-auth for a workspace in which they
      // prove ownership of a live, running implementation claim via its unguessable executionId
      // capability (GET /tasks/:key/execution is supervisor-gated, so workers cannot forge it).
      const taskKey = (c.req.header('x-agentfactory-task-key') ?? c.req.query('taskKey'))?.trim();
      const executionId = (c.req.header('x-agentfactory-execution-id') ?? c.req.query('executionId'))?.trim();
      const deny = () => new HTTPException(403, {
        res: Response.json({ message: 'git-auth requires a supervisor token or an active implementation claim (taskKey + executionId) in this workspace' }, { status: 403 }),
      });
      if (!taskKey || !executionId) throw deny();
      let task: ReturnType<Core['getTask']>;
      try {
        task = core.getTask(taskKey);
      } catch {
        throw deny();
      }
      if (task.workspace !== name || task.status !== 'in_progress' || task.stage !== 'implementation') {
        throw deny();
      }
      const current = agentCore.getCurrentExecution(taskKey) as { id?: string; state?: string } | null;
      if (!current || current.id !== executionId || current.state !== 'running') {
        throw deny();
      }
    }
    return c.json(core.resolveGitAuth(name)); // GitAuth | null
  });

  r.get('/workspaces/:name/pat', requireSupervisor, (c) => {
    const name = c.req.param('name');
    audit(c, 'workspace PAT', name);
    return c.json({ pat: core.getWorkspacePat(name) });
  });

  // ── delivery (watcher) ─────────────────────────────────────────────────────
  r.post('/tasks/:key/delivery/begin', requireSupervisor, validated('json', deliveryBeginBody), (c) => {
    const b = c.req.valid('json');
    return c.json(core.beginDelivery(c.req.param('key'), { provider: b.provider, branch: b.branch, ...(b.prUrl !== undefined ? { prUrl: b.prUrl } : {}) }));
  });
  // A board-issued revision read ticket: the watcher takes one before each provider request.
  r.post('/tasks/:key/revision/read-ticket', requireSupervisor, validated('json', readTicketBody), (c) =>
    c.json(core.issueRevisionReadTicket(c.req.param('key'), c.req.valid('json').submissionId)));
  r.post('/tasks/:key/delivery/check', requireSupervisor, validated('json', deliveryCheckBody), (c) =>
    c.json(core.recordDeliveryCheck(c.req.param('key'), c.req.valid('json') as Parameters<Core['recordDeliveryCheck']>[1])));
  r.post('/tasks/:key/delivery/check-failed', requireSupervisor, validated('json', deliveryCheckFailedBody), (c) =>
    c.json(core.recordDeliveryCheckFailure(c.req.param('key'), c.req.valid('json') as Parameters<Core['recordDeliveryCheckFailure']>[1])));
  r.post('/tasks/:key/delivery/complete', requireSupervisor, validated('json', deliveryCompleteBody), (c) =>
    c.json(core.completeDelivery(c.req.param('key'), c.req.valid('json').note, c.req.valid('json').expectedStateChangedAt)));
  r.post('/tasks/:key/delivery/fail', requireSupervisor, validated('json', deliveryFailBody), (c) =>
    c.json(core.failDelivery(c.req.param('key'), c.req.valid('json') as Parameters<Core['failDelivery']>[1])));
  // The draft PR opened while an implementation is in review: what to do, and what was done.
  // Older watchers omit `?watch=1` / `?ready=1` so they never misroute newer actions.
  r.get('/early-prs', requireSupervisor, (c) => c.json(core.listEarlyPrWork({ includeWatch: c.req.query('watch') === '1', includeReady: c.req.query('ready') === '1' })));
  r.post('/tasks/:key/early-pr/reserve', requireSupervisor, validated('json', earlyPrReserveBody), (c) =>
    c.json(core.reserveEarlyPr(c.req.param('key'), c.req.valid('json').submissionId)));
  r.post('/tasks/:key/early-pr/record', requireSupervisor, validated('json', earlyPrRecordBody), (c) =>
    c.json(core.recordEarlyPr(c.req.param('key'), c.req.valid('json'))));
  r.post('/tasks/:key/submission-checks/ticket', requireSupervisor, validated('json', submissionCheckTicketBody), (c) =>
    c.json(core.issueSubmissionCheckTicket(c.req.param('key'), c.req.valid('json').submissionId)));
  r.post('/tasks/:key/submission-checks/record', requireSupervisor, validated('json', submissionChecksRecordBody), (c) =>
    c.json(core.recordSubmissionChecks(c.req.param('key'), c.req.valid('json'))));

  return r;
}
