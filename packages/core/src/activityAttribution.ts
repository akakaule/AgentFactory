import type { Activity, ActivityRole, ActivityType, AgentRole, Stage, Status } from './types.js';
import type { AgentEngine } from './engineSettings.js';
import { ANTIGRAVITY_REPORTER_PREFIX } from './antigravity.js';
import { isAiReviewMarker, parseAiReviewComment } from './aiReview.js';
import { isCriteriaClaimsMarker } from './criteriaClaims.js';
import { isFailureMarker, parseFailureComment } from './failure.js';
import { isIntakeMarker, SKIP_SPEC_NOTE_PREFIX } from './intake.js';
import { isFeedbackEvalMarker } from './prFeedback.js';

/** Minimal full-history row used to walk stage transitions across the whole task lifecycle. */
export interface ActivityStageStep {
  id: number;
  type: ActivityType;
  fromStatus: Status | null;
  toStatus: Status | null;
  body: string;
  createdAt: string;
}

/** One worker session window from `agent_session`. */
export interface AttributionSession {
  stage: Stage;
  startedAt: string;
  endedAt: string | null;
}

/** One usage row from `task_metric`. */
export interface AttributionMetric {
  id: number;
  model: string | null;
  reportedBy: string | null;
  role: AgentRole | null;
  tokensIn: number | null;
  tokensOut: number | null;
  createdAt: string;
}

export interface AttributeActivitiesInput {
  /** Visible activity rows to enrich (oldest first, e.g. `recentActivity`). */
  activities: readonly Activity[];
  /** Full task activity history in `id ASC` order (so stage stays accurate past the recent cap). */
  allSteps: readonly ActivityStageStep[];
  /** Current task stage (fallback when no stage-advance marker exists). */
  currentStage: Stage;
  /** Worker sessions for the task, ordered by `(started_at ASC, id ASC)`. */
  sessions: readonly AttributionSession[];
  /** Usage metrics for the task, ordered by `(created_at ASC, id ASC)`. */
  metrics: readonly AttributionMetric[];
}

// Same advance marker StatusTrail parses (source: ops/approval.ts and ops/intake.ts).
const STAGE_RE = /stage (description|plan|implementation) (?:→|->) (description|plan|implementation)/;
const ENGINE_PREFIX_RE = /^(claude|codex|antigravity)\/(.+)$/i;
const ENGINE_EXACT_RE = /^(claude|codex|antigravity)$/i;

const WORKER_PRE_WINDOW_MS = 60_000;
const WORKER_POST_WINDOW_MS = 30_000;
const LEGACY_WORKER_POST_STRICT_MS = 2_000;
const LEGACY_WORKER_POST_MS = 15_000;
const REVIEW_LOOKBACK_MS = 30 * 60_000;
const REVIEW_POST_WINDOW_MS = 30_000;

/** The reporter is the only reliable CLI engine evidence (matches repo/metrics.ts). */
export function engineFromReporter(reportedBy: string | null): AgentEngine | null {
  if (!reportedBy) return null;
  if (reportedBy === 'otel:codex') return 'codex';
  if (reportedBy === 'otel:claude-code' || reportedBy === 'otel:claude') return 'claude';
  if (reportedBy.startsWith(ANTIGRAVITY_REPORTER_PREFIX)) return 'antigravity';
  return null;
}

interface ModelPick {
  agent: AgentEngine | null;
  model: string | null;
}

/**
 * Pick the primary `(agent, model)` from a slice of metric rows. Weighting by token volume
 * (with row count and id as tie-breakers) ensures a minor internal sub-call (e.g. Haiku inside
 * a Claude Opus/Fable session) never overshadows the primary session model.
 */
function pickPrimaryModel(rows: readonly AttributionMetric[]): ModelPick {
  if (rows.length === 0) return { agent: null, model: null };
  const byModel = new Map<string, { tokens: number; count: number; lastId: number; agent: AgentEngine | null }>();
  let fallbackAgent: AgentEngine | null = null;
  for (const r of rows) {
    const engine = engineFromReporter(r.reportedBy);
    if (engine && fallbackAgent === null) fallbackAgent = engine;
    if (!r.model) continue;
    const prev = byModel.get(r.model) ?? { tokens: 0, count: 0, lastId: -Infinity, agent: null };
    prev.tokens += (r.tokensIn ?? 0) + (r.tokensOut ?? 0);
    prev.count += 1;
    if (r.id > prev.lastId) prev.lastId = r.id;
    if (engine && prev.agent === null) prev.agent = engine;
    byModel.set(r.model, prev);
  }
  if (byModel.size === 0) return { agent: fallbackAgent, model: null };
  let bestModel: string | null = null;
  let best: { tokens: number; count: number; lastId: number; agent: AgentEngine | null } | null = null;
  for (const [model, stats] of byModel) {
    if (
      !best ||
      stats.tokens > best.tokens ||
      (stats.tokens === best.tokens && stats.count > best.count) ||
      (stats.tokens === best.tokens && stats.count === best.count && stats.lastId > best.lastId)
    ) {
      bestModel = model;
      best = stats;
    }
  }
  return { agent: best?.agent ?? fallbackAgent, model: bestModel };
}

function buildStageMap(allSteps: readonly ActivityStageStep[], currentStage: Stage): Map<number, Stage> {
  const firstAdvance = allSteps
    .filter((s) => s.type === 'status_change')
    .map((s) => STAGE_RE.exec(s.body))
    .find(Boolean);
  let stage: Stage = firstAdvance ? (firstAdvance[1] as Stage) : currentStage;
  const out = new Map<number, Stage>();
  for (const step of allSteps) {
    // Tag the stage-advance transition itself with the stage being advanced from, so approval
    // of Spec stays alongside Spec's review and everything after belongs to Implement.
    out.set(step.id, stage);
    if (step.type === 'status_change') {
      const m = STAGE_RE.exec(step.body);
      if (m) stage = m[2] as Stage;
    }
  }
  return out;
}

interface ParsedMetric extends AttributionMetric {
  ts: number;
}

interface SessionWindow {
  startMs: number;
  endMs: number;
  agent: AgentEngine | null;
  model: string | null;
}

function buildSessionWindows(sessions: readonly AttributionSession[], metrics: readonly ParsedMetric[]): SessionWindow[] {
  return sessions.map((s, i) => {
    const startMs = Date.parse(s.startedAt);
    const endMs = s.endedAt ? Date.parse(s.endedAt) : Infinity;
    const prev = i > 0 ? sessions[i - 1] : undefined;
    const next = i + 1 < sessions.length ? sessions[i + 1] : undefined;
    const prevEnd = prev?.endedAt ? Date.parse(prev.endedAt) : -Infinity;
    const nextStart = next ? Date.parse(next.startedAt) : Infinity;
    const wStart = Math.max(prevEnd, startMs - WORKER_PRE_WINDOW_MS);
    const wEnd = Math.min(nextStart, endMs + WORKER_POST_WINDOW_MS);
    let slice = metrics.filter((m) => m.role === 'worker' && m.ts >= wStart && m.ts <= wEnd);
    if (slice.length === 0) {
      const strictEnd = Math.min(nextStart, endMs + LEGACY_WORKER_POST_STRICT_MS);
      slice = metrics.filter((m) => m.role === null && m.ts >= wStart && m.ts <= strictEnd);
      if (slice.length === 0) {
        const legacyEnd = Math.min(nextStart, endMs + LEGACY_WORKER_POST_MS);
        slice = metrics.filter((m) => m.role === null && m.ts >= wStart && m.ts <= legacyEnd);
      }
    }
    const picked = pickPrimaryModel(slice);
    return { startMs, endMs, agent: picked.agent, model: picked.model };
  });
}

function pickReviewMetrics(
  metrics: readonly ParsedMetric[],
  sessions: readonly SessionWindow[],
  role: 'review' | 'feedback',
  aMs: number,
  prevReviewMs: number,
  hintEngine: AgentEngine | null,
): ModelPick {
  const lower = Math.max(prevReviewMs, aMs - REVIEW_LOOKBACK_MS);
  const upper = aMs + REVIEW_POST_WINDOW_MS;
  let slice = metrics.filter((m) => m.role === role && m.ts > lower && m.ts <= upper);
  if (hintEngine) {
    const engineMatched = slice.filter((m) => engineFromReporter(m.reportedBy) === hintEngine);
    if (engineMatched.length > 0) slice = engineMatched;
  }
  if (slice.length === 0) {
    const lastEndedSession = sessions.filter((s) => Number.isFinite(s.endMs) && s.endMs <= aMs).at(-1);
    const legacyLower = Math.max(lower, lastEndedSession ? lastEndedSession.endMs + 1_000 : -Infinity);
    slice = metrics.filter((m) => m.role === null && m.ts > legacyLower && m.ts <= upper);
    if (hintEngine) {
      const engineMatched = slice.filter((m) => engineFromReporter(m.reportedBy) === hintEngine);
      if (engineMatched.length > 0) slice = engineMatched;
    }
  }
  return pickPrimaryModel(slice);
}

/**
 * Derive `(stage, role, agent, model)` for each visible activity entry from the task's
 * full activity history, worker sessions, and recorded metrics. Pure and retroactive —
 * works identically on historical and new tasks without denormalized activity columns.
 */
export function attributeActivities(input: AttributeActivitiesInput): Activity[] {
  const { activities, allSteps, currentStage, sessions, metrics } = input;
  if (activities.length === 0) return [];
  const stageById = buildStageMap(allSteps, currentStage);
  const parsedMetrics: ParsedMetric[] = metrics.map((m) => ({ ...m, ts: Date.parse(m.createdAt) }));
  const sessionWindows = buildSessionWindows(sessions, parsedMetrics);

  let prevReviewMs = -Infinity;
  return activities.map((a) => {
    const aMs = Date.parse(a.createdAt);
    const stage: Stage = stageById.get(a.id) ?? currentStage;
    const bodyTrim = a.body.trimStart();
    let role: ActivityRole | null = null;
    let agent: AgentEngine | null = null;
    let model: string | null = null;

    if (a.type === 'comment' && isAiReviewMarker(a.body)) {
      // Older reviewers could post via HTTP as actor 'human' — always attribute as review.
      role = 'review';
      const parsed = parseAiReviewComment(a.body);
      const rev = parsed?.reviewer ?? null;
      if (rev && rev.includes(' + ')) {
        model = rev;
      } else {
        const prefixed = rev ? ENGINE_PREFIX_RE.exec(rev) : null;
        if (prefixed) {
          agent = prefixed[1]!.toLowerCase() as AgentEngine;
          model = prefixed[2]!.trim();
        } else {
          const hint = rev && ENGINE_EXACT_RE.test(rev) ? (rev.toLowerCase() as AgentEngine) : null;
          const picked = pickReviewMetrics(parsedMetrics, sessionWindows, 'review', aMs, prevReviewMs, hint);
          agent = picked.agent ?? hint;
          model = picked.model ?? (hint ? null : rev);
        }
      }
      prevReviewMs = aMs;
    } else if (a.actor === 'human') {
      if (
        a.type === 'status_change' &&
        a.fromStatus === 'in_progress' &&
        a.toStatus === 'queued' &&
        a.actorUserId === null &&
        bodyTrim.startsWith('system-reap:')
      ) {
        role = 'dispatcher';
      }
    } else if (a.type === 'comment' && isFeedbackEvalMarker(a.body)) {
      role = 'feedback';
      const picked = pickReviewMetrics(parsedMetrics, sessionWindows, 'feedback', aMs, prevReviewMs, null);
      agent = picked.agent;
      model = picked.model;
    } else if (a.type === 'comment' && isFailureMarker(a.body)) {
      const parsed = parseFailureComment(a.body);
      const src = parsed?.source ?? null;
      role = src === 'reviewer' ? 'review' : src === 'watcher' ? 'watcher' : 'dispatcher';
    } else if (
      (a.type === 'comment' && isIntakeMarker(a.body)) ||
      (a.type === 'status_change' && bodyTrim.startsWith(SKIP_SPEC_NOTE_PREFIX))
    ) {
      role = 'intake';
    } else if (a.type === 'status_change' && a.fromStatus === 'in_review' && /^auto-approved\b/i.test(bodyTrim)) {
      role = 'review';
    } else if (
      (a.type === 'status_change' && (a.fromStatus === 'delivering' || a.toStatus === 'done')) ||
      (a.type === 'comment' && bodyTrim.startsWith('Post-merge checks failed on PR '))
    ) {
      role = 'watcher';
    } else if (
      a.type === 'result' ||
      (a.type === 'status_change' && (a.toStatus === 'in_progress' || a.fromStatus === 'in_progress')) ||
      (a.type === 'comment' && (isCriteriaClaimsMarker(a.body) || a.body.startsWith('verify: ')))
    ) {
      role = 'worker';
      const session =
        sessionWindows.find((s) => aMs >= s.startMs && aMs <= s.endMs) ??
        sessionWindows.filter((s) => s.startMs <= aMs).at(-1);
      if (session) {
        agent = session.agent;
        model = session.model;
      }
    } else if (a.type === 'comment' || a.type === 'feedback') {
      const session = sessionWindows.find((s) => aMs >= s.startMs && aMs <= s.endMs);
      if (session) {
        role = 'worker';
        agent = session.agent;
        model = session.model;
      }
    }

    return { ...a, stage, role, agent, model };
  });
}
