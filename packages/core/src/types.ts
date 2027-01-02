import type { DecisionRequest } from './decision.js';
import type { AgentPrompts } from './agentPrompts.js';
import type { ReviewConsensus } from './reviewConsensus.js';
import type { AdoSyncSettings, AdoSyncSettingsInput } from './adoSync.js';
import type { AgentEngine } from './engineSettings.js';
import type { ModelProfile } from './agentModels.js';

export type Status = 'backlog' | 'queued' | 'in_progress' | 'in_review' | 'delivering' | 'done' | 'blocked' | 'cancelled';
export type Actor = 'human' | 'agent';
/** Wire capabilities that must be present before supervisors and workers are restarted together. */
export const AGENT_CAPABILITIES = ['execution-fence/v1'] as const;
export type AgentCapability = typeof AGENT_CAPABILITIES[number];
/** Request header on the startup whoami: the capabilities the calling supervisor build speaks. */
export const AGENT_CAPABILITIES_HEADER = 'x-agentfactory-capabilities';
/** What every side of a capability mismatch must do: one restart of the whole fleet on one build. */
export const COORDINATED_RESTART = 'coordinated restart required: rebuild, then restart the board, MCP sessions and every supervisor together';

/** Durable retry accounting is deliberately open-ended so a new supervisor operation can be
 * added without another schema migration. Callers use names such as `dispatcher:implementation`
 * and `reviewer:implementation` to give stages/submissions independent budgets. */
export type RetryOperation = string;
export type RetryAttemptState = 'reserved' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type ExecutionState = RetryAttemptState;
export interface ExecutionProfile {
  engine: AgentEngine;
  model?: string | undefined;
  switchedFrom?: { engine: AgentEngine; model?: string | undefined } | undefined;
  resetsAt?: string | null | undefined;
}
export interface QuotaSwitchSummary {
  engine: AgentEngine;
  model?: string | undefined;
  fromEngine: AgentEngine;
  fromModel?: string | undefined;
  role: 'worker' | 'review';
  resetsAt: string | null;
}
export interface AuthorModelsSummary {
  models: ModelProfile[];
  /** Models a worker switched INTO because of quota (not intentionally configured equal). */
  switched?: ModelProfile[];
  /** True when a worker execution has no stored model (older build) or none ran yet. */
  hasUnknown: boolean;
}
export interface Execution {
  id: string; taskKey: string; stage: Stage; operation: RetryOperation;
  generation: number; attempt: number; maxAttempts: number; owner: string | null;
  state: ExecutionState; reservedAt: string; startedAt: string | null;
  heartbeatAt: string | null; retryAfterAt: string | null; terminalReason: string | null;
  profile?: ExecutionProfile | null;
}
export interface RetryBudget {
  taskKey: string; operation: RetryOperation; generation: number;
  maxAttempts: number; baseMaxAttempts?: number; quotaRefunds?: number;
  attemptsUsed: number; remaining: number; exhausted: boolean;
}
export interface RetryReservation {
  id: string; taskKey: string; operation: RetryOperation; generation: number;
  attempt: number; maxAttempts: number; state: RetryAttemptState; reservedAt: string;
}

/**
 * Pipeline stage. The flow is description (writes the spec) → implementation, cycling through
 * the statuses once per stage; approving an in-review doc stage advances it via NEXT_STAGE and
 * re-queues, approving implementation delivers/closes the task. `plan` is a LEGACY stage
 * `plan` remains available for explicit requests, in-flight tasks, and existing dispatcher
 * configurations; the default flow advances directly from description to implementation.
 * STAGE_ORDER is display/sort order only, never the advance rule.
 */
export type Stage = 'description' | 'plan' | 'implementation';
export const STAGE_ORDER: readonly Stage[] = ['description', 'plan', 'implementation'];
/** The stage an approved doc stage advances to. */
export const NEXT_STAGE: Readonly<Record<Exclude<Stage, 'implementation'>, Stage>> = {
  description: 'implementation',
  plan: 'implementation',
};
export type ActivityType = 'status_change' | 'comment' | 'result' | 'feedback';
export type LinkKind = 'branch' | 'pr' | 'worktree' | 'log' | 'url';
/** What a task IS: 'code' = an agent-implemented feature (the default, today's only shape);
 *  'pr-review' = review a teammate's pull request (e.g. GitHub or Azure DevOps) — born straight
 *  into in_review; never implemented. Its only functional input is the head-branch link. */
export type TaskKind = 'code' | 'pr-review';

export interface Workspace {
  id: number; name: string; repoPath: string; createdAt: string;
  // per-workspace engineering discipline (migration #12); null = unset, behaves as before.
  policy: string | null;        // free-text standards injected into the claim payload + reviewer prompt
  verifyCommand: string | null; // command the implementation stage must run and pass before handoff
  baseInstallCommand: string | null; // run before the verify command, only in the separate folder that tests the base commit (#45)
  // Whether a git PAT is stored for this workspace (migration #19). The raw credential is SECRET
  // and never serialized — only this boolean is exposed. Set/clear it via UpdateWorkspaceInput.pat.
  hasPat: boolean;
  // Per-workspace agent system-prompt overrides (migration #20); {} = inherit the global defaults.
  // The effective prompt an agent runs with is override ?? global ?? '' (see resolveAgentPrompt).
  promptOverrides: AgentPrompts;
  // Azure DevOps work-item import (migration #27); null = not configured. The watcher runs it only
  // when `enabled` and the workspace's origin is on Azure DevOps (see adoSync.ts).
  adoSync: AdoSyncSettings | null;
  // Repository delivery profile (see workspaceProfile.ts). Raw stored values: null = not configured,
  // which keeps today's behaviour — the default branch is detected and ciMode reads as 'legacy'.
  baseBranch: string | null;          // the branch PRs target / diffs compare against; null = detect
  requiredChecks: string[] | null;    // check names that must pass; null = none configured
  ciMode: CiMode | null;              // null = 'legacy'
  // Whether the watcher opens this workspace's delivery PRs (migration #34); null = follow the
  // watcher config's createPullRequests.
  createPullRequests: boolean | null;
  // Whether the watcher publishes proven local runner verifications as git-host commit statuses
  // (`agentfactory/local-ci`, migration #42); null / false = off (default).
  publishVerificationStatus: boolean | null;
  // Whether the watcher opens a draft PR as soon as an implementation is handed in for review
  // (migration #47, GitHub only); null / false = off (default).
  draftAtReview: boolean | null;
  // Whether the named requiredChecks must have passed on the merge commit of a merged PR (#52, GitHub only). Present only while on.
  verifyMerge?: true;
  // The host whose dispatcher runs this workspace's workers unless a task names its own (#43); null = any.
  targetHost: string | null;
}

/** How the watcher treats CI on a delivery (stored here; honoured by the required-check parity work):
 *  'legacy' = today's any-red-check rule, 'required' = only `requiredChecks` gate, 'none' = ignore CI. */
export type CiMode = 'legacy' | 'required' | 'none';
export const CI_MODES = ['legacy', 'required', 'none'] as const satisfies readonly CiMode[];

/** A real human (or the seeded system row). Distinct from the `Actor` machine axis. */
export interface User {
  id: number; email: string; displayName: string;
  oidcSubject: string | null; // Entra 'oid' once OIDC lands; null for token-only/local users
  isSystem: boolean; createdAt: string;
}

export type AiReviewSeverity = 'info' | 'warning' | 'error';

/** One parsed finding from an `ai-review/v1` comment (all locator fields optional). */
export interface AiReviewFinding {
  severity: AiReviewSeverity | null;
  file: string | null;
  line: number | null;
  title: string;
  detail: string | null; // the problem (newer reviewers keep the remedy in `fix`)
  // the acceptance-criterion ids (AC<n>) this finding puts at risk; [] = outside the criteria,
  // absent = not reported (a reviewer from before criterion links)
  criteria?: string[] | undefined;
  fix?: string | undefined; // the change that resolves it
}

/** clean = current review, no findings; findings = current review with N>0; pending = a result is newer than the latest review. */
export type AiReviewVerdict = 'clean' | 'findings' | 'pending' | 'disputed';

/**
 * Verdict of the latest automated AI review, derived at read time from the activity log
 * (the latest `ai-review/v1` comment vs. the latest result). null = no AI review present.
 * Purely derived — there is no AI-review column. See src/aiReview.ts.
 */
export interface AiReviewSummary {
  reviewId?: number; // activity id of the parsed review comment; absent on older boards
  verdict: AiReviewVerdict;
  findings: number; // count of items (0 when clean); for pending, the superseded review's count
  reviewer: string | null;
  items: AiReviewFinding[];
  consensus?: ReviewConsensus;
  // which submission/revision the review concerns (migration #30). 'legacy' = an unbound review
  // (posted before revisions were recorded; a clean one reads 'pending' while its stage has a
  // tracked submission it cannot prove, unless the task is done); 'superseded' = a newer submission replaced the one it
  // reviewed, or it names an earlier stage's submission (a re-review is due); 'stale' = it names the current submission but that revision moved
  // (a later head, a head other than the submitted one, edited doc content) — only a resubmission
  // helps; 'unverified' = it names the current implementation submission, but that submission
  // recorded no head, so no review can prove it (a human approves it at an unknown revision).
  // Every non-current, non-legacy binding reads verdict 'pending'.
  binding?: ReviewBinding;
  revision?: ReviewRevision | null;
}

/** The revision a review/visualization/approval names: a submission id, plus the head SHA it saw. */
export interface ReviewRevision { submissionId: number; headSha: string | null; baseSha?: string | null; }
export type ReviewBinding = 'current' | 'stale' | 'superseded' | 'unverified' | 'legacy';

/** Where a submission's revision came from: the pushed branch on origin, the local worktree,
 *  a doc stage's content hash, or nothing resolvable (an older worker / an unreachable origin). */
export type RevisionSource = 'origin' | 'local' | 'content' | 'unknown';
export type RevisionObservationSource = 'submit' | 'git' | 'provider';
/** 'stale' = the branch head (or doc content) was seen to move since the submission — a later
 *  failed observation does not clear that; 'unknown' = the revision was never resolved or the
 *  latest observation failed with no known mismatch. */
export type RevisionFreshness = 'current' | 'stale' | 'unknown';
export interface SubmissionRevisionInput { headSha: string; baseSha?: string | null | undefined; source: 'origin' | 'local'; }
/** `headSha` is the last head actually seen; source/observedAt/error describe the latest attempt,
 *  so a failed refresh (error set) keeps the previously known head. */
export interface RevisionObservation { headSha: string | null; source: RevisionObservationSource; observedAt: string; error: string | null; }
/** A board-issued read ticket: taken before reading a submission's branch head, passed back with
 *  the answer. Tickets rise per submission; the answer of the reader that started last wins. */
export interface RevisionReadTicket { submissionId: number; ticket: number; }
/** One submit_result's handed-over revision (migration #30) — outlives the worktree and branch. */
export interface SubmissionSummary {
  id: number;
  stage: Stage;
  executionId: string | null;
  branch: string | null;
  headSha: string | null;
  baseSha: string | null;
  contentHash: string | null;
  source: RevisionSource;
  observedAt: string;
  createdAt: string;
  lastObservation: RevisionObservation | null;
  freshness: RevisionFreshness;
}
/** What a human approves: the submission (and head) they looked at. A mismatch is refused. */
export interface ExpectedRevision { submissionId: number; headSha?: string | null | undefined; }

/**
 * The AI review as the human decides on it:
 * each distinct issue once, grouped by what it needs from the human, and each acceptance
 * criterion's status. Derived at read time from the AiReviewSummary — see src/reviewBrief.ts.
 */
export type ReviewHeadline = 'changes_needed' | 'your_call' | 'minor' | 'clean' | 'pending';
export type ReviewGroup = 'must' | 'call' | 'should' | 'fyi';
export type ReviewDispute = 'severity' | 'validity' | 'unverified';
export interface ReviewOpinion {
  reviewer: string;
  decision: 'confirm' | 'reject' | 'uncertain';
  severity: AiReviewSeverity | null;
  reason: string | null;
  evidence: string;
}
/** A consensus candidate shown by reference: a merged duplicate or a rejected candidate. */
export interface ReviewCandidateRef { id: string; title: string; source: string; opinions: ReviewOpinion[] }
export interface ReviewIssue {
  id: string;                       // consensus candidate id; v1: F1…Fn by position
  group: ReviewGroup;
  dispute: ReviewDispute | null;    // set only when group is 'call'
  title: string;
  problem: string | null;           // finding.detail
  fix: string | null;
  file: string | null;
  line: number | null;
  criteria: string[] | null;        // null = unknown (legacy review, no id in the title)
  source: string | null;            // the reviewer who raised it
  opinions: ReviewOpinion[];        // [] for a single-reviewer (v1) review
  merged: ReviewCandidateRef[];
}
export interface ReviewCriterionRow {
  id: string;
  name: string | null;
  text: string;
  status: 'not_met' | 'your_call' | 'concerns' | 'clear';
  issueIds: string[];
}
export interface ReviewBrief {
  headline: ReviewHeadline;
  reviewers: string[];              // consensus participants, or [reviewer] for v1
  headSha: string | null;           // consensus.submission.headSha
  counts: { must: number; call: number; should: number; fyi: number; merged: number; rejected: number };
  issues: ReviewIssue[];            // must, call, should, fyi; candidate order within a group
  rejected: ReviewCandidateRef[];
  criteria: ReviewCriterionRow[];   // [] unless the stage is implementation and items parsed
  generalCriteria: string | null;   // the criteria text outside the list, shown with the rows
  unlinked: number;                 // open issues whose criteria is null (counted only with rows)
}

/**
 * The latest *current* supervisor failure for a task, derived at read time from the latest
 * `failure/v1` comment vs. the latest result (a successful result supersedes it ⇒ cleared).
 * Purely derived — there is no failure column. See src/failure.ts. null = no current failure.
 */
export interface FailureSummary {
  reason: string;            // known FAILURE_REASONS get a styled label; any other string renders generically
  detail: string | null;     // one-line human reason, e.g. "timed out after 60m"
  source: string | null;     // which supervisor emitted it: 'dispatcher' | 'reviewer'
  attempt: number | null;
  maxAttempts: number | null;
  skipListed: boolean;       // out of attempts ⇒ no further auto-retry; a human must intervene
  at: string;                // the failure comment's created_at
}

/**
 * Advisory failure triage: a likely-cause label
 * for the current failure, derived at read time by local rules (src/failureTriageRules.ts).
 * Only human feedback is persisted (`failure-triage-feedback/v1` markers). Never changes lifecycle.
 */
export type FailureTriageCategory = 'access' | 'configuration' | 'infrastructure' | 'build_test' | 'agent_execution' | 'delivery' | 'unknown';
export interface FailureTriageRuleResult {
  version: string;                      // rules version, e.g. 'failure-triage-rules/v1'
  category: FailureTriageCategory;      // 'unknown' when no rule matched or there is no usable evidence
  ruleId: string | null;
  matchedLine: string | null;           // bounded excerpt of the local line that matched
  alsoMatched: FailureTriageCategory[]; // lower-precedence categories that also matched
}
export interface FailureTriageFeedback {
  activityId: number; sourceActivityId: number;
  action: 'confirm' | 'correct'; category: FailureTriageCategory;
  shownCategory: FailureTriageCategory; classifier: 'rules' | 'human'; rulesVersion: string | null;
  note: string | null; actorUserId: number | null; actorName: string | null; actorDelegate: string | null; at: string;
}
export interface FailureTriageSummary {
  sourceActivityId: number;          // the current failure/v1 note (the episode identity)
  evidenceActivityId: number | null; // the note the rules read; null = no usable evidence
  classifier: 'rules' | 'human';     // who supplied the displayed category
  category: FailureTriageCategory; label: string; suggestion: string;
  rules: FailureTriageRuleResult;
  human: FailureTriageFeedback | null; // latest feedback for this source event
}
export interface FailureTriageHistoryItem {
  sourceActivityId: number; reason: string; source: string | null; at: string;
  evidenceActivityId: number | null; rules: FailureTriageRuleResult; feedback: FailureTriageFeedback[];
}
export interface FailureTriageHistoryPage { items: FailureTriageHistoryItem[]; nextBeforeId: number | null; }
export interface FailureTriageFeedbackInput {
  sourceActivityId: number; action: 'confirm' | 'correct'; shownCategory: FailureTriageCategory;
  category?: FailureTriageCategory | undefined; note?: string | undefined;
}

export type IntakeMode = 'off' | 'advisory' | 'enforced';
export type IntakeErrorKind = 'timeout' | 'rate_limit' | 'network' | 'invalid_response' | 'unavailable' | 'input_too_large';
export type IntakeReadinessPart = 'outcomeClear' | 'scopeBounded' | 'verifiable';
export type Complexity = 'trivial' | 'small' | 'medium' | 'large' | 'architectural';
export type Risk = 'low' | 'medium' | 'high' | 'critical';

export interface IntakeProviderMeta { name: string; model: string | null; }
export interface IntakeUsage { inputTokens: number | null; outputTokens: number | null; }
export interface IntakeReadiness { probability: number; parts: Partial<Record<IntakeReadinessPart, number>>; }
export interface IntakeChoice<T extends string> { value: T; probabilities: Record<T, number>; confidence: number | null; }
export interface IntakeDecisions {
  readiness: IntakeReadiness;
  complexity: IntakeChoice<Complexity>;
  risk: IntakeChoice<Risk>;
  [key: string]: unknown;
}
export interface IntakeAssessmentBase {
  schema: 'intake/v1'; taskKey: string; sourceRevision: string; attemptId: string | null;
  stage: Stage; questionSet: string; provider: IntakeProviderMeta; usage: IntakeUsage;
  assessedAt: string; latencyMs: number;
}
export interface IntakeAssessed extends IntakeAssessmentBase { status: 'assessed'; decisions: IntakeDecisions; }
export interface IntakeUnavailable extends IntakeAssessmentBase {
  status: 'unavailable'; error: { kind: IntakeErrorKind; detail: string };
}
export type IntakeAssessmentV1 = IntakeAssessed | IntakeUnavailable;
export type IntakeReasonCode = 'readiness_low' | 'outcome_unclear' | 'scope_unbounded' | 'not_verifiable' | 'architectural' | 'risk_at_or_above' | 'not_assessed';
export interface IntakeReason { code: IntakeReasonCode; message: string; }
export interface IntakePolicyResult { policyVersion: 'intake-policy/v1'; eligibility: 'eligible' | 'attention_required'; reasons: IntakeReason[]; }
export type IntakeQueueGateMode = 'off' | 'acknowledge' | 'block';
/** What queueing a backlog/cancelled task needs right now (`intakeQueueGate`). */
export interface IntakeQueueGate { action: 'allow' | 'acknowledge' | 'block'; reasons: IntakeReason[]; }
export interface IntakeSummary {
  state: 'current' | 'stale' | 'unavailable'; assessment: IntakeAssessmentV1;
  policy: IntakePolicyResult | null; overridden: boolean;
}
export interface IntakeSettings {
  mode: IntakeMode; workspaces: string[]; sendWorkspacePolicy: boolean;
  settleSeconds: number; maxPerTick: number; maxAttempts: number;
  readinessNeedsAttention: boolean; readinessThreshold: number;
  architecturalNeedsAttention: boolean; riskAttentionLevel: Risk | null; maxHoldMinutes: number;
  /** Skip the spec stage for a queued spec-stage task assessed at or under these thresholds. */
  skipSpec: boolean; skipSpecMaxComplexity: 'trivial' | 'small'; skipSpecMaxRisk: Risk; skipSpecMinReadiness: number;
  /** Queueing a flagged backlog/cancelled task: refused ('block'), allowed after an acknowledgment, or ungated ('off'). */
  queueGate: IntakeQueueGateMode;
  /** Also refuse to queue a task with no current assessment (never assessed, edited since, or the assessment failed). */
  queueRequiresAssessment: boolean;
  /** Workspaces whose clean implementation reviews approve themselves when the current assessment is at or
   *  under both ceilings (core/src/autoApprove.ts). Empty = auto-approve is off. The ceilings stop at
   *  medium by design: high risk and large or architectural work always go to a human. */
  autoApproveWorkspaces: string[]; autoApproveMaxRisk: 'low' | 'medium'; autoApproveMaxComplexity: 'trivial' | 'small' | 'medium';
}
export interface TaskIntakeState {
  key: string; title: string; spec: string; acceptanceCriteria: string; stage: Stage; plan: string | null;
  links: { kind: LinkKind; label: string }[]; attachmentCount: number; workspacePolicy: string | null;
}

/** Which git host a workspace's origin points at — the axis the delivery watcher polls. */
export type DeliveryProvider = 'github' | 'azdo';
export type DeliveryPrState = 'unknown' | 'not_found' | 'open' | 'merged' | 'closed';
export type DeliveryChecksState = 'unknown' | 'none' | 'pending' | 'passing' | 'failing';
/** A check holding up a delivery. `missing`: a required check (workspace ciMode 'required') the
 *  host has not reported yet — listed while the delivery waits for it, never a failure. */
export interface DeliveryFailingCheck { name: string; url: string | null; missing?: boolean; }
/** What a named check proves about the merge commit; the worst report of a name counts. */
export type PostMergeOutcome = 'success' | 'red' | 'pending' | 'no_verdict' | 'missing';
export type PostMergeReason = 'check_missing' | 'no_verdict' | 'not_finished' | 'not_read_in_time' | 'read_error' | 'switched_off' | 'other_commit';
export interface PostMergeCheck { name: string; outcome: PostMergeOutcome; url: string | null; }
/** Whether a workspace's named checks ran and passed on the merge commit (`task_delivery.post_merge`, decided in postMerge.ts). */
export interface PostMergeRecord {
  required: string[];
  prUrl: string;
  mergedAt: string | null;             // null only on a record that was settled at once because the host gave no usable time
  sha: string | null;                  // the full merge commit, fixed by the first answer that names it
  state: 'watching' | 'green' | 'red' | 'not_verified' | 'unknown'; // 'green' without settledAt = green so far
  reason: PostMergeReason | null;
  checks: PostMergeCheck[];
  lastReadAt: string | null;           // the last complete (or red) answer
  lastAttemptAt: string | null;
  lastError: string | null;            // why the last attempt failed; null after one that did not
  settledAt: string | null;            // null = still watched
  attempt: number;                     // the newest number given out: only its answer counts
  attemptStartedAt: string | null;     // when that number was given out, right before the host was asked
  followUp: string | null;
}
/** One check the host reported on the delivery, folded to the three states a verdict needs. */
export interface DeliveryCheck { name: string; state: 'passing' | 'pending' | 'failing'; url: string | null; }

/**
 * The PR/pipeline state of a task's current approved delivery, as last observed by the watcher supervisor
 * (current-state `task_delivery` row, migration #18 — seeded at approve, updated per poll).
 * External, polled and mutable — persisted, not derived from the activity log; NOT part of
 * getVersion() (ops bump task.updated_at only when the observed state changes). null on a
 * task that never entered delivery.
 */
export interface DeliverySummary {
  provider: DeliveryProvider;
  branch: string;
  prUrl: string | null;
  prId: string | null;
  prState: DeliveryPrState;
  checksState: DeliveryChecksState;
  failing: DeliveryFailingCheck[];     // failing check names + run URLs (empty unless checksState is 'failing'), or missing required checks while pending
  ciMode?: CiMode;                     // the workspace ciMode the checks were judged under; absent = legacy
  checks?: DeliveryCheck[];            // every check the last poll read, by name; absent when it read none (or an older watcher)
  checksTarget?: 'head' | 'merge_commit';
  mergeCommitSha?: string | null;
  checkedAt: string | null;            // last watcher poll; null until the first one
  stateChangedAt: string;              // last time the observed state actually changed
  approvedHeadSha?: string | null;     // the submitted head the human approved (migration #30)
  headSha?: string | null;             // the PR head the provider last reported; differs ⇒ pushed after approval
  submissionId?: number | null;        // the approved submission this delivery episode is bound to (migration #30)
  repairExhausted?: boolean;           // derived on task reads: the repair budget is spent and its repair_exhausted note posted (until Restart task)
  postMerge?: PostMergeRecord;         // the named checks on the merge commit; absent unless the workspace asked for them at the merge (#52)
  spentPrs?: string[];                 // PR refs that completed this task before or were passed over as an earlier round's (omitted when empty or task is done)
}

/** Why a blocked task is blocked: the reason the agent gave when it blocked, and the structured
 *  question (decision/v1) it asked, if any. Derived from the latest move to blocked. */
export interface BlockSummary { reason: string | null; decision: DecisionRequest | null; at: string; }

/** A queued task bound to a worker host: `ready` when a healthy dispatcher on it serves the task's workspace. */
export interface HostHold { host: string; ready: boolean; }

export interface Task {
  id: number; key: string; title: string; spec: string; acceptanceCriteria: string;
  status: Status; stage: Stage; kind: TaskKind; resultSummary: string | null; stakeholderSummary?: string | null; seq: number;
  workspace: string; // workspace slug
  unmetDependencyCount: number; // queued tasks with a non-zero count are waiting and cannot be claimed
  claimedBy: string | null; claimedAt: string | null; // current claim; cleared on re-queue
  archivedAt: string | null; // null = active; set = hidden from default listings (status stays 'done' or 'cancelled')
  aiReview: AiReviewSummary | null; // derived: latest ai-review comment verdict
  reviewBrief?: ReviewBrief | null; // derived from aiReview + acceptance criteria; null with no review, on list reads outside in_review, and in agent payloads
  failure: FailureSummary | null; // derived: latest current supervisor failure (timeout/crash/denial/skip-list)
  delivery: DeliverySummary | null; // watcher-observed PR/pipeline state (migration #18); null when never in delivery
  intake?: IntakeSummary | null; // derived from intake/v1 markers; hidden when intake is off or not opted in
  queueGate?: IntakeQueueGate | null; // derived for backlog/cancelled tasks: whether Task Intelligence lets them be queued
  parked?: boolean; // derived: in backlog and its last status change was queued -> backlog
  block?: BlockSummary | null; // derived for blocked tasks: the agent's block reason and, when it asked one, its decision/v1 question
  intakeHold?: { until: string } | null; // derived: queued implementation work waiting (≤ maxHoldMinutes) for its revision's intake assessment; unclaimable meanwhile
  failureTriage?: FailureTriageSummary | null; // derived likely cause of the current failure; null when none / archived / done
  // list rows: the identity of an in-review task's current submission (what a review-closing drag
  // approves); null for historical tasks and outside in_review. TaskDetail carries the full summary.
  submission?: { id: number; headSha: string | null } | null;
  baseMark?: BaseMark | null; // derived: what is known about a failing check on the submission's base; list rows only in review, without the logs
  costUsd?: number | null; // list rows: summed reported cost; null when nothing priced was reported
  credentialHold?: boolean; // list rows: queued implementation work held because the workspace's git credential is failing
  targetHost?: string | null; // the task's own worker host (#43); null = follow the workspace default
  workerHost?: string | null; // derived: the host its workers must run on (task, else workspace); null = any
  hostHold?: HostHold | null; // derived for queued tasks with a workerHost: whether a dispatcher there can take it
  quotaSwitch?: QuotaSwitchSummary | null; // derived: active execution switched model due to quota
  createdAt: string; updatedAt: string;
}
export const ACTIVITY_ROLES = ['worker', 'review', 'feedback', 'watcher', 'dispatcher', 'intake'] as const;
export type ActivityRole = (typeof ACTIVITY_ROLES)[number];

export interface Activity {
  id: number; taskId: number; type: ActivityType; actor: Actor;
  fromStatus: Status | null; toStatus: Status | null; body: string; createdAt: string;
  actorUserId: number | null; // the human user behind a 'human' action; null for agent/system/legacy
  actorName: string | null;   // joined app_user.display_name for actorUserId; null when unattributed
  actorDelegate: string | null; // delegate token label when an agent acted for actorUserId (AF-202); null otherwise
  // Read-time derived attribution (core/src/activityAttribution.ts) — populated on TaskDetail.activity.
  // Optional so older servers, tests, and non-detail reads stay valid.
  stage?: Stage | null;
  role?: ActivityRole | null;
  agent?: 'codex' | 'claude' | 'antigravity' | null;
  model?: string | null;
}
export interface Link { id: number; taskId: number; kind: LinkKind; label: string; url: string; }

/** One activity row in the global (cross-task) feed the notifier consumes, joined to its task. */
export interface ActivityFeedRow {
  id: number; taskKey: string; taskTitle: string; workspace: string;
  type: ActivityType; actor: Actor; toStatus: Status | null; body: string; createdAt: string;
  actorDelegate: string | null;
}

export type NotificationEventType = 'in_review' | 'failed' | 'skip_listed' | 'supervisor_down' | 'queue_empty' | 'blocked' | 'setup_needed' | 'delivery_wait' | 'delivery_stalled' | 'quota';
export type AttentionReason = 'blocked' | 'review_ready' | 'attempts_exhausted' | 'setup_needed' | 'supervisor_unavailable' | 'delivery_stalled' | 'delivery_wait' | 'failed' | 'queue_empty' | 'quota';
export type NotificationOutboxState = 'pending' | 'failed' | 'succeeded' | 'permanently_failed';

export interface NotificationOccurrenceInput {
  key: string;
  stateKey?: string;
  eventType: NotificationEventType;
  reason: AttentionReason;
  target: string;
  taskKey?: string | null;
  text: string;
  active?: boolean;
}

export interface CaptureNotificationsInput {
  sourceCursor: number;
  destinations: string[];
  maxAttempts: number;
  occurrences: NotificationOccurrenceInput[];
  /** What the caller remembers about these occurrences (app_kv), written in the same transaction. */
  state?: { key: string; value: string };
  now?: string;
}

export interface AttentionOccurrence {
  id: number; key: string; stateKey: string | null; eventType: NotificationEventType;
  reason: AttentionReason; target: string; taskKey: string | null; text: string;
  firstSeenAt: string; lastSeenAt: string; resolvedAt: string | null; snoozedUntil: string | null;
}

export interface NotificationOutboxEntry {
  id: number; occurrenceId: number; destination: string; text: string;
  state: NotificationOutboxState; attempts: number; maxAttempts: number;
  nextAttemptAt: string; lastError: string | null; sentAt: string | null;
  createdAt: string; updatedAt: string; eventType: NotificationEventType;
  reason: AttentionReason; target: string; taskKey: string | null;
}

/** An outbox row as the board UI sees it: delivery state only. The destination (a webhook URL that
 *  usually embeds a secret) and the payload text (already on the occurrence) never leave core here. */
export interface AttentionDelivery {
  id: number; occurrenceId: number; state: NotificationOutboxState; attempts: number; maxAttempts: number;
  nextAttemptAt: string; lastError: string | null; sentAt: string | null; updatedAt: string;
}

export interface OpenAttention { occurrences: AttentionOccurrence[]; outbox: AttentionDelivery[]; }

export interface SettleNotificationInput {
  ok: boolean; now?: string; retryAt?: string; error?: string;
}

export interface Attachment { id: number; taskId: number; filename: string; mime: string; size: number; }

/** Compact task identity used for the two directions of the dependency graph in TaskDetail. */
export interface TaskReference {
  key: string; title: string; status: Status; workspace: string;
}

/** One agent-reported milestone in a live session's small rolling feed. */
export interface AgentMilestone { msg: string; at: string; }

/**
 * A currently-running agent, as surfaced to the Live view / drawer. Derived from the
 * `agent_session` live row joined to its task; only sessions with ended_at IS NULL appear.
 * Ephemeral current-state (not history) — gone when the session ends.
 */
export interface AgentSessionView {
  agentSessionId: number;          // names this session in a reassign
  key: string; title: string; status: Status; workspace: string; stage: Stage;
  label: string | null;            // the claimant/worker label (session identity)
  host: string | null;             // the machine the worker runs on (null = not reported)
  phase: string | null;            // latest milestone message
  phaseAt: string | null;          // when the latest milestone arrived
  recent: AgentMilestone[];        // small rolling feed (latest last)
  tokensIn: number | null; tokensOut: number | null; // agent-reported, so-far
  startedAt: string;               // claim time
  heartbeatAt: string;             // last-seen-alive (claim / progress / dispatcher tick)
}

/** Which agent CLI produced a transcript. */
export type TranscriptEngine = 'claude' | 'codex' | 'antigravity';

/**
 * One normalized block of an agent session transcript, parsed from the engine's raw JSONL
 * (see src/transcript.ts). A flat discriminated union on `kind` so it crosses the HTTP/JSON
 * boundary cleanly and the client renders by switching on `kind`. `id` is `<line-uuid>:<index>`,
 * stable across live polls so the client dedups; `sidechain` marks subagent (Task tool) work.
 */
export interface TranscriptBlockBase { id: string; role: 'user' | 'assistant'; at: string | null; sidechain: boolean; }
export type TranscriptBlock =
  | (TranscriptBlockBase & { kind: 'text' | 'thinking'; text: string })
  | (TranscriptBlockBase & { kind: 'bash'; command: string; description: string | null; stdout: string | null; stderr: string | null; exitCode: number | null; isError: boolean; truncated: boolean })
  | (TranscriptBlockBase & { kind: 'tool'; name: string; input: string; result: string | null; isError: boolean; truncated: boolean })
  | (TranscriptBlockBase & { kind: 'image'; note: string });

/**
 * A task's agent transcript as surfaced to the drawer — live while the session runs, then the
 * persisted artifact after it ends. `state`: 'live' = streaming from the running session's tail
 * buffer; 'final' = the persisted full transcript; 'none' = nothing captured (legacy/doc-stage
 * tasks), so the UI hides the section. Derived (parsed) at read time — there is no block table.
 */
export interface TranscriptResponse {
  state: 'live' | 'final' | 'none';
  engine: TranscriptEngine | null;
  attempt: number | null;
  bytes: number | null; // uncompressed transcript size, for the UI size badge
  blocks: TranscriptBlock[];
}

export type SupervisorKind = 'dispatcher' | 'reviewer' | 'watcher' | 'intake';

/**
 * A headless supervisor (dispatcher/reviewer) as surfaced to the health view. Current-state,
 * derived from the `supervisor_heartbeat` row each one upserts every poll; `healthy` is computed
 * at read time from last-seen vs. the supervisor's own poll interval. Ephemeral — a supervisor
 * that never starts simply has no row.
 */
export interface SupervisorView {
  name: string; kind: SupervisorKind;
  workspaces: string[];      // workspace slugs this supervisor serves
  inFlight: number;          // live sessions right now
  capacity: number;          // max concurrent it will run
  pollSeconds: number | null; // its poll interval (drives the staleness threshold)
  polls: number;             // cumulative poll cycles since it started
  version: string | null;    // the build it runs, as it last reported (null = not reported)
  host: string | null;       // the machine it runs on (null = not reported)
  startedAt: string;
  lastSeenAt: string;
  healthy: boolean;          // beat within HEALTHY_MISSED_POLLS × pollSeconds (else it's down)
  staleSeconds: number;      // seconds since the last heartbeat
}

/** Which supervisor session a usage report came from: a dispatcher worker, or a reviewer's
 *  review, change-visualization or PR-feedback evaluation. Null on a report = unattributed
 *  (recorded before migration #36, or by a caller that does not say). */
export const AGENT_ROLES = ['worker', 'review', 'visualization', 'feedback'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/** Recorded usage grouped by inferred pipeline stage, session role, reported agent engine, and model. */
export interface TaskTokenUsage {
  stage: Stage | null;
  role: AgentRole | null;
  agent: 'codex' | 'claude' | 'antigravity' | null;
  model: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;   // null = no priced report in this row
  costEstimated: boolean;   // part of costUsd was estimated after the fact (estimatePastCosts)
}

/** One model's share of a task's cost. */
export interface TaskModelCost { model: string | null; costUsd: number; estimated: boolean; }

/** One session role's share of a task's cost (null = unattributed reports). */
export interface TaskRoleCost { role: AgentRole | null; costUsd: number; estimated: boolean; }

/** Per-task metrics: stage walk over the activity log + worker-reported token aggregate. */
export interface TaskMetricsView {
  queueMin: number; workMin: number; reviewMin: number; blockedMin: number; deliveringMin: number;
  rounds: number; reopened: boolean; claimCount: number; doneAt: string | null;
  model: string | null; tokensIn: number | null; tokensOut: number | null; costUsd: number | null;
  /** Task detail only; omitted by older servers and analytics summaries. */
  tokenBreakdown?: TaskTokenUsage[];
  costByModel?: TaskModelCost[]; // priced cost per model, most expensive first
  costByRole?: TaskRoleCost[];   // priced cost per session role, in AGENT_ROLES order, unattributed last
  costEstimated?: boolean;       // part of costUsd was estimated after the fact
}

export interface TaskDetail extends Task {
  activity: Activity[]; links: Link[]; attachments: Attachment[];
  dependencies: TaskReference[]; // prerequisites this task waits for
  dependents: TaskReference[]; // tasks blocked by this task
  repoPath: string;
  branch: string | null; // server-named feature branch, set on the first implementation-stage claim; null before then
  plan: string | null; // the plan stage's deliverable; null until that stage submits
  // human's original spec/acceptance criteria, snapshotted before the description stage rewrote them;
  // null when no description-stage rewrite happened (implementation-only and legacy tasks)
  originalSpec: string | null;
  originalAcceptanceCriteria: string | null;
  // the claimed task's workspace discipline (migration #12), carried into the claim payload + reviewer
  policy: string | null;        // free-text engineering standards the work must satisfy
  verifyCommand: string | null; // command the implementation/harden stage must run and pass before handoff
  baseInstallCommand?: string | null; // see Workspace; absent from an older server
  // change visualization (migration #16): a self-contained HTML overview attached during review.
  // hasVisualization gates the drawer button; the HTML itself is fetched on demand from
  // GET /api/tasks/:key/visualization (kept off TaskDetail — it's tens of KB).
  hasVisualization: boolean;
  visualizationGeneratedAt: string | null;
  visualizationRevision?: ReviewRevision | null; // the submission the visualization was attached under
  // the current stage's latest submission (migration #30); null for historical tasks / before
  // the stage's first submit. Optional so older servers' payloads still type.
  submission?: SubmissionSummary | null;
  metrics: TaskMetricsView;
  // the implementing agent's claim per acceptance criterion from the latest result
  // (criteria-claims/v1, src/criteriaClaims.ts); null when that result reported none.
  // Always set by the board; optional so older servers' payloads still type.
  criteriaClaims?: CriterionClaim[] | null;
  // runner runs, worker `verify:` reports and provider checks in one list (verificationEvidence).
  // Always set by the board; optional so older servers' payloads still type.
  evidence?: EvidenceItem[];
  // worker models recorded on this task's executions (for cross-model review exclusion).
  authorModels?: AuthorModelsSummary;
}

export type EvidenceSourceKind = 'runner' | 'reported' | 'provider';
export type EvidenceState = 'passed' | 'failed' | 'errored' | 'timed_out' | 'stale' | 'unverified';
/** One piece of verification evidence: where it came from, what it says about the current revision. */
export interface EvidenceItem {
  source: EvidenceSourceKind; state: EvidenceState;
  headSha: string | null; // the commit it describes, when known; null for a worker's own report
  at: string;             // when it was recorded (run finish, comment, last provider poll)
  label: string;          // the command, the reported outcome, or the check name
  exact?: boolean;        // runner only: ran on exactly the submitted commit, with nothing uncommitted
}

/** The implementing agent's claim for one acceptance criterion (id AC1…ACn from parseAcceptanceCriteria). */
export interface CriterionClaim { id: string; claim: string }

export interface CreateTaskInput {
  title: string; spec: string;
  acceptanceCriteria?: string | undefined; // required unless stage is 'description' (that stage writes them)
  stage?: Stage | undefined; // default 'implementation' — clients opt into the pipeline explicitly
  kind?: TaskKind | undefined; // default 'code'; 'pr-review' for an imported PR-review task
  links?: LinkInput[] | undefined; // links attached at creation (a PR-review task requires a head-branch link; the pr link is optional)
  workspace?: string | undefined;
  targetHost?: string | null | undefined; // worker host override (#43); null/blank = follow the workspace
  actor?: Actor | undefined; // caller-set attribution for the seed activity; default 'human' (not part of createTaskSchema)
}
export interface CreateWorkspaceInput { name: string; repoPath: string; }
// null clears the field, undefined leaves it untouched (matches the PATCH semantics in the web layer).
// repoPath is a defining field: a string re-points the workspace; it is never null.
export interface UpdateWorkspaceInput {
  repoPath?: string | undefined; policy?: string | null | undefined; verifyCommand?: string | null | undefined; pat?: string | null | undefined;
  baseInstallCommand?: string | null | undefined; // null or blank clears it
  // the full override set (only keys to override; a blank/omitted key inherits the global default);
  // replaces the stored map. Present-but-empty ({}) clears all overrides.
  promptOverrides?: Record<string, string> | undefined;
  // the ADO work-item import settings (defaults fill omitted keys); null clears them
  adoSync?: AdoSyncSettingsInput | null | undefined;
  // repository profile: null (or an empty requiredChecks list) clears back to the legacy default
  baseBranch?: string | null | undefined;
  requiredChecks?: string[] | null | undefined;
  ciMode?: CiMode | null | undefined;
  // watcher PR creation for this workspace; null follows the watcher config
  createPullRequests?: boolean | null | undefined;
  // watcher commit-status attestation for proven local verifications; null / false = off
  publishVerificationStatus?: boolean | null | undefined;
  // draft PR at review; null / false = off
  draftAtReview?: boolean | null | undefined;
  verifyMerge?: boolean | null | undefined;
  // worker host default (#43); null or blank clears it
  targetHost?: string | null | undefined;
}
export interface UpdateTaskInput { title?: string; spec?: string; acceptanceCriteria?: string; workspace?: string; stakeholderSummary?: string | null; targetHost?: string | null; }
export interface AgentUpdateTaskInput { title?: string; spec?: string; acceptanceCriteria?: string; }
export interface LinkInput { kind: LinkKind; label: string; url: string; }
export interface SubmitResultInput {
  summary: string;
  /** Optional brief non-technical summary (implementation stage) written back to Azure DevOps when done. */
  stakeholderSummary?: string | undefined;
  executionId?: string | undefined;
  /** The claimedAt value from the worker's current claim; rejects late submissions from an old execution. */
  claimAt?: string | undefined;
  links?: LinkInput[];
  // stage deliverables — required/forbidden per the task's stage (see ops/submitResult.ts):
  spec?: string | undefined;               // description stage: the rewritten feature description
  acceptanceCriteria?: string | undefined; // description stage: verifiable acceptance criteria
  plan?: string | undefined;               // plan stage: the implementation plan
  verification?: string | undefined;       // implementation/harden: reported outcome of the workspace verify command
  criteria?: CriterionClaim[] | undefined;   // implementation: the agent's claim per acceptance criterion
  revision?: SubmissionRevisionInput | undefined; // implementation: the pushed head/base SHA, resolved at the git boundary
}
export const BASE_OUTCOMES = ['failed', 'passed', 'not_run'] as const;
export type BaseOutcome = (typeof BASE_OUTCOMES)[number];
/** The same command on the task's base commit, for a failed run; outcome null = not known (yet).
 *  'not_run' = nothing was shown: a setup, time or start problem, named in `reason`. */
export interface BaseCheck {
  sha: string; installCommand: string | null; outcome: BaseOutcome | null; reason: string | null; exitCode: number | null; log: string | null;
}
export interface RecordBaseCheckInput {
  executionId: string; verificationId: number; outcome: BaseOutcome; reason?: string | null; exitCode?: number | null; log: string;
}
/** What a submission shows, or only claims, about a failure being older than its change. */
export interface BaseMark {
  kind: 'fails' | 'passes' | 'claimed' | 'claimed_passes' | 'not_run' | 'not_checked';
  text: string; reason: string | null; runLog?: string; baseLog?: string; // the end of both logs, on the task detail
}
export const VERIFICATION_STATUSES = ['passed', 'failed', 'errored', 'timed_out'] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];
/** A verify-command run the runner captured for one task execution (migration #33). */
export interface Verification {
  id: number; taskKey: string; executionId: string; command: string; status: VerificationStatus;
  exitCode: number | null; headBefore: string | null; headAfter: string | null;
  cleanBefore: boolean | null; cleanAfter: boolean | null; log: string; truncated: boolean;
  startedAt: string; finishedAt: string;
  /** The submission the run was bound to at submit; null until then. */
  submissionId: number | null;
  /** Whether the run proves the bound submission's exact commit; null until bound. */
  validForRevision: boolean | null;
  base: BaseCheck | null;
}
export interface RecordVerificationInput {
  executionId: string; command: string; status: VerificationStatus;
  exitCode?: number | null; headBefore?: string | null; headAfter?: string | null;
  cleanBefore?: boolean | null; cleanAfter?: boolean | null; log: string; truncated: boolean;
  /** Default to the board's clock when the runner does not report them. */
  startedAt?: string; finishedAt?: string;
  /** What a base run would test, and the setup (kind of computer, installed files) it is compared by. The answer's `base` carries a known result. */
  base?: { sha: string; installCommand: string | null; setup: string[] };
}
export interface AddTaskMetricsInput {
  model?: string; tokensIn?: number; tokensOut?: number; costUsd?: number; reportedBy?: string; executionId?: string;
  role?: AgentRole;
  /** The cached part of `tokensIn`. When present and no `costUsd` came with the report, the board
   *  prices it from `model_prices` (Antigravity reports tokens only, and exports no OTel). */
  tokensCached?: number;
}
export interface AddCommentInput {
  actor: Actor; body: string; actorUserId?: number | null; actorDelegate?: string | null; executionId?: string | undefined;
  /** false = a review in this comment approves nothing, whatever run it names. An adapter sets it from what
   *  it knows about the caller; a request may only decline. Absent = the run alone decides (direct database). */
  mayApprove?: boolean | undefined;
}
export interface AddAttachmentInput { filename: string; mime: string; dataBase64: string; }

export const ATTACHMENT_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;

export const RECENT_ACTIVITY_LIMIT = 50;
export const KEY_PREFIX = 'AF';
export const DEFAULT_WORKSPACE = 'default';
