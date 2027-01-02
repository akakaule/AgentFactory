import { z } from 'zod';
export const StatusEnum = z.enum(['backlog', 'queued', 'in_progress', 'in_review', 'delivering', 'done', 'blocked', 'cancelled']);
export const workspaceSlug = z
  .string()
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'workspace name must be a lowercase slug (a-z, 0-9, dashes; starts alphanumeric)');
export const workspaceBody = z.object({ name: workspaceSlug, repoPath: z.string().min(1) });
// PATCH: policy/verifyCommand/pat may be a string (set), null (clear), or absent (leave); repoPath
// is a defining field (string re-points the workspace, never null). ≥1 field enforced by core.
// `pat` is the git-host credential (write-only — GET never returns it, only workspace.hasPat).
// `promptOverrides` is a full agent-prompt override map (unknown keys / blanks handled by core).
// `adoSync` is the Azure DevOps work-item import settings object (validated by core; null clears).
// `baseBranch` / `requiredChecks` / `ciMode` are the repository profile (null clears; core validates).
// `createPullRequests` turns watcher PR creation on/off for the workspace (null follows the watcher config).
// `publishVerificationStatus` publishes proven local runner verifications as `agentfactory/local-ci` commit statuses (null/false = off).
// `draftAtReview` makes the watcher open a draft PR when an implementation goes to review (GitHub only; null/false = off).
// `verifyMerge` checks that the requiredChecks passed on the merge commit of a merged PR (GitHub only; null/false = off).
// `targetHost` is the default worker host: only a dispatcher on that machine runs the workspace's workers (null/blank = any).
export const workspaceUpdateBody = z
  .object({
    repoPath: z.string().min(1).optional(), policy: z.string().nullable().optional(), verifyCommand: z.string().nullable().optional(), pat: z.string().nullable().optional(), promptOverrides: z.record(z.string(), z.string()).optional(), adoSync: z.record(z.string(), z.unknown()).nullable().optional(),
    baseBranch: z.string().nullable().optional(), requiredChecks: z.array(z.string()).nullable().optional(), ciMode: z.enum(['legacy', 'required', 'none']).nullable().optional(),
    createPullRequests: z.boolean().nullable().optional(),
    publishVerificationStatus: z.boolean().nullable().optional(),
    draftAtReview: z.boolean().nullable().optional(), verifyMerge: z.boolean().nullable().optional(),
    targetHost: z.string().max(200).nullable().optional(), baseInstallCommand: z.string().nullable().optional(),
  })
  .refine(
    (o) => o.repoPath !== undefined || o.policy !== undefined || o.verifyCommand !== undefined || o.pat !== undefined || o.promptOverrides !== undefined || o.adoSync !== undefined
      || o.baseBranch !== undefined || o.requiredChecks !== undefined || o.ciMode !== undefined || o.createPullRequests !== undefined || o.publishVerificationStatus !== undefined
      || o.draftAtReview !== undefined || o.verifyMerge !== undefined || o.targetHost !== undefined || o.baseInstallCommand !== undefined,
    'at least one field required (repoPath, policy, verifyCommand, pat, promptOverrides, adoSync, baseBranch, requiredChecks, ciMode, createPullRequests, publishVerificationStatus, draftAtReview, verifyMerge, targetHost, baseInstallCommand)',
  );
// Global agent system prompts: a map of prompt-key → text (a blank value clears that key). Keys are
// validated against the known set in core (setGlobalPrompts ignores unknown keys).
export const agentPromptsBody = z.record(z.string(), z.string());
export const engineSettingsBody = z.object({
  claude: z.object({ enabled: z.boolean() }).optional(),
  codex: z.object({ enabled: z.boolean() }).optional(),
  antigravity: z.object({ enabled: z.boolean() }).optional(),
}).strict();
export const StageEnum = z.enum(['description', 'plan', 'implementation']);
const LinkKindEnum = z.enum(['branch', 'pr', 'worktree', 'log', 'url']);
export const createBody = z.object({
  title: z.string().min(1), spec: z.string().min(1),
  acceptanceCriteria: z.string().min(1).optional(), // required unless stage 'description' — core's ValidationError → 400
  stage: StageEnum.optional(),
  kind: z.enum(['code', 'pr-review']).optional(),    // default 'code'; 'pr-review' for an imported PR-review task
  links: z.array(z.object({ kind: LinkKindEnum, label: z.string().min(1), url: z.string().min(1) })).optional(),
  workspace: z.string().min(1).optional(),
  targetHost: z.string().max(200).nullable().optional(), // worker host override; null/blank = follow the workspace
});
export const updateBody = z.object({
  title: z.string().min(1).optional(),
  spec: z.string().min(1).optional(),
  acceptanceCriteria: z.string().min(1).optional(),
  workspace: workspaceSlug.optional(),
  stakeholderSummary: z.string().nullable().optional(),
  targetHost: z.string().max(200).nullable().optional(),
});
export const commentBody = z.object({ body: z.string().min(1) });
const FullSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, 'headSha must be a full commit SHA');
// expectedRevision/reason acknowledge an intake assessment on backlog → queued; submissionId/headSha
// name the submission a human closing a review by status looked at (core refuses a replaced one).
export const statusBody = z.object({
  status: StatusEnum, note: z.string().optional(), expectedRevision: z.string().optional(), reason: z.string().optional(),
  submissionId: z.number().int().positive().optional(),
  headSha: FullSha.nullable().optional(),
});
/** The live session a reassign releases, as GET /api/agents names it. */
export const reassignBody = z.object({ agentSessionId: z.number().int().positive() });
/** The submission a person decided on and the ids of the cards they saw (GET /:key/look). */
const shownFields = {
  submissionId: z.number().int().positive().optional(),
  headSha: FullSha.nullable().optional(),
  cards: z.array(z.string().regex(/^(?:diff-)?[0-9a-f]{16}$/, 'not the id of a card')).max(100).optional(),
};
export const feedbackBody = z.object({ feedback: z.string().min(1), ...shownFields });
/** Answer a blocked task: a decision/v1 option id, free text, or both (core requires one). */
export const answerBody = z.object({ optionId: z.string().min(1).max(20).optional(), answer: z.string().max(4000).optional() });
// Approve: the human's reason for approving over must-fix issues or open decisions (core decides
// when one is required). Blank normalizes to absent so core's message, not zod's, explains it.
export const approveBody = z.object({
  reason: z.string().max(2000, 'reason must be at most 2000 characters').transform((s) => s.trim() || undefined).optional(),
  ...shownFields, // core refuses a superseded or moved revision
});
// Deliberate human break-glass close for an implementation review whose work landed externally
// (e.g. a branch moved and was merged directly on GitHub/ADO, leaving the board submission stale).
export const markDoneBody = z.object({
  reason: z.string().max(2000, 'reason must be at most 2000 characters').transform((s) => s.trim()),
  prUrl: z.string().max(2000).transform((s) => s.trim() || undefined).optional(),
  submissionId: z.number().int().positive().optional(),
  headSha: FullSha.nullable().optional(),
});
// "Mark reviewed" for a pr-review: an optional review body captured for the PR (empty = closed with no comment).
export const prReviewedBody = z.object({ review: z.string().optional() });
// A human's PR-review comment forwarded onto a delivering task for critical evaluation.
export const prFeedbackBody = z.object({ feedback: z.string().min(1), author: z.string().optional(), url: z.string().optional() });
export const listQuery = z.object({ status: StatusEnum.optional(), workspace: z.string().min(1).optional(), archived: z.enum(['true', 'false']).optional(), delivery: z.enum(['true', 'false']).optional() });
export const archiveAllBody = z.object({ workspace: z.string().min(1).optional() });
export const attentionSnoozeBody = z.object({ until: z.string().min(1) });
export const intakeOverrideBody = z.object({ expectedRevision: z.string().min(1), reason: z.string().optional() });
const FailureTriageCategoryEnum = z.enum(['access', 'configuration', 'infrastructure', 'build_test', 'agent_execution', 'delivery', 'unknown']);
export const failureTriageFeedbackBody = z.object({
  sourceActivityId: z.number().int().positive(),
  action: z.enum(['confirm', 'correct']),
  shownCategory: FailureTriageCategoryEnum,
  category: FailureTriageCategoryEnum.optional(),
  note: z.string().max(2000).optional(), // core enforces the 500-char bound on the trimmed note
});
export const failureTriageHistoryQuery = z.object({
  beforeId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export const activityIdParam = z.object({ activityId: z.coerce.number().int().positive() });
export const attachmentBody = z.object({
  filename: z.string().min(1),
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  dataBase64: z.string().min(1),
});
export const metricsBody = z.object({
  model: z.string().min(1).optional(),
  tokensIn: z.number().int().nonnegative().optional(),
  tokensOut: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  reportedBy: z.string().min(1).optional(),
}); // ≥1 metric field is enforced by core's ValidationError → 400
