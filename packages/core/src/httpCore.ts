import { NotFoundError, InvalidTransitionError, ValidationError } from './errors.js';
import { GitError } from './git.js';
import { AGENT_CAPABILITIES, AGENT_CAPABILITIES_HEADER, COORDINATED_RESTART } from './types.js';
import type { createCore } from './index.js';

/**
 * The #45 network client: the agent-ops slice of Core, spoken over authenticated HTTP against a
 * board's /api surface (routes/agentOps.ts + the existing task/workspace reads). Same ops, same
 * typed errors — the server's errors.ts mapping is reversed here so callers keep catching
 * NotFoundError / InvalidTransitionError / ValidationError / GitError exactly as with a local core.
 *
 * Types derive from the real `createCore` binding (type-only import — erased at runtime), so this
 * surface cannot drift from core without a compile error.
 */

type SyncCore = ReturnType<typeof createCore>;
type Asyncified<T> = {
  [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : T[K];
};

/** The authenticated caller's own identity, as the board sees it (GET /api/agent/whoami). */
export interface BoardIdentity {
  label: string;
  supervisor: boolean;
  /** Wire capabilities the board speaks — absent on a board that predates them. */
  capabilities?: readonly string[] | undefined;
  /** The version of the build the board runs — absent on a board that predates reporting it. */
  buildVersion?: string | undefined;
}

/**
 * Supervisor startup gate: throw (naming the coordinated restart) when the board's whoami lacks a
 * capability this build requires — including a pre-fence board whose body has no `capabilities`.
 * The board refuses the reverse mismatch itself: see the whoami route.
 */
export function assertBoardCapabilities(id: BoardIdentity): void {
  const missing = AGENT_CAPABILITIES.filter((c) => !(id.capabilities ?? []).includes(c));
  if (missing.length > 0) throw new Error(`board is missing ${missing.join(', ')}; ${COORDINATED_RESTART}`);
}

/** Every op a remote MCP server or supervisor drives over HTTP (verified per consumer).
 *  `whoami` is the one member with no sync-core counterpart — it reads the token's Principal, which
 *  only exists on the wire — hence the intersection rather than a wider Pick. */
export type HttpCore = Pick<
  Asyncified<SyncCore>,
  | 'claimNextTask' | 'submitResult' | 'createTask' | 'updateTaskAsAgent' | 'importTask' | 'reserveExecution' | 'reconcileExecutions' | 'touchExecution' | 'getCurrentExecution' | 'getExecution'
  | 'reportProgress' | 'addComment' | 'updateStatus' | 'restartTaskAsAgent' | 'releaseClaim' | 'recordQuotaStop' | 'reserveRetry' | 'reconcileRetry' | 'reconcileAbandonedRetryReservations' | 'getRetryBudget' | 'recordRetryFailure' | 'settleRetry'
  | 'appendTranscript' | 'saveTranscript' | 'addTaskMetrics' | 'recordVerification' | 'recordBaseCheck' | 'latestVerification'
  | 'touchAgentSession' | 'endAgentSession' | 'listLiveAgents'
  | 'recordSupervisorHeartbeat' | 'resolveAgentPrompt' | 'resolveGitAuth' | 'getWorkspacePat' | 'getEngineSettings'
  | 'getAgentModels' | 'getAgentModelDefaults' | 'reportAgentModelDefaults' | 'beginQuotaRead' | 'recordQuotaRead' | 'getQuota' | 'setQuotaWaits'
  | 'beginDelivery' | 'recordDeliveryCheck' | 'recordDeliveryCheckFailure' | 'completeDelivery' | 'failDelivery' | 'issueRevisionReadTicket'
  | 'listEarlyPrWork' | 'reserveEarlyPr' | 'recordEarlyPr' | 'issueSubmissionCheckTicket' | 'recordSubmissionChecks'
  | 'listTasks' | 'getTask' | 'listWorkspaces' | 'getAttachment' | 'attachVisualization'
  | 'recordIntakeAssessment' | 'beginIntakeAssessment' | 'intakeRuntimeSettings'
> & {
  whoami(): Promise<BoardIdentity>;
};

export interface HttpCoreOptions {
  /** Injectable fetch (tests point it at an in-process Hono `app.request`). */
  fetchImpl?: typeof fetch;
  /** Per-request abort ceiling — a hung board connection must fail, not wedge the caller. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

function errorFrom(status: number, message: string): Error {
  // reverse of packages/web/server/errors.ts
  if (status === 404) return new NotFoundError(message);
  if (status === 409) return new InvalidTransitionError(message);
  if (status === 400) return new ValidationError(message);
  if (status === 422) return new GitError(message);
  return new Error(`board request failed (${status}): ${message}`);
}

export function createHttpCore(baseUrl: string, token: string, opts: HttpCoreOptions = {}): HttpCore {
  const base = baseUrl.replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const throwHttpError = async (res: Response): Promise<never> => {
    let message = String(res.status);
    try {
      const b = (await res.json()) as { message?: string };
      if (b && typeof b.message === 'string') message = b.message;
    } catch { /* non-JSON error body — the status carries it */ }
    throw errorFrom(res.status, message);
  };

  const req = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<unknown> => {
    const init: RequestInit = {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    };
    const res = await fetchImpl(`${base}${path}`, init);
    if (!res.ok) await throwHttpError(res);
    return res.json();
  };

  const enc = encodeURIComponent;
  const executions = new Map<string, string>();
  const fenced = <T extends { executionId?: string | undefined }>(key: string, input: T): T => {
    if (input.executionId !== undefined) return input;
    const executionId = executions.get(key);
    return executionId === undefined ? input : { ...input, executionId };
  };

  return {
    // ── identity ─────────────────────────────────────────────────────────────
    // the startup request advertises this build's capabilities; the board refuses a build lacking one
    whoami: async () => (await req('GET', '/api/agent/whoami', undefined, { [AGENT_CAPABILITIES_HEADER]: AGENT_CAPABILITIES.join(',') })) as BoardIdentity,

    // ── claim / deliver ──────────────────────────────────────────────────────
    claimNextTask: async (o = {}) => {
      const claim = (await req('POST', '/api/agent/claim', o)) as { key?: string; executionId?: string } | null;
      if (claim?.key !== undefined && claim.executionId !== undefined) executions.set(claim.key, claim.executionId);
      return claim as never;
    },
    reserveExecution: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/execution/reserve`, input)) as never,
    reconcileExecutions: async (graceMs) => ((await req('POST', '/api/agent/executions/reconcile', { graceMs })) as { count: number }).count,
    getCurrentExecution: async (key) => (await req('GET', `/api/agent/tasks/${enc(key)}/execution`)) as never,
    getExecution: async (id) => {
      const res = await fetchImpl(`${base}/api/agent/executions/${enc(id)}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) await throwHttpError(res);
      if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) return null;
      const b = (await res.json()) as { id?: unknown; state?: unknown } | null;
      return b && typeof b === 'object' && b.id === id && typeof b.state === 'string' ? (b as never) : null;
    },
    touchExecution: async (id) => ((await req('POST', `/api/agent/executions/${enc(id)}/touch`, {})) as { touched: boolean }).touched,
    submitResult: async (key, input) => {
      const res = await req('POST', `/api/agent/tasks/${enc(key)}/submit`, fenced(key, input));
      executions.delete(key);
      return res as never;
    },
    createTask: async (input) => (await req('POST', '/api/agent/tasks', input)) as never,
    updateTaskAsAgent: async (key, input) => (await req('PATCH', `/api/agent/tasks/${enc(key)}`, input)) as never,
    importTask: async (input) => (await req('POST', '/api/agent/import-task', input)) as never,

    // ── narration / lifecycle ────────────────────────────────────────────────
    reportProgress: async (key, input) => { await req('POST', `/api/agent/tasks/${enc(key)}/progress`, fenced(key, input)); },
    addComment: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/comments`, fenced(key, input))) as never,
    updateStatus: async (key, status, _actor, _actorUserId, note, executionId) => {
      // the server derives the actor from the token — the local-signature actor is ignored on the wire
      const res = await req('POST', `/api/agent/tasks/${enc(key)}/status`, fenced(key, { status, note, ...(executionId !== undefined ? { executionId } : {}) }));
      if (status === 'cancelled') executions.delete(key);
      return res as never;
    },
    restartTaskAsAgent: async (key, reason) => (await req('POST', `/api/agent/tasks/${enc(key)}/restart`, { reason })) as never,
    releaseClaim: async (key, _now, executionId, stale) => {
      const res = await req('POST', `/api/agent/tasks/${enc(key)}/release-claim`, fenced(key, {
        ...(executionId === undefined ? {} : { executionId }),
        ...(stale?.staleBefore !== undefined ? { staleBefore: stale.staleBefore } : {}),
        ...(stale?.agentSessionId !== undefined ? { agentSessionId: stale.agentSessionId } : {}),
      }));
      executions.delete(key);
      return res as never;
    },
    recordQuotaStop: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/quota-stop`, input)) as never,
    reserveRetry: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/retry/reserve`, input)) as never,
    reconcileRetry: async (id, input) => (await req('POST', `/api/agent/retry/${enc(id)}/reconcile`, input)) as never,
    reconcileAbandonedRetryReservations: async (graceMs) => ((await req('POST', '/api/agent/retry/reconcile-abandoned', { graceMs })) as { count: number }).count,
    getRetryBudget: async (key, operation) => (await req('GET', `/api/agent/tasks/${enc(key)}/retry?operation=${enc(operation)}`)) as never,
    recordRetryFailure: async (key, input) => { await req('POST', `/api/agent/tasks/${enc(key)}/retry/record-failure`, input); },
    settleRetry: async (id, input) => ((await req('POST', `/api/agent/retry/${enc(id)}/settle`, input)) as { settled: boolean }).settled,

    // ── task intake supervisor surface ─────────────────────────────────────
    intakeRuntimeSettings: async () => (await req('GET', '/api/agent/intake/settings')) as never,
    recordIntakeAssessment: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/intake/assessment`, input)) as never,
    beginIntakeAssessment: async (key, revision, maxAttempts) => (await req('POST', `/api/agent/tasks/${enc(key)}/intake/begin`, { revision, maxAttempts })) as never,

    // ── transcript / session / metrics ───────────────────────────────────────
    appendTranscript: async (key, input) => { await req('POST', `/api/agent/tasks/${enc(key)}/transcript`, fenced(key, input)); },
    saveTranscript: async (key, input) => { await req('PUT', `/api/agent/tasks/${enc(key)}/transcript`, fenced(key, input)); },
    addTaskMetrics: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/metrics`, fenced(key, input))) as never,
    recordVerification: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/verifications`, input)) as never,
    recordBaseCheck: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/verifications/base`, input)) as never,
    latestVerification: async (key, executionId) =>
      (await req('GET', `/api/agent/tasks/${enc(key)}/verifications/latest?executionId=${enc(executionId)}`)) as never,
    touchAgentSession: async (key) => { await req('POST', `/api/agent/tasks/${enc(key)}/session/touch`, {}); },
    endAgentSession: async (key, executionId) => {
      const path = executionId !== undefined
        ? `/api/agent/tasks/${enc(key)}/executions/${enc(executionId)}/session/end`
        : `/api/agent/tasks/${enc(key)}/session/end`;
      await req('POST', path, {});
    },
    listLiveAgents: async () => (await req('GET', '/api/agent/live-agents')) as never,

    // ── supervisor surface ───────────────────────────────────────────────────
    recordSupervisorHeartbeat: async (input) => { await req('POST', '/api/agent/supervisors/heartbeat', input); },
    resolveAgentPrompt: async (key, workspace) =>
      ((await req('GET', `/api/agent/prompts/${enc(key)}?workspace=${enc(workspace)}`)) as { prompt: string }).prompt,
    resolveGitAuth: async (workspace, scope) => {
      const headers: Record<string, string> = {};
      const taskKey = scope?.taskKey;
      const executionId = scope?.executionId ?? (taskKey ? executions.get(taskKey) : undefined);
      if (taskKey) headers['x-agentfactory-task-key'] = taskKey;
      if (executionId) headers['x-agentfactory-execution-id'] = executionId;
      return (await req('GET', `/api/agent/workspaces/${enc(workspace)}/git-auth`, undefined, headers)) as never;
    },
    beginQuotaRead: async (host) => (await req('POST', '/api/agent/quota/begin', { host })) as never,
    recordQuotaRead: async (input) => (await req('POST', '/api/agent/quota/record', input)) as never,
    getQuota: async () => (await req('GET', '/api/agent/quota')) as never,
    setQuotaWaits: async (input) => { await req('PUT', '/api/agent/quota/waits', input); },
    getEngineSettings: async () => (await req('GET', '/api/agent/engines')) as never,
    getAgentModels: async () => (await req('GET', '/api/agent/agent-models')) as never,
    getAgentModelDefaults: async () => (await req('GET', '/api/agent/agent-models/defaults')) as never,
    reportAgentModelDefaults: async (report) => { await req('POST', '/api/agent/agent-models/defaults', report); },
    getWorkspacePat: async (workspace) =>
      ((await req('GET', `/api/agent/workspaces/${enc(workspace)}/pat`)) as { pat: string | null }).pat,

    // ── delivery (watcher) ───────────────────────────────────────────────────
    beginDelivery: async (key, seed) => (await req('POST', `/api/agent/tasks/${enc(key)}/delivery/begin`, seed)) as never,
    issueRevisionReadTicket: async (key, submissionId) =>
      (await req('POST', `/api/agent/tasks/${enc(key)}/revision/read-ticket`, submissionId !== undefined ? { submissionId } : {})) as never,
    recordDeliveryCheck: async (key, obs) => (await req('POST', `/api/agent/tasks/${enc(key)}/delivery/check`, obs)) as never,
    recordDeliveryCheckFailure: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/delivery/check-failed`, input)) as never,
    completeDelivery: async (key, note, expectedStateChangedAt) => (await req('POST', `/api/agent/tasks/${enc(key)}/delivery/complete`, { note, ...(expectedStateChangedAt !== undefined ? { expectedStateChangedAt } : {}) })) as never,
    failDelivery: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/delivery/fail`, input)) as never,
    listEarlyPrWork: async () => (await req('GET', '/api/agent/early-prs?watch=1')) as never,
    reserveEarlyPr: async (key, submissionId) => (await req('POST', `/api/agent/tasks/${enc(key)}/early-pr/reserve`, { submissionId })) as never,
    recordEarlyPr: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/early-pr/record`, input)) as never,
    issueSubmissionCheckTicket: async (key, submissionId) => (await req('POST', `/api/agent/tasks/${enc(key)}/submission-checks/ticket`, { submissionId })) as never,
    recordSubmissionChecks: async (key, input) => (await req('POST', `/api/agent/tasks/${enc(key)}/submission-checks/record`, input)) as never,

    // spec images ride the claim payload as MCP image blocks — the one binary read.
    // Row metadata comes back in headers; bytes are the body.
    getAttachment: async (id) => {
      const res = await fetchImpl(`${base}/api/attachments/${id}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) await throwHttpError(res);
      return {
        id,
        taskId: Number(res.headers.get('x-attachment-task-id') ?? -1),
        filename: decodeURIComponent(res.headers.get('x-attachment-filename') ?? ''),
        mime: res.headers.get('content-type') ?? 'application/octet-stream',
        bytes: new Uint8Array(await res.arrayBuffer()),
      };
    },

    // The reviewer's auto-generated change visualization: raw text/html body to the existing
    // board route (deliberately not under /api/agent — the op has no actor axis; the route
    // accepts service tokens by design). The second non-JSON call after getAttachment.
    attachVisualization: async (key, input) => {
      const res = await fetchImpl(`${base}/api/tasks/${enc(key)}/visualization`, {
        method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/html', ...((fenced(key, input).executionId) ? { 'x-agentfactory-execution-id': fenced(key, input).executionId } : {}),
        // the depicted revision rides headers, since the body is the raw HTML
        ...(input.revision ? { 'x-agentfactory-submission-id': String(input.revision.submissionId), ...(input.revision.headSha ? { 'x-agentfactory-head-sha': input.revision.headSha } : {}) } : {}) },
        body: input.html,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) await throwHttpError(res);
      const meta = (await res.json()) as { bytes: number; generatedAt: string };
      return { generatedAt: meta.generatedAt, bytes: meta.bytes };
    },

    // ── reads (existing board routes, same guard) ────────────────────────────
    listTasks: async (o = {}) => {
      const q = new URLSearchParams();
      if (o.status) q.set('status', o.status);
      if (o.workspace) q.set('workspace', o.workspace);
      if (o.archived !== undefined) q.set('archived', String(o.archived));
      // an older board ignores it and returns every task; the watcher filters again either way
      if (o.delivery) q.set('delivery', 'true');
      const qs = q.toString();
      return (await req('GET', `/api/tasks${qs ? `?${qs}` : ''}`)) as never;
    },
    getTask: async (key) => (await req('GET', `/api/tasks/${enc(key)}`)) as never,
    listWorkspaces: async () => (await req('GET', '/api/workspaces')) as never,
  };
}
