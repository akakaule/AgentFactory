import { z } from 'zod';
import { ValidationError } from './errors.js';
import { AGENT_ROLES, ATTACHMENT_MIMES, BASE_OUTCOMES, CI_MODES, VERIFICATION_STATUSES } from './types.js';
import { AGENT_PROMPT_KEYS } from './agentPrompts.js';
import { adoSyncSettingsSchema } from './adoSync.js';
import { isSafeRef } from './git.js';
import { sanitizeHost } from './host.js';

const nonEmpty = z.string().trim().min(1);
const workspaceSlug = z
  .string()
  .max(64, 'workspace name must be at most 64 characters')
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'workspace name must be a lowercase slug (a-z, 0-9, dashes; starts alphanumeric)');

const stageEnum = z.enum(['description', 'plan', 'implementation']);

const linkInput = z.object({ kind: z.enum(['branch', 'pr', 'worktree', 'log', 'url']), label: nonEmpty, url: nonEmpty });

// A worker host: sanitized like every reported host (host.ts); blank or null clears it.
const hostInput = z.string().max(200).nullable().transform((h) => sanitizeHost(h));
export const createTaskSchema = z
  .object({
    title: nonEmpty, spec: nonEmpty,
    acceptanceCriteria: nonEmpty.optional(),
    stage: stageEnum.optional(),
    kind: z.enum(['code', 'pr-review']).optional(), // default 'code'; 'pr-review' for an imported PR-review task
    links: z.array(linkInput).optional(),           // attached at creation (a PR-review task requires a branch link; pr link optional — see superRefine)
    workspace: workspaceSlug.optional(),
    targetHost: hostInput.optional(),
  })
  .superRefine((o, ctx) => {
    // the description stage writes the acceptance criteria; every other entry point must bring them
    if (o.stage !== 'description' && o.acceptanceCriteria === undefined)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'acceptanceCriteria is required unless stage is description' });
    // a pr-review task's only functional input is the remote branch to review: the diff route and
    // reviewer fetch+diff `origin/<branch link label>`. Require that branch link at creation (the
    // `pr` link — a deep-link to the PR/MR page — stays optional context).
    if (o.kind === 'pr-review' && !(o.links ?? []).some((l) => l.kind === 'branch'))
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a pr-review task requires a branch link (the remote branch to review)' });
    // a pr-review is diff-based and never implemented, so it must enter at the implementation stage
    // (its only one): a doc stage would make "Mark reviewed" advance + re-queue it instead of closing.
    if (o.kind === 'pr-review' && o.stage !== undefined && o.stage !== 'implementation')
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `a pr-review task cannot enter at the '${o.stage}' stage — it is reviewed, not implemented` });
  });
export const createWorkspaceSchema = z.object({ name: workspaceSlug, repoPath: nonEmpty });
// policy / verifyCommand: a trimmed non-empty string sets it, null clears it, absence leaves it.
// Empty/whitespace-only strings normalise to null so "save blank" clears rather than stores "".
const clearable = z
  .string()
  .transform((s) => (s.trim().length === 0 ? null : s.trim()))
  .nullable();
// promptOverrides: a map of agent-prompt keys → text; unknown keys are rejected, blank values dropped
// (so a blank textarea inherits the global default), yielding a cleaned AgentPrompts to store.
const promptOverridesInput = z
  .record(z.string(), z.string())
  .refine((o) => Object.keys(o).every((k) => (AGENT_PROMPT_KEYS as readonly string[]).includes(k)), 'unknown agent prompt key')
  .transform((o) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(o)) { const t = v.trim(); if (t !== '') out[k] = t; }
    return out;
  });
// baseBranch: clearable like policy, and it reaches git as a ref — so it must pass the SAFE_REF guard.
const baseBranchInput = clearable.refine((s) => s === null || isSafeRef(s), 'baseBranch must be a valid branch name');
// requiredChecks: check names, trimmed, blanks dropped, de-duplicated; an empty list clears (null).
const requiredChecksInput = z
  .array(z.string().max(200, 'a required check name must be at most 200 characters'))
  .max(50, 'at most 50 required checks')
  .nullable()
  .transform((a) => {
    if (a === null) return null;
    const out = [...new Set(a.map((s) => s.trim()).filter((s) => s !== ''))];
    return out.length > 0 ? out : null;
  });
export const updateWorkspaceSchema = z
  // repoPath is a defining field (never cleared to null — a workspace must point somewhere), so it
  // takes nonEmpty; policy/verifyCommand/pat are clearable. Name is intentionally not editable here.
  .object({
    repoPath: nonEmpty.optional(), policy: clearable.optional(), verifyCommand: clearable.optional(), pat: clearable.optional(), promptOverrides: promptOverridesInput.optional(), adoSync: adoSyncSettingsSchema.nullable().optional(),
    baseBranch: baseBranchInput.optional(), requiredChecks: requiredChecksInput.optional(), ciMode: z.enum(CI_MODES).nullable().optional(),
    createPullRequests: z.boolean().nullable().optional(),
    publishVerificationStatus: z.boolean().nullable().optional(),
    draftAtReview: z.boolean().nullable().optional(), verifyMerge: z.boolean().nullable().optional(),
    targetHost: hostInput.optional(), baseInstallCommand: clearable.optional(),
  })
  .refine(
    (o) => o.repoPath !== undefined || o.policy !== undefined || o.verifyCommand !== undefined || o.pat !== undefined || o.promptOverrides !== undefined || o.adoSync !== undefined
      || o.baseBranch !== undefined || o.requiredChecks !== undefined || o.ciMode !== undefined || o.createPullRequests !== undefined || o.publishVerificationStatus !== undefined
      || o.draftAtReview !== undefined || o.verifyMerge !== undefined || o.targetHost !== undefined || o.baseInstallCommand !== undefined,
    'at least one field required (repoPath, policy, verifyCommand, pat, promptOverrides, adoSync, baseBranch, requiredChecks, ciMode, createPullRequests, publishVerificationStatus, draftAtReview, verifyMerge, targetHost, baseInstallCommand)',
  );
export const updateTaskSchema = z
  .object({ title: nonEmpty.optional(), spec: nonEmpty.optional(), acceptanceCriteria: nonEmpty.optional(), workspace: workspaceSlug.optional(), stakeholderSummary: clearable.optional(), targetHost: hostInput.optional() })
  .refine((o) => Object.keys(o).length > 0, 'at least one field required');
export const agentUpdateTaskSchema = z
  .object({ title: nonEmpty.optional(), spec: nonEmpty.optional(), acceptanceCriteria: nonEmpty.optional() })
  .strict()
  .refine(
    (o) => o.title !== undefined || o.spec !== undefined || o.acceptanceCriteria !== undefined,
    'at least one of title, spec, acceptanceCriteria is required',
  );
/** A full git object id (SHA-1 or SHA-256), lowercase. */
export const gitSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, 'expected a full lowercase git commit SHA');
export const submitResultSchema = z.object({
  summary: nonEmpty,
  stakeholderSummary: nonEmpty.optional(),
  executionId: z.string().min(1).optional(),
  claimAt: nonEmpty.optional(),
  // stage deliverables; which are required/forbidden depends on the task's stage,
  // which the schema can't see — ops/submitResult.ts enforces the per-stage shape
  spec: nonEmpty.optional(),
  acceptanceCriteria: nonEmpty.optional(),
  plan: nonEmpty.optional(),
  verification: nonEmpty.optional(), // implementation stage: reported outcome of the workspace verify command
  // implementation stage: the agent's claim per acceptance criterion; ops/submitResult.ts checks
  // the ids against the task's parsed criteria (it can name the valid ones)
  criteria: z.array(z.object({
    id: z.string().trim().min(1).transform((s) => s.toUpperCase()),
    claim: z.string().trim().min(1, 'a criterion claim must not be blank').max(600, 'a criterion claim must be at most 600 characters'),
  }).strict()).optional(),

  links: z
    .array(z.object({ kind: z.enum(['branch', 'pr', 'worktree', 'log', 'url']), label: nonEmpty, url: nonEmpty }))
    .default([]),
  // implementation stage: the revision handed over, resolved by the submit guard's git boundary
  revision: z.object({ headSha: gitSha, baseSha: gitSha.nullable().optional(), source: z.enum(['origin', 'local']) }).strict().optional(),
});
export const commentSchema = z.object({ body: nonEmpty, executionId: z.string().min(1).optional() });
export const feedbackSchema = z.object({ feedback: nonEmpty });
export const taskMetricsSchema = z
  .object({
    executionId: z.string().min(1).optional(),
    model: nonEmpty.optional(),
    tokensIn: z.number().int().nonnegative().optional(),
    tokensOut: z.number().int().nonnegative().optional(),
    tokensCached: z.number().int().nonnegative().optional(),
    costUsd: z.number().nonnegative().optional(),
    reportedBy: nonEmpty.optional(),
    role: z.enum(AGENT_ROLES).optional(),
  })
  .refine(
    (o) => o.model !== undefined || o.tokensIn !== undefined || o.tokensOut !== undefined || o.costUsd !== undefined,
    'at least one metric field required (model, tokensIn, tokensOut, costUsd)',
  );

export const attachmentSchema = z.object({
  filename: nonEmpty,
  mime: z.enum(ATTACHMENT_MIMES),
  dataBase64: z.string(), // emptiness/size checked after decoding
});

export const recordVerificationSchema = z.object({
  executionId: z.string().min(1),
  command: z.string().min(1),
  status: z.enum(VERIFICATION_STATUSES),
  exitCode: z.number().int().nullable().optional(),
  headBefore: z.string().min(1).nullable().optional(),
  headAfter: z.string().min(1).nullable().optional(),
  cleanBefore: z.boolean().nullable().optional(),
  cleanAfter: z.boolean().nullable().optional(),
  log: z.string(),
  truncated: z.boolean(),
  startedAt: z.string().datetime().optional(),
  finishedAt: z.string().datetime().optional(),
  base: z.object({ sha: z.string().min(1), installCommand: z.string().min(1).nullable(), setup: z.array(z.string()) }).optional(),
});

export const recordBaseCheckSchema = z.object({
  executionId: z.string().min(1), verificationId: z.number().int(), outcome: z.enum(BASE_OUTCOMES),
  reason: z.string().nullable().optional(), exitCode: z.number().int().nullable().optional(),
  log: z.string().transform((s) => s.slice(-4000)),
});

export function parse<S extends z.ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const r = schema.safeParse(input);
  if (!r.success) throw new ValidationError(r.error.issues.map((i) => i.message).join('; '));
  return r.data;
}
