import type { DB } from '../db.js';
import type { Task, TaskDetail, Status, Stage, TaskKind, UpdateTaskInput, AiReviewSummary, FailureSummary, IntakeQueueGate, IntakeSummary, Activity, FailureTriageFeedback, FailureTriageSummary, SubmissionSummary, BlockSummary, HostHold } from '../types.js';
import { parseBlockNote } from '../decision.js';
import { RECENT_ACTIVITY_LIMIT } from '../types.js';
import { recentActivity, activitySteps, criteriaClaimsFor, verifyReportsFor, latestAiReviewComments, latestFailureNotePairs, latestResultIds, latestRestartMarkerIds, intakeMarkerActivities, intakeMarkerActivitiesByTaskIds, failureTriageFeedbackActivities, listActivityMarkers, type ActivityMarkerBatch, type FailureNoteRow } from './activity.js';
import { linksFor } from './links.js';
import { RESERVED_BY_OTHER_SQL, reservedByOtherParams, authorModelsForTask, quotaSwitchByTaskIds } from './execution.js';
import { attachmentsMeta } from './attachments.js';
import { visualizationMetaFor } from './visualizations.js';
import { baseMarks, verificationsFor } from './verifications.js';
import { verificationEvidence } from '../verificationEvidence.js';
import { latestSubmissionFor, latestSubmissionsByTaskIds, submissionsByIds, reviewBindingFromRows, toSubmissionSummary, type DocContent, type SubmissionRow } from './submissions.js';
import { deriveTaskMetrics } from '../metrics.js';
import { parseAiReviewComment, summarizeAiReview } from '../aiReview.js';
import { buildReviewBrief } from '../reviewBrief.js';
import { parseFailureComment, summarizeFailure, type ParsedFailure } from '../failure.js';
import { classifyFailureNote, parseFailureTriageFeedbackComment, summarizeFailureTriage } from '../failureTriage.js';
import { deliveryByTaskIds } from './delivery.js';
import { tokenAggregateFor, tokenBreakdownFor, costByTaskIds, costByModelFor, costByRoleFor, metricAttributionRowsFor } from './metrics.js';
import { sessionWindowsFor } from './agentSessions.js';
import { attributeActivities } from '../activityAttribution.js';
import { failingCredentialWorkspaces } from '../credentialHealth.js';
import { listSupervisors } from '../ops/supervisorHeartbeat.js';
import { nowIso } from '../time.js';
import { dependenciesFor, dependentsFor } from './taskDependencies.js';
import { getKv } from './kv.js';
import { normalizeIntakeSettings, intakeEnabledFor } from '../intakeSettings.js';
import { evaluateIntakePolicy, intakeOverrideRevision, intakeQueueGate, intakeRevision, parseIntakeComment, SKIP_SPEC_NOTE_PREFIX } from '../intake.js';

export interface TaskRow {
  id: number; key: string; title: string; spec: string; acceptance_criteria: string;
  status: Status; stage: Stage; kind: TaskKind; result_summary: string | null; stakeholder_summary: string | null; seq: number; created_at: string; updated_at: string;
  workspace_id: number; workspace_name: string; workspace_repo_path: string;
  workspace_policy: string | null; workspace_verify_command: string | null; workspace_base_install_command: string | null;
  claimed_by: string | null; claimed_at: string | null; branch: string | null; plan: string | null;
  target_host: string | null; workspace_target_host: string | null; // worker host: the task's own, its workspace's default (#43)
  archived_at: string | null;
  original_spec: string | null; original_acceptance_criteria: string | null;
  unmet_dependency_count: number;
}

// every Task/TaskDetail payload carries the workspace slug (and repoPath + discipline on detail),
// so all task SELECTs go through this JOIN
const SELECT_TASK =
  `SELECT task.*, w.name AS workspace_name, w.repo_path AS workspace_repo_path,
          w.policy AS workspace_policy, w.verify_command AS workspace_verify_command, w.base_install_command AS workspace_base_install_command, w.target_host AS workspace_target_host,
          (SELECT COUNT(*)
           FROM task_dependency dependency
           JOIN task prerequisite ON prerequisite.id = dependency.depends_on_task_id
           WHERE dependency.task_id = task.id AND prerequisite.status != 'done') AS unmet_dependency_count
   FROM task JOIN workspace w ON w.id = task.workspace_id`;

// Lightweight projection for listRows(): skips original_spec / original_acceptance_criteria and
// workspace policy/verify_command which are detail-only columns.
const SELECT_TASK_LIST =
  `SELECT task.id, task.key, task.title, task.spec, task.acceptance_criteria,
          task.status, task.stage, task.kind, task.result_summary, task.stakeholder_summary,
          task.seq, task.created_at, task.updated_at, task.workspace_id,
          task.claimed_by, task.claimed_at, task.branch, task.plan,
          task.target_host, task.archived_at,
          NULL AS original_spec, NULL AS original_acceptance_criteria,
          w.name AS workspace_name, w.repo_path AS workspace_repo_path,
          NULL AS workspace_policy, NULL AS workspace_verify_command, NULL AS workspace_base_install_command, w.target_host AS workspace_target_host,
          (SELECT COUNT(*)
           FROM task_dependency dependency
           JOIN task prerequisite ON prerequisite.id = dependency.depends_on_task_id
           WHERE dependency.task_id = task.id AND prerequisite.status != 'done') AS unmet_dependency_count
   FROM task JOIN workspace w ON w.id = task.workspace_id`;

// aiReview + failure are derived (latest ai-review / failure comment) and layered on by the
// DB-aware paths below; toTask itself is pure and defaults both to null.
export function toTask(r: TaskRow): Task {
  return {
    id: r.id, key: r.key, title: r.title, spec: r.spec, acceptanceCriteria: r.acceptance_criteria,
    status: r.status, stage: r.stage, kind: r.kind, resultSummary: r.result_summary, stakeholderSummary: r.stakeholder_summary, seq: r.seq, workspace: r.workspace_name,
    unmetDependencyCount: r.unmet_dependency_count,
    claimedBy: r.claimed_by, claimedAt: r.claimed_at, archivedAt: r.archived_at, aiReview: null, reviewBrief: null, failure: null, failureTriage: null, delivery: null, intake: null,
    targetHost: r.target_host ?? null, workerHost: workerHostOf(r),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** The host a task's workers must run on: its own target, else its workspace's default; null = any. */
export function workerHostOf(r: Pick<TaskRow, 'target_host' | 'workspace_target_host'>): string | null {
  return r.target_host ?? r.workspace_target_host ?? null;
}

/** Host names compare case-insensitively (Windows reports them upper case). A missing host matches nothing. */
export function sameHost(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

/** Queued tasks whose workers must run on a host other than `host` — unclaimable from here. */
export function hostHeldTaskIds(db: DB, host: string | null | undefined, workspaceId?: number): number[] {
  const rows = (workspaceId === undefined
    ? db.prepare(`${SELECT_TASK} WHERE task.status = 'queued' AND task.archived_at IS NULL AND COALESCE(task.target_host, w.target_host) IS NOT NULL`).all()
    : db.prepare(`${SELECT_TASK} WHERE task.status = 'queued' AND task.archived_at IS NULL AND COALESCE(task.target_host, w.target_host) IS NOT NULL AND task.workspace_id = ?`).all(workspaceId)
  ) as unknown as TaskRow[];
  return rows.filter((r) => !sameHost(workerHostOf(r), host)).map((r) => r.id);
}

/**
 * For queued tasks bound to a worker host: whether a healthy dispatcher on that host serves the
 * task's workspace (one that reports no workspace list serves them all). Not ready = it waits.
 */
export function hostHoldsByRows(db: DB, rows: TaskRow[]): Map<number, HostHold> {
  const out = new Map<number, HostHold>();
  const bound = rows.filter((r) => r.status === 'queued' && workerHostOf(r) !== null);
  if (bound.length === 0) return out;
  const dispatchers = listSupervisors(db).filter((s) => s.kind === 'dispatcher' && s.healthy);
  for (const r of bound) {
    const host = workerHostOf(r)!;
    const ready = dispatchers.some((s) => sameHost(s.host, host) && (s.workspaces.length === 0 || s.workspaces.includes(r.workspace_name)));
    out.set(r.id, { host, ready });
  }
  return out;
}

function storedIntakeSettings(db: DB): ReturnType<typeof normalizeIntakeSettings> {
  const raw = getKv(db, 'intake_settings');
  if (!raw) return normalizeIntakeSettings(null);
  try { return normalizeIntakeSettings(JSON.parse(raw) as unknown); } catch { return normalizeIntakeSettings(null); }
}

function intakeSummaryFromActivities(r: TaskRow, activities: ReturnType<typeof intakeMarkerActivities>, settings: ReturnType<typeof normalizeIntakeSettings>): IntakeSummary | null {
  if (!intakeEnabledFor(settings, r.workspace_name)) return null;
  const revision = intakeRevision({ title: r.title, spec: r.spec, acceptanceCriteria: r.acceptance_criteria, stage: r.stage, plan: r.plan });
  const parsed = activities
    .filter((a) => a.body.trimStart().toLowerCase().startsWith('intake/v1'))
    .map((a) => ({ activity: a, assessment: parseIntakeComment(a.body) }))
    .filter((x): x is { activity: (typeof activities)[number]; assessment: NonNullable<ReturnType<typeof parseIntakeComment>> } => x.assessment !== null);
  const current = parsed.find((x) => x.assessment.sourceRevision === revision);
  const selected = current ?? parsed[0];
  if (!selected) return null;
  const state = current ? (current.assessment.status === 'unavailable' ? 'unavailable' : 'current') : 'stale';
  const policy = state === 'current' ? evaluateIntakePolicy(selected.assessment, r.stage, settings) : null;
  const overridden = activities
    .filter((a) => a.body.trimStart().toLowerCase().startsWith('intake-override/v1'))
    .some((a) => intakeOverrideRevision(a.body) === selected.assessment.sourceRevision);
  return { state, assessment: selected.assessment, policy, overridden };
}

export function intakeForTask(db: DB, r: TaskRow): IntakeSummary | null {
  return intakeSummaryFromActivities(r, intakeMarkerActivities(db, r.id), storedIntakeSettings(db));
}

/** What queueing this task needs from Task Intelligence — only backlog/cancelled code tasks can be queued by a person. */
function queueGateFor(r: TaskRow, intake: IntakeSummary | null, settings: ReturnType<typeof normalizeIntakeSettings>): IntakeQueueGate | null {
  if (r.kind !== 'code' || (r.status !== 'backlog' && r.status !== 'cancelled')) return null;
  return intakeQueueGate(intake, settings, r.workspace_name);
}

/** Backlog tasks whose last status change was `queued -> backlog` (parked by a person). */
export function parkedTaskIds(db: DB, rows: ReadonlyArray<{ id: number; status: Status }>): Set<number> {
  const ids = rows.filter((r) => r.status === 'backlog').map((r) => r.id);
  if (ids.length === 0) return new Set();
  const found = db.prepare(
    `SELECT a.task_id AS id FROM activity a
     JOIN (SELECT task_id, MAX(id) AS mid FROM activity
           WHERE type = 'status_change' AND task_id IN (SELECT value FROM json_each(?))
           GROUP BY task_id) l ON l.mid = a.id
     WHERE a.from_status = 'queued' AND a.to_status = 'backlog'`,
  ).all(JSON.stringify(ids)) as Array<{ id: number }>;
  return new Set(found.map((r) => r.id));
}

export function intakeByTaskIds(db: DB, rows: TaskRow[]): Map<number, IntakeSummary | null> {
  const out = new Map<number, IntakeSummary | null>();
  if (rows.length === 0) return out;
  const settings = storedIntakeSettings(db);
  const histories = intakeMarkerActivitiesByTaskIds(db, rows.map((r) => r.id));
  for (const r of rows) out.set(r.id, intakeSummaryFromActivities(r, histories.get(r.id) ?? [], settings));
  return out;
}

/** The latest move into `queued` per task — where an intake pending hold starts — and its note. */
function latestQueuedByTaskIds(db: DB, ids: number[]): Map<number, { at: string; body: string }> {
  const out = new Map<number, { at: string; body: string }>();
  if (ids.length === 0) return out;
  const rows = db.prepare(
    `SELECT task_id, created_at AS at, body FROM activity
     WHERE type = 'status_change' AND to_status = 'queued' AND task_id IN (${ids.map(() => '?').join(',')})
     ORDER BY created_at, id`,
  ).all(...ids) as Array<{ task_id: number; at: string; body: string }>;
  for (const r of rows) out.set(r.task_id, { at: r.at, body: r.body }); // ascending: the last one wins
  return out;
}

/**
 * Intake pending hold, without the verdict gate: queued implementation work in an
 * intake-enabled workspace waits for an assessment of its
 * CURRENT revision (so a spec written by the description stage is assessed before anyone builds
 * it), for at most `maxHoldMinutes` after it was queued, then fails open. A current or unavailable
 * assessment releases it; the verdict itself stays advisory. A send-back or bounce re-queue keeps
 * an unchanged revision — still `current` — so it is never re-held.
 *
 * With `skipSpec` on, queued spec-stage work waits the same way, so intake decides whether to skip
 * the spec before a worker starts writing one. A task intake just moved to implementation (its
 * latest queue entry is the skip note) is not held again: that assessment was its intake review.
 */
export function intakeHoldFor(
  r: TaskRow, intake: IntakeSummary | null, settings: ReturnType<typeof normalizeIntakeSettings>, queued: { at: string; body: string } | undefined, now: string,
): { until: string } | null {
  if (r.status !== 'queued' || !holdsStage(r.stage, settings) || r.kind === 'pr-review' || r.archived_at !== null) return null;
  if (!intakeEnabledFor(settings, r.workspace_name) || queued === undefined) return null;
  if (intake !== null && intake.state !== 'stale') return null;
  if (r.stage === 'implementation' && queued.body.startsWith(SKIP_SPEC_NOTE_PREFIX)) return null;
  const until = Date.parse(queued.at) + settings.maxHoldMinutes * 60_000;
  return until > Date.parse(now) ? { until: new Date(until).toISOString() } : null;
}

function intakeHoldsByRows(db: DB, rows: TaskRow[], intakes: Map<number, IntakeSummary | null>, now: string): Map<number, { until: string } | null> {
  const out = new Map<number, { until: string } | null>();
  const settings = storedIntakeSettings(db);
  const candidates = rows.filter((r) => r.status === 'queued' && holdsStage(r.stage, settings) && intakeEnabledFor(settings, r.workspace_name));
  const queued = latestQueuedByTaskIds(db, candidates.map((r) => r.id));
  for (const r of candidates) out.set(r.id, intakeHoldFor(r, intakes.get(r.id) ?? null, settings, queued.get(r.id), now));
  return out;
}

/** Ids of the queued tasks an intake pending hold keeps unclaimable right now (claim-gate input). */
export function intakeHeldTaskIds(db: DB, now: string = nowIso(), workspaceId?: number): number[] {
  if (!intakeEnabledAnywhere(storedIntakeSettings(db))) return [];
  const rows = (workspaceId === undefined
    ? db.prepare(`${SELECT_TASK} WHERE task.status = 'queued' AND task.stage IN ('implementation', 'description') AND task.archived_at IS NULL`).all()
    : db.prepare(`${SELECT_TASK} WHERE task.status = 'queued' AND task.stage IN ('implementation', 'description') AND task.archived_at IS NULL AND task.workspace_id = ?`).all(workspaceId)
  ) as unknown as TaskRow[];
  const holds = intakeHoldsByRows(db, rows, intakeByTaskIds(db, rows), now);
  return rows.filter((r) => holds.get(r.id)).map((r) => r.id);
}

/** Queued implementation work in workspaces whose git credential is failing: it would only fail at
 *  fetch/push and block, so it stays unclaimed until a credential check passes again. */
export function credentialHeldTaskIds(db: DB, workspaceId?: number): number[] {
  const failing = failingCredentialWorkspaces(db);
  if (failing.size === 0) return [];
  const rows = (workspaceId === undefined
    ? db.prepare(`${SELECT_TASK} WHERE task.status = 'queued' AND task.stage = 'implementation' AND task.archived_at IS NULL`).all()
    : db.prepare(`${SELECT_TASK} WHERE task.status = 'queued' AND task.stage = 'implementation' AND task.archived_at IS NULL AND task.workspace_id = ?`).all(workspaceId)
  ) as unknown as TaskRow[];
  return rows.filter((r) => failing.has(r.workspace_name)).map((r) => r.id);
}

/** Stages a pending hold applies to: implementation always, the spec stage while skip-spec is on. */
const holdsStage = (stage: Stage, settings: ReturnType<typeof normalizeIntakeSettings>): boolean =>
  stage === 'implementation' || (stage === 'description' && settings.skipSpec);

const intakeEnabledAnywhere = (settings: ReturnType<typeof normalizeIntakeSettings>): boolean =>
  settings.mode !== 'off' && settings.workspaces.length > 0;

/**
 * The current failure event of a task: its latest `failure/v1` note (identity = activity id),
 * the parsed fields, the derived FailureSummary, and the note before it (the failure-triage
 * evidence rule's input). One shared selection feeds both Task.failure and Task.failureTriage.
 */
interface CurrentFailureEvent {
  note: FailureNoteRow; parsed: ParsedFailure; summary: FailureSummary;
  previous: FailureNoteRow | null; previousInEpisode: boolean;
}

/**
 * Current failure per task id, derived from the latest `failure/v1` comment and whether later
 * progress supersedes it (a successful submission clears the failure). A malformed latest marker
 * yields no failure — it is not skipped past to an older one. Mirrors aiReviewByTaskIds.
 */
function currentFailureEvents(db: DB, ids: number[], markers?: ActivityMarkerBatch): Map<number, CurrentFailureEvent> {
  const out = new Map<number, CurrentFailureEvent>();
  if (ids.length === 0) return out;
  const pairs = markers ? markers.failurePairs : latestFailureNotePairs(db, ids);
  if (pairs.size === 0) return out;
  const keys = [...pairs.keys()];
  // A failure is cleared by later *progress*: a new result (a worker crash superseded by a
  // successful submission), a new ai-review comment (a reviewer crash superseded by a
  // successful re-review), OR an operator restart/v1 marker (a skip-listed task restarted from
  // the board). Take the max id of any as the supersede marker.
  const results = latestResultIds(db, keys);
  const reviews = markers ? markers.latestAiReview : latestAiReviewComments(db, keys);
  const restarts = markers ? markers.latestRestartId : latestRestartMarkerIds(db, keys);
  for (const [taskId, { latest, previous }] of pairs) {
    const parsed = parseFailureComment(latest.body);
    if (!parsed) continue;
    const progressId = Math.max(results.get(taskId) ?? 0, reviews.get(taskId)?.id ?? 0, restarts.get(taskId) ?? 0);
    const summary = summarizeFailure(parsed, latest.createdAt, progressId > latest.id);
    if (!summary) continue;
    // the latest note is current ⇒ progressId < latest.id, so "no progress between previous and
    // latest" is exactly "previous is newer than the last progress"
    out.set(taskId, { note: latest, parsed, summary, previous, previousInEpisode: previous !== null && previous.id > progressId });
  }
  return out;
}

/** A parsed `failure-triage-feedback/v1` activity, or null when malformed (inert). */
export function feedbackFromActivity(a: Activity): FailureTriageFeedback | null {
  const record = parseFailureTriageFeedbackComment(a.body);
  if (!record) return null;
  return { ...record, activityId: a.id, actorUserId: a.actorUserId, actorName: a.actorName, actorDelegate: a.actorDelegate, at: a.createdAt };
}

/**
 * Failure triage per task: only for tasks with a current failure that are neither
 * archived nor finished (done or cancelled). Two batched reads beyond the failure selection — the feedback markers — and
 * the rules run in-process.
 */
function failureTriageFromEvents(db: DB, rows: TaskRow[], events: Map<number, CurrentFailureEvent>): Map<number, FailureTriageSummary> {
  const out = new Map<number, FailureTriageSummary>();
  const eligible = rows.filter((r) => r.archived_at === null && r.status !== 'done' && r.status !== 'cancelled' && events.has(r.id));
  if (eligible.length === 0) return out;
  const feedback = failureTriageFeedbackActivities(db, eligible.map((r) => r.id));
  for (const r of eligible) {
    const event = events.get(r.id)!;
    const classification = classifyFailureNote(event.note, event.parsed, event.previous, event.previousInEpisode);
    const human = (feedback.get(r.id) ?? [])
      .map(feedbackFromActivity)
      .find((f): f is FailureTriageFeedback => f !== null && f.sourceActivityId === event.note.id) ?? null;
    out.set(r.id, summarizeFailureTriage(event.note.id, classification, human));
  }
  return out;
}

function failureAndTriage(db: DB, rows: TaskRow[], markers?: ActivityMarkerBatch): { failures: Map<number, FailureSummary>; triage: Map<number, FailureTriageSummary> } {
  const events = currentFailureEvents(db, rows.map((r) => r.id), markers);
  const failures = new Map([...events].map(([taskId, event]) => [taskId, event.summary]));
  return { failures, triage: failureTriageFromEvents(db, rows, events) };
}

/**
 * Latest ai-review verdict per task id, derived from the latest `ai-review/v1` comment
 * and whether a result supersedes it (pending). Malformed marker comments are skipped —
 * they degrade to plain comments and carry no chip.
 */
function aiReviewByTaskIds(
  db: DB,
  rows: ReadonlyArray<DocContent & { id: number; stage: Stage; status: Status }>,
  preloadedLatest?: Map<string, SubmissionRow>,
  markers?: ActivityMarkerBatch,
): Map<number, AiReviewSummary> {
  const out = new Map<number, AiReviewSummary>();
  if (rows.length === 0) return out;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const comments = markers ? markers.latestAiReview : latestAiReviewComments(db, rows.map((r) => r.id));
  if (comments.size === 0) return out;
  const reviewedIds = [...comments.keys()];
  const results = latestResultIds(db, reviewedIds);
  const parsedEntries: Array<{ taskId: number; reviewId: number; parsed: NonNullable<ReturnType<typeof parseAiReviewComment>> }> = [];
  const referencedSubIds: number[] = [];
  for (const [taskId, { id: reviewId, body }] of comments) {
    const parsed = parseAiReviewComment(body);
    if (!parsed) continue;
    parsedEntries.push({ taskId, reviewId, parsed });
    if (parsed.revision) referencedSubIds.push(parsed.revision.submissionId);
  }
  if (parsedEntries.length === 0) return out;
  const subsById = submissionsByIds(db, referencedSubIds);
  const latestByTaskStage = preloadedLatest ?? latestSubmissionsByTaskIds(db, parsedEntries.map((e) => e.taskId));
  for (const { taskId, reviewId, parsed } of parsedEntries) {
    const task = byId.get(taskId);
    if (!task) continue;
    const resultId = results.get(taskId);
    const superseded = resultId !== undefined && resultId > reviewId;
    const latestForStage = latestByTaskStage.get(`${taskId}:${task.stage}`);
    const binding = parsed.revision
      ? reviewBindingFromRows(task, parsed.revision, subsById.get(parsed.revision.submissionId), latestForStage)
      : 'legacy';
    let summary = summarizeAiReview(parsed, superseded, binding, reviewId);
    // An unbound green review cannot prove a tracked submission (it may predate a push the board
    // observes only later), so it reads pending until the reviewer posts a bound one. Unbound
    // findings keep their verdict — they still gate approval. A done task keeps its recorded
    // verdict, and tasks with no tracked submission keep the historical legacy reading.
    if (summary?.verdict === 'clean' && binding === 'legacy' && task.status !== 'done' && latestForStage !== undefined)
      summary = summarizeAiReview(parsed, true, binding, reviewId);
    if (summary) out.set(taskId, summary);
  }
  return out;
}

function reviewedTaskFor(db: DB, taskId: number): DocContent & { stage: Stage; status: Status } {
  return db.prepare('SELECT spec, acceptance_criteria, plan, stage, status FROM task WHERE id = ?').get(taskId) as unknown as DocContent & { stage: Stage; status: Status };
}

/** The current stage's latest submission, with its freshness (migration #30); null when none. */
export function submissionFor(db: DB, r: TaskRow): SubmissionSummary | null {
  const s = latestSubmissionFor(db, r.id, r.stage);
  return s ? toSubmissionSummary(s, r) : null;
}

/** Current failure for one task (or null). */
export function failureFor(db: DB, taskId: number): FailureSummary | null {
  return currentFailureEvents(db, [taskId]).get(taskId)?.summary ?? null;
}

/** Latest ai-review verdict for one task (or null). Used by the approve path. */
export function aiReviewFor(db: DB, taskId: number): AiReviewSummary | null {
  const task = reviewedTaskFor(db, taskId);
  return task ? (aiReviewByTaskIds(db, [{ ...task, id: taskId }]).get(taskId) ?? null) : null;
}

export function toDetail(db: DB, r: TaskRow): TaskDetail {
  const viz = visualizationMetaFor(db, r.id);
  const { failures, triage } = failureAndTriage(db, [r]);
  const aiReview = aiReviewByTaskIds(db, [r]).get(r.id) ?? null;
  const intake = intakeForTask(db, r);
  const delivery = deliveryByTaskIds(db, [r.id]).get(r.id) ?? null;
  const submission = submissionFor(db, r);
  const steps = activitySteps(db, r.id);
  const activity = attributeActivities({
    activities: recentActivity(db, r.id, RECENT_ACTIVITY_LIMIT),
    allSteps: steps,
    currentStage: r.stage,
    sessions: sessionWindowsFor(db, r.id),
    metrics: metricAttributionRowsFor(db, r.id),
  });
  return {
    ...toTask(r),
    aiReview,
    reviewBrief: buildReviewBrief(aiReview, r.acceptance_criteria, r.stage),
    failure: failures.get(r.id) ?? null,
    failureTriage: triage.get(r.id) ?? null,
    delivery,
    intake,
    block: blockByRows(db, [r]).get(r.id) ?? null,
    queueGate: queueGateFor(r, intake, storedIntakeSettings(db)),
    parked: parkedTaskIds(db, [r]).has(r.id),
    intakeHold: intakeHoldsByRows(db, [r], new Map([[r.id, intake]]), nowIso()).get(r.id) ?? null,
    hostHold: hostHoldsByRows(db, [r]).get(r.id) ?? null,
    quotaSwitch: quotaSwitchByTaskIds(db, [r]).get(r.id) ?? null,
    authorModels: authorModelsForTask(db, r.id),
    hasVisualization: viz !== null,
    visualizationGeneratedAt: viz?.generatedAt ?? null,
    visualizationRevision: viz?.revision ?? null,
    submission,
    evidence: verificationEvidence({
      submission, verifications: verificationsFor(db, r.id, r.key), activity: verifyReportsFor(db, r.id), delivery,
    }),
    baseMark: submission && r.stage === 'implementation'
      ? baseMarks(db, [{ taskId: r.id, submissionId: submission.id, summary: r.result_summary }]).get(r.id) ?? null : null,
    repoPath: r.workspace_repo_path,
    branch: r.branch,
    plan: r.plan,
    originalSpec: r.original_spec,
    originalAcceptanceCriteria: r.original_acceptance_criteria,
    policy: r.workspace_policy,
    verifyCommand: r.workspace_verify_command,
    baseInstallCommand: r.workspace_base_install_command,
    activity,
    criteriaClaims: criteriaClaimsFor(db, r.id),
    links: linksFor(db, r.id),
    attachments: attachmentsMeta(db, r.id),
    dependencies: dependenciesFor(db, r.id),
    dependents: dependentsFor(db, r.id),
    metrics: {
      ...deriveTaskMetrics(steps, nowIso()),
      ...tokenAggregateFor(db, r.id),
      tokenBreakdown: tokenBreakdownFor(db, r.id),
      costByModel: costByModelFor(db, r.id),
      costByRole: costByRoleFor(db, r.id),
    },
  };
}

export function findRowByKey(db: DB, key: string): TaskRow | undefined {
  return db.prepare(`${SELECT_TASK} WHERE task.key = ?`).get(key) as TaskRow | undefined;
}
export function findByKey(db: DB, key: string): Task | null {
  const r = findRowByKey(db, key);
  return r ? toTask(r) : null;
}
export function setStatus(db: DB, id: number, status: Status, ts: string): void {
  // a re-queued task must not advertise a stale claimant — every path into 'queued'
  // (release, request-changes, blocked → queued) flows through here — nor may a cancelled one
  if (status === 'queued' || status === 'cancelled') {
    db.prepare('UPDATE task SET status = ?, claimed_by = NULL, claimed_at = NULL, updated_at = ? WHERE id = ?').run(status, ts, id);
  } else {
    db.prepare('UPDATE task SET status = ?, updated_at = ? WHERE id = ?').run(status, ts, id);
  }
}
export function setStage(db: DB, id: number, stage: Stage, ts: string): void {
  db.prepare('UPDATE task SET stage = ?, updated_at = ? WHERE id = ?').run(stage, ts, id);
}
export function setPlan(db: DB, id: number, plan: string, ts: string): void {
  db.prepare('UPDATE task SET plan = ?, updated_at = ? WHERE id = ?').run(plan, ts, id);
}
export function setResultSummary(db: DB, id: number, summary: string, ts: string, stakeholderSummary?: string | null): void {
  if (stakeholderSummary !== undefined) {
    db.prepare('UPDATE task SET result_summary = ?, stakeholder_summary = ?, updated_at = ? WHERE id = ?').run(summary, stakeholderSummary, ts, id);
  } else {
    db.prepare('UPDATE task SET result_summary = ?, updated_at = ? WHERE id = ?').run(summary, ts, id);
  }
}
export function deleteRowById(db: DB, id: number): void {
  // activity and link rows go with it (ON DELETE CASCADE; foreign_keys=ON per connection)
  db.prepare('DELETE FROM task WHERE id = ?').run(id);
}
export function touch(db: DB, id: number, ts: string): void {
  db.prepare('UPDATE task SET updated_at = ? WHERE id = ?').run(ts, id);
}
export function applyEdit(db: DB, id: number, fields: UpdateTaskInput, ts: string, workspaceId?: number): void {
  const sets: string[] = [];
  // Cast to (string | number | null)[] — SQLInputValue includes all three; spread is valid at runtime.
  const vals: (string | number | null)[] = [];
  if (fields.title !== undefined) { sets.push('title = ?'); vals.push(fields.title); }
  if (fields.spec !== undefined) { sets.push('spec = ?'); vals.push(fields.spec); }
  if (fields.acceptanceCriteria !== undefined) { sets.push('acceptance_criteria = ?'); vals.push(fields.acceptanceCriteria); }
  if (fields.stakeholderSummary !== undefined) { sets.push('stakeholder_summary = ?'); vals.push(fields.stakeholderSummary); }
  if (fields.targetHost !== undefined) { sets.push('target_host = ?'); vals.push(fields.targetHost); }
  if (workspaceId !== undefined) { sets.push('workspace_id = ?'); vals.push(workspaceId); }
  sets.push('updated_at = ?'); vals.push(ts);
  vals.push(id);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (db.prepare(`UPDATE task SET ${sets.join(', ')} WHERE id = ?`).run as (...a: any[]) => unknown)(...vals);
}
/**
 * One-time snapshot of the human-written spec/acceptance criteria, taken just before the
 * description stage rewrites them. The `original_spec IS NULL` guard makes it idempotent:
 * the first description-stage submit captures the original; later re-submits never clobber it.
 */
export function snapshotOriginal(db: DB, id: number, spec: string, acceptanceCriteria: string, ts: string): void {
  db.prepare(
    `UPDATE task SET original_spec = ?, original_acceptance_criteria = ?, updated_at = ?
     WHERE id = ? AND original_spec IS NULL`,
  ).run(spec, acceptanceCriteria, ts, id);
}
export function setArchived(db: DB, id: number, archivedAt: string | null, ts: string): void {
  // bumping updated_at moves getVersion(), so SSE-driven clients refetch on (un)archive
  db.prepare('UPDATE task SET archived_at = ?, updated_at = ? WHERE id = ?').run(archivedAt, ts, id);
}
export function listRows(db: DB, opts: { status?: Status | undefined; workspaceId?: number | undefined; archived?: boolean | undefined; deliverySince?: string | undefined; doneSince?: string | undefined } = {}): Task[] {
  const hasOpenAlert = 'EXISTS (SELECT 1 FROM attention_occurrence a WHERE a.task_key = task.key AND a.resolved_at IS NULL)';
  // archived rows are opt-in: every default listing (board, queue, MCP list_tasks) hides them;
  // doneSince keeps an archived task only while it still has an open alert to close
  const where: string[] = [opts.archived
    ? 'task.archived_at IS NOT NULL'
    : opts.doneSince !== undefined ? `(task.archived_at IS NULL OR ${hasOpenAlert})` : 'task.archived_at IS NULL'];
  const vals: (string | number)[] = [];
  if (opts.status) { where.push('task.status = ?'); vals.push(opts.status); }
  // the watcher's candidates (see listTasks): delivering, or a delivery row on a task it can still act on
  if (opts.deliverySince !== undefined) {
    where.push(`(task.status = 'delivering' OR EXISTS (SELECT 1 FROM task_delivery d WHERE d.task_id = task.id AND (
      task.status IN ('queued', 'in_progress', 'blocked', 'in_review')
      OR (task.status = 'done' AND CASE WHEN d.post_merge IS NOT NULL THEN json_extract(d.post_merge, '$.settledAt') IS NULL
        ELSE d.pr_state = 'merged' AND (d.checks_state = 'pending' OR d.state_changed_at >= ?) END))))`);
    vals.push(opts.deliverySince);
  }
  if (opts.doneSince !== undefined) {
    where.push(`(task.status != 'done' OR task.updated_at >= ? OR ${hasOpenAlert})`);
    vals.push(opts.doneSince);
  }
  if (opts.workspaceId !== undefined) { where.push('task.workspace_id = ?'); vals.push(opts.workspaceId); }
  const sql = `${SELECT_TASK_LIST}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY task.seq ASC`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = (db.prepare(sql).all as (...a: any[]) => unknown)(...vals) as TaskRow[];
  const ids = rows.map((r) => r.id);
  const intakeSettings = storedIntakeSettings(db);
  const includeIntake = rows.some((r) => intakeEnabledFor(intakeSettings, r.workspace_name));
  const blockedRows = rows.filter((r) => r.status === 'blocked');
  const holdable = rows.filter((r) => r.status === 'queued' && holdsStage(r.stage, intakeSettings) && intakeEnabledFor(intakeSettings, r.workspace_name));
  // One batched scan over activity replaces a scan per marker kind for the same task id set.
  const markers = listActivityMarkers(db, ids, { intake: includeIntake, blocked: blockedRows.map((r) => r.id), queued: holdable.map((r) => r.id) });
  const latestSubmissions = latestSubmissionsByTaskIds(db, ids);
  const reviews = aiReviewByTaskIds(db, rows, latestSubmissions, markers);
  const { failures, triage } = failureAndTriage(db, rows, markers);
  const deliveries = deliveryByTaskIds(db, ids);
  const intakes = new Map<number, IntakeSummary | null>();
  for (const r of rows) {
    intakes.set(r.id, includeIntake ? intakeSummaryFromActivities(r, markers.intakeMarkers.get(r.id) ?? [], intakeSettings) : null);
  }
  const now = nowIso();
  const holds = new Map<number, { until: string } | null>();
  for (const r of holdable) holds.set(r.id, intakeHoldFor(r, intakes.get(r.id) ?? null, intakeSettings, markers.latestQueued.get(r.id), now));
  const costs = costByTaskIds(db, ids);
  const blocks = new Map<number, BlockSummary>();
  for (const r of blockedRows) {
    const found = markers.latestBlocked.get(r.id);
    if (found) blocks.set(r.id, { ...parseBlockNote(found.body), at: found.at });
  }
  const failingCredentials = failingCredentialWorkspaces(db);
  const hostHolds = hostHoldsByRows(db, rows);
  const quotaSwitches = quotaSwitchByTaskIds(db, rows);
  const parked = parkedTaskIds(db, rows);
  const marks = baseMarks(db, rows.flatMap((r) => {
    const sub = r.status === 'in_review' && r.stage === 'implementation' ? latestSubmissions.get(`${r.id}:${r.stage}`) : undefined;
    return sub ? [{ taskId: r.id, submissionId: sub.id, summary: r.result_summary }] : [];
  }));
  // the brief (every issue with full evidence) is built for the cards that show it: tasks in review
  return rows.map((r) => {
    const latestSub = r.status === 'in_review' ? latestSubmissions.get(`${r.id}:${r.stage}`) : undefined;
    const mark = marks.get(r.id);
    return { ...toTask(r), aiReview: reviews.get(r.id) ?? null, baseMark: mark ? { kind: mark.kind, text: mark.text, reason: mark.reason } : null,
      reviewBrief: r.status === 'in_review' ? buildReviewBrief(reviews.get(r.id) ?? null, r.acceptance_criteria, r.stage) : null, failure: failures.get(r.id) ?? null, failureTriage: triage.get(r.id) ?? null, delivery: deliveries.get(r.id) ?? null, intake: intakes.get(r.id) ?? null, intakeHold: holds.get(r.id) ?? null, block: blocks.get(r.id) ?? null,
      queueGate: queueGateFor(r, intakes.get(r.id) ?? null, intakeSettings),
      parked: parked.has(r.id),
      submission: latestSub ? { id: latestSub.id, headSha: latestSub.head_sha } : null, costUsd: costs.get(r.id) ?? null,
      credentialHold: r.status === 'queued' && r.stage === 'implementation' && failingCredentials.has(r.workspace_name),
      hostHold: hostHolds.get(r.id) ?? null,
      quotaSwitch: quotaSwitches.get(r.id) ?? null };
  });
}

/** Block reason + decision per blocked task, from its latest move to blocked (see Task.block). */
export function blockByRows(db: DB, rows: TaskRow[]): Map<number, BlockSummary> {
  const out = new Map<number, BlockSummary>();
  const ids = rows.filter((r) => r.status === 'blocked').map((r) => r.id);
  if (!ids.length) return out;
  const found = db.prepare(
    `SELECT a.task_id AS taskId, a.body AS body, a.created_at AS at FROM activity a
     JOIN (SELECT task_id, MAX(id) AS mid FROM activity
           WHERE type = 'status_change' AND to_status = 'blocked' AND task_id IN (${ids.map(() => '?').join(',')})
           GROUP BY task_id) l ON l.mid = a.id`,
  ).all(...ids) as unknown as Array<{ taskId: number; body: string; at: string }>;
  for (const f of found) out.set(f.taskId, { ...parseBlockNote(f.body), at: f.at });
  return out;
}

/** The in_progress task a worker label already holds (oldest first), if any — the claim
 *  reconciliation read: a retried claim (lost HTTP response) returns the held task instead of
 *  claiming a second one. */
export function heldClaimRow(db: DB, claimedBy: string, workspaceId?: number): TaskRow | undefined {
  const held = `task.status='in_progress' AND task.claimed_by = ?`;
  return (workspaceId === undefined
    ? db.prepare(`${SELECT_TASK} WHERE ${held} ORDER BY task.seq ASC LIMIT 1`).get(claimedBy)
    : db.prepare(`${SELECT_TASK} WHERE ${held} AND task.workspace_id = ? ORDER BY task.seq ASC LIMIT 1`).get(claimedBy, workspaceId)
  ) as TaskRow | undefined;
}

// Claim eligibility, shared by queue selection, a claim through a reservation, and the reservation
// itself. Archived rows are always done or cancelled, but the guard makes "never claim an archived task" hold
// unconditionally rather than by inference. The kind guard is defense in depth: a pr-review task
// is reviewed, never implemented (updateStatus blocks it from ever reaching 'queued'), so a worker
// must never claim one even if one is stranded there.
const CLAIM_ELIGIBLE = `task.status='queued'
    AND task.kind != 'pr-review'
    AND task.archived_at IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM task_dependency dependency
      JOIN task prerequisite ON prerequisite.id = dependency.depends_on_task_id
      WHERE dependency.task_id = task.id AND prerequisite.status != 'done'
    )
    -- A delivery repair budget is task-scoped and must also guard interactive claims. Once it is
    -- exhausted, only an explicit operator restart can make this queued task eligible again.
    AND NOT EXISTS (
      SELECT 1 FROM retry_budget budget
      WHERE budget.task_id = task.id AND budget.operation = 'delivery'
        AND budget.generation = (SELECT MAX(latest_budget.generation) FROM retry_budget latest_budget WHERE latest_budget.task_id = task.id AND latest_budget.operation = 'delivery')
        AND budget.attempts_used >= budget.max_attempts
    )`;

/** Who is claiming: queue selection skips tasks another claimant's live reservation owns. */
export interface Claimant { label: string | null; now: string; }

export function oldestQueuedRow(db: DB, workspaceId?: number, taskKey?: string, stage?: Stage, claimant?: Claimant, excludeIds: number[] = []): TaskRow | undefined {
  const filters: string[] = [CLAIM_ELIGIBLE];
  const params: (string | number | null)[] = [];
  // intake pending holds (intakeHeldTaskIds): computed in JS — the hold derives from activity JSON
  if (excludeIds.length > 0) { filters.push(`task.id NOT IN (${excludeIds.map(() => '?').join(',')})`); params.push(...excludeIds); }
  if (workspaceId !== undefined) { filters.push('task.workspace_id = ?'); params.push(workspaceId); }
  if (taskKey !== undefined) { filters.push('task.key = ?'); params.push(taskKey); }
  if (stage !== undefined) { filters.push('task.stage = ?'); params.push(stage); }
  if (claimant !== undefined) { filters.push(`NOT ${RESERVED_BY_OTHER_SQL}`); params.push(...reservedByOtherParams(claimant.label, claimant.now)); }
  return db.prepare(`${SELECT_TASK} WHERE ${filters.join(' AND ')} ORDER BY task.seq ASC LIMIT 1`).get(...params) as TaskRow | undefined;
}

/** The task, only while it passes the same claim-eligibility rules as queue selection. */
export function claimableQueuedRow(db: DB, id: number, workspaceId?: number): TaskRow | undefined {
  return (workspaceId === undefined
    ? db.prepare(`${SELECT_TASK} WHERE ${CLAIM_ELIGIBLE} AND task.id = ?`).get(id)
    : db.prepare(`${SELECT_TASK} WHERE ${CLAIM_ELIGIBLE} AND task.id = ? AND task.workspace_id = ?`).get(id, workspaceId)
  ) as TaskRow | undefined;
}

/** True when another claimant's live reservation (inside its lease) owns the task. */
export function reservedByOther(db: DB, id: number, claimant: Claimant): boolean {
  return db.prepare(`SELECT 1 AS hit FROM task WHERE task.id = ? AND ${RESERVED_BY_OTHER_SQL}`)
    .get(id, ...reservedByOtherParams(claimant.label, claimant.now)) !== undefined;
}
