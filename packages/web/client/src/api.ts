import type { Task, TaskDetail, TaskDetailView, Activity, Status, Stage, Workspace, Attachment, AgentSessionView, SupervisorView, TelemetryEvent, TranscriptResponse, AgentPrompts, EngineSettings, IntakeSettings, FailureTriageFeedbackInput, FailureTriageHistoryPage, AdoSyncSettings, AgentModels, AgentModelsView, ModelProfile, ModelPrices, DisplayCurrency, CiMode, WorkspaceDiagnosis, CredentialHealthView, QuotaView, LookView } from './types.js';
import type { DayUsageFile, LocalUsageBucket, LocalUsageMonthSummary, LocalUsageProjectRow, LocalUsageSettings, UsageNameRule } from '@agentfactory/core';
import type { AnalyticsData, SpendMonth } from './metrics.js';

export type { DayUsageFile, LocalUsageBucket, LocalUsageMonthSummary, LocalUsageProjectRow, LocalUsageSettings, UsageNameRule };
export interface LocalUsageMonth { month: string; days: DayUsageFile[]; missingDays: string[]; hasAnyFiles: boolean; runsKeptFrom?: string | null; summary: LocalUsageMonthSummary }

export interface TaskDiff {
  branch: string; baseRef: string; diff: string; commits: number;
  // AF-148: the commits diffed, and the submission it compares against (absent from older servers)
  headSha?: string | null; baseSha?: string | null; submissionId?: number | null;
}
/** What a decision names: the submission (and head) the human reviewed, and the ids of the cards they saw. */
export interface ApproveRevision { submissionId: number; headSha: string | null; cards?: string[]; }
export interface MetricsReport { model?: string; tokensIn?: number; tokensOut?: number; costUsd?: number; reportedBy?: string; }
export interface WhoAmI { kind: 'user' | 'service' | 'anon'; userId?: number; email?: string; displayName?: string; label?: string; }
export interface AttentionState {
  occurrences: Array<{ id: number; target: string; taskKey: string | null; text: string; resolvedAt: string | null; snoozedUntil: string | null }>;
  outbox: Array<{ id: number; occurrenceId: number; state: string; attempts: number; maxAttempts: number; lastError: string | null }>;
}

// Bearer token for token-mode (remote/phone) deployments — persisted in localStorage and
// sent on every request. Absent in local none-mode, so all of this stays inert there.
const TOKEN_KEY = 'af_token';
let token: string | null = (() => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } })();
export function getToken(): string | null { return token; }
export function setToken(t: string | null): void {
  token = t && t.trim() ? t.trim() : null;
  try { if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY); } catch { /* private mode */ }
}

// The app registers a handler so a 401 (token required / expired) surfaces the sign-in gate.
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void): void { onUnauthorized = fn; }

// EventSource cannot set an Authorization header — carry the token on the query string.
export function eventsUrl(): string { return token ? `/events?access_token=${encodeURIComponent(token)}` : '/events'; }

// Cap every request so a stuck fetch can never hang the UI forever. Browsers cap HTTP/1.1
// at 6 connections per host; the long-lived /events (SSE) stream permanently holds a slot,
// so with several open tabs (or stale SSE sockets left after a server restart) the pool can
// starve — a new fetch is then queued in the browser but never sent. Unbounded, that left
// e.g. the "Creating…" button spinning indefinitely. On timeout we abort and surface an
// actionable error so the form re-enables and the user knows to reload.
export const REQUEST_TIMEOUT_MS = 20_000;

// Shared fetch: applies the auth header + timeout + 401 gate + error-message extraction, and
// returns the ok Response. req() parses it as JSON; callers that want raw text (e.g. the stored
// visualization HTML) read .text() off it.
async function rawFetch(path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = { ...((init?.headers as Record<string, string> | undefined) ?? {}) };
  if (init?.body) headers['content-type'] = 'application/json';
  if (token) headers['authorization'] = `Bearer ${token}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers, signal: ctrl.signal });
  } catch (e) {
    if (ctrl.signal.aborted) throw new Error('Request timed out — the server is unreachable or too many board tabs are open. Reload the page and try again.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401) onUnauthorized?.();
  if (!res.ok) {
    let msg = `${res.status}`, code: string | undefined;
    try { const b = await res.json(); msg = (b as any).message ?? msg; code = (b as any).code; } catch { /* ignore */ }
    throw Object.assign(new Error(msg), { status: res.status, code }); // status lets callers tell 404 from 401, code one refusal from another
  }
  return res;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await rawFetch(path, init);
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}
const body = (b: unknown) => ({ method: 'POST', body: JSON.stringify(b) });

export const attachmentUrl = (id: number) => `/api/attachments/${id}`;

export const api = {
  getAttention: (taskKey?: string) => req<AttentionState>(`/api/attention${taskKey ? `?task=${encodeURIComponent(taskKey)}` : ''}`),
  resolveAttention: (id: number) => req<{ resolved: boolean }>(`/api/attention/${id}/resolve`, body({})),
  snoozeAttention: (id: number, until: string) => req<{ snoozed: boolean }>(`/api/attention/${id}/snooze`, body({ until })),
  listTasks: (opts: { status?: Status; workspace?: string; archived?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (opts.status) q.set('status', opts.status);
    if (opts.workspace) q.set('workspace', opts.workspace);
    if (opts.archived) q.set('archived', 'true');
    const qs = q.toString();
    return req<Task[]>(`/api/tasks${qs ? `?${qs}` : ''}`);
  },
  getTask: (key: string) => req<TaskDetailView>(`/api/tasks/${key}`),
  getIntakeHistory: (key: string) => req<Activity[]>(`/api/tasks/${key}/intake/history`),
  getIntakeSettings: () => req<IntakeSettings>('/api/intake/settings'),
  setIntakeSettings: (settings: IntakeSettings) => req<IntakeSettings>('/api/intake/settings', { method: 'PUT', body: JSON.stringify(settings) }),
  /** `at: 'submission'` diffs the exact submitted revision (reproducible after a later push). */
  getDiff: (key: string, at?: 'submission') => req<TaskDiff>(`/api/tasks/${key}/diff${at ? `?at=${at}` : ''}`),
  getTranscript: (key: string) => req<TranscriptResponse>(`/api/tasks/${key}/transcript`),
  // raw HTML, not JSON — rendered into a sandboxed iframe (srcDoc) by VisualizationModal
  getVisualizationHtml: (key: string) => rawFetch(`/api/tasks/${key}/visualization`).then((r) => r.text()),
  getAnalytics: () => req<AnalyticsData>('/api/analytics'),
  getSpend: (month: string, workspace?: string) => {
    const q = new URLSearchParams({ month });
    if (workspace) q.set('workspace', workspace);
    return req<SpendMonth>(`/api/analytics/spend?${q.toString()}`);
  },
  getLocalUsageSettings: () => req<LocalUsageSettings>('/api/local-usage/settings'),
  setLocalUsageSettings: (settings: LocalUsageSettings) => req<LocalUsageSettings>('/api/local-usage/settings', { method: 'PUT', body: JSON.stringify(settings) }),
  getLocalUsage: (month: string) => req<LocalUsageMonth>(`/api/local-usage?month=${encodeURIComponent(month)}`),
  whoami: () => req<WhoAmI>('/auth/whoami'),
  // the version of the build the board runs (not the change signal the event stream carries)
  getBuild: () => req<{ version: string }>('/api/build'),
  listAgents: () => req<AgentSessionView[]>('/api/agents'),
  listSupervisors: () => req<SupervisorView[]>('/api/supervisors'),
  listTelemetry: (opts: { limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.limit) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return req<TelemetryEvent[]>(`/api/telemetry${qs ? `?${qs}` : ''}`);
  },
  addAttachment: (key: string, b: { filename: string; mime: string; dataBase64: string }) =>
    req<Attachment>(`/api/tasks/${key}/attachments`, body(b)),
  fetchAttachmentBlob: (id: number) => rawFetch(attachmentUrl(id)).then((r) => r.blob()),
  deleteAttachment: (id: number) => req<void>(`/api/attachments/${id}`, { method: 'DELETE' }),
  postMetrics: (key: string, b: MetricsReport) => req<TaskDetail>(`/api/tasks/${key}/metrics`, body(b)),
  createTask: (b: { title: string; spec: string; acceptanceCriteria?: string; stage?: Stage; workspace?: string; targetHost?: string | null }) => req<Task>('/api/tasks', body(b)),
  listWorkspaces: () => req<Workspace[]>('/api/workspaces'),
  createWorkspace: (b: { name: string; repoPath: string }) => req<Workspace>('/api/workspaces', body(b)),
  addPrFeedback: (key: string, b: { feedback: string; author?: string; url?: string }) => req<TaskDetail>(`/api/tasks/${key}/pr-feedback`, body(b)),
  applyFeedback: (key: string) => req<TaskDetail>(`/api/tasks/${key}/apply-feedback`, { method: 'POST' }),
  getAgentPrompts: () => req<AgentPrompts>('/api/agent-prompts'),
  setAgentPrompts: (b: Record<string, string>) => req<AgentPrompts>('/api/agent-prompts', { method: 'PUT', body: JSON.stringify(b) }),
  getEngineSettings: () => req<EngineSettings>('/api/engines'),
  setEngineSettings: (b: Partial<EngineSettings>) => req<EngineSettings>('/api/engines', { method: 'PUT', body: JSON.stringify(b) }),
  getAgentModels: () => req<AgentModelsView>('/api/agent-models'),
  // always the WHOLE document (global + every workspace's overrides): a save replaces it
  setAgentModels: (doc: AgentModels) => req<AgentModelsView>('/api/agent-models', { method: 'PUT', body: JSON.stringify(doc) }),
  getQuota: () => req<QuotaView>('/api/quota'),
  setQuotaAlertAt: (alertAt: [number, number]) => req<{ alertAt: [number, number] }>('/api/quota/alerts', { method: 'PUT', body: JSON.stringify({ alertAt }) }),
  setQuotaFallbacks: (workspace: string, fallbacks: ModelProfile[]) => req<{ fallbacks: Record<string, ModelProfile[]> }>('/api/quota/fallbacks', { method: 'PUT', body: JSON.stringify({ workspace, fallbacks }) }),
  getModelPrices: () => req<{ prices: ModelPrices }>('/api/model-prices'),
  // the WHOLE table: a save replaces it
  setModelPrices: (prices: ModelPrices) => req<{ prices: ModelPrices }>('/api/model-prices', { method: 'PUT', body: JSON.stringify(prices) }),
  estimatePastCosts: () => req<{ rows: number; usd: number }>('/api/model-prices/estimate-past', { method: 'POST' }),
  getDisplayCurrency: () => req<DisplayCurrency>('/api/display-currency'),
  setDisplayCurrency: (b: DisplayCurrency) => req<DisplayCurrency>('/api/display-currency', { method: 'PUT', body: JSON.stringify(b) }),
  updateWorkspace: (name: string, b: {
    repoPath?: string; policy?: string | null; verifyCommand?: string | null; pat?: string | null; promptOverrides?: Record<string, string>; adoSync?: AdoSyncSettings | null;
    baseBranch?: string | null; requiredChecks?: string[] | null; ciMode?: CiMode | null; createPullRequests?: boolean | null; publishVerificationStatus?: boolean | null; draftAtReview?: boolean | null; verifyMerge?: boolean | null;
    targetHost?: string | null; baseInstallCommand?: string | null;
  }) =>
    req<Workspace>(`/api/workspaces/${name}`, { method: 'PATCH', body: JSON.stringify(b) }),
  // read-only setup diagnosis (human-only); never carries the PAT, only whether one is set
  diagnoseWorkspace: (name: string) => req<WorkspaceDiagnosis>(`/api/workspaces/${name}/diagnose`),
  getCredentialHealth: () => req<CredentialHealthView[]>('/api/credential-health'),
  checkCredential: (name: string) =>
    req<{ credential: CredentialHealthView | null }>(`/api/workspaces/${encodeURIComponent(name)}/credential-check`, { method: 'POST' }),
  updateTask: (key: string, b: { title?: string; spec?: string; acceptanceCriteria?: string; workspace?: string; stakeholderSummary?: string | null; targetHost?: string | null }) => req<Task>(`/api/tasks/${key}`, { method: 'PATCH', body: JSON.stringify(b) }),
  addTaskDependency: (dependentKey: string, dependencyKey: string) =>
    req<TaskDetail>(`/api/tasks/${encodeURIComponent(dependentKey)}/dependencies/${encodeURIComponent(dependencyKey)}`, { method: 'PUT' }),
  removeTaskDependency: (dependentKey: string, dependencyKey: string) =>
    req<TaskDetail>(`/api/tasks/${encodeURIComponent(dependentKey)}/dependencies/${encodeURIComponent(dependencyKey)}`, { method: 'DELETE' }),
  deleteTask: (key: string) => req<void>(`/api/tasks/${key}`, { method: 'DELETE' }),
  addComment: (key: string, commentBody: string) => req<Activity>(`/api/tasks/${key}/comment`, body({ body: commentBody })),
  // `revision` names the reviewed submission when the move closes a review (core refuses a replaced one)
  setStatus: (key: string, status: Status, note?: string, intake?: { expectedRevision?: string; reason?: string }, revision?: ApproveRevision) =>
    req<TaskDetail>(`/api/tasks/${key}/status`, body({ status, note, ...(intake ?? {}), ...(revision ?? {}) })),
  reassign: (key: string, agentSessionId: number) => req<TaskDetail>(`/api/tasks/${key}/reassign`, body({ agentSessionId })),
  overrideIntake: (key: string, expectedRevision: string, reason?: string) => req<TaskDetail>(`/api/tasks/${key}/intake/override`, body({ expectedRevision, ...(reason ? { reason } : {}) })),
  // Advisory failure triage: exact source note by activity id, cursor-paginated history, human feedback.
  getFailureTriageSource: (key: string, activityId: number) => req<Activity>(`/api/tasks/${key}/failure-triage/source/${activityId}`),
  getFailureTriageHistory: (key: string, beforeId?: number) => req<FailureTriageHistoryPage>(`/api/tasks/${key}/failure-triage/history${beforeId ? `?beforeId=${beforeId}` : ''}`),
  recordFailureTriageFeedback: (key: string, input: FailureTriageFeedbackInput) => req<TaskDetail>(`/api/tasks/${key}/failure-triage/feedback`, body(input)),
  archive: (key: string) => req<TaskDetail>(`/api/tasks/${key}/archive`, body({})),
  unarchive: (key: string) => req<TaskDetail>(`/api/tasks/${key}/unarchive`, body({})),
  archiveDone: (b: { workspace?: string } = {}) => req<{ archived: number }>('/api/tasks/archive-done', body(b)),
  restart: (key: string) => req<TaskDetail>(`/api/tasks/${key}/restart`, body({})),
  // reason: required by the server when approving over must-fix issues or open decisions
  approve: (key: string, reason?: string, revision?: ApproveRevision) =>
    req<TaskDetail>(`/api/tasks/${key}/approve`, body({ ...(reason ? { reason } : {}), ...(revision ?? {}) })),
  // deliberate human close for a stale implementation review (e.g. PR merged externally)
  markDone: (key: string, reason: string, prUrl?: string, revision?: ApproveRevision) =>
    req<TaskDetail>(`/api/tasks/${key}/mark-done`, body({ reason, ...(prUrl ? { prUrl } : {}), ...(revision ?? {}) })),
  markPrReviewed: (key: string, review: string) => req<TaskDetail>(`/api/tasks/${key}/pr-reviewed`, body({ review })),
  // answer a blocked task's question: a decision/v1 option id and/or free text; re-queues it
  answerBlock: (key: string, b: { optionId?: string; answer?: string }) => req<TaskDetail>(`/api/tasks/${key}/answer`, body(b)),
  requestChanges: (key: string, feedback: string, revision?: ApproveRevision) => req<TaskDetail>(`/api/tasks/${key}/request-changes`, body({ feedback, ...(revision ?? {}) })),
  getLook: (key: string) => req<LookView>(`/api/tasks/${key}/look`),
};
