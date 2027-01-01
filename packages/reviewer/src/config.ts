import { z } from 'zod';
import { boardSchema, otelConfigSchema, repoPathOverridesSchema, xorDbBoard } from '@agentfactory/core';

/**
 * The review engines the supervisor can drive. Codex is the default — an independent
 * second opinion on the (typically Claude) dispatcher's work; Claude and Antigravity (agy,
 * driven through core's ACP runner) are also supported.
 */
export const REVIEW_ENGINES = ['codex', 'claude', 'antigravity'] as const;
export type ReviewEngine = (typeof REVIEW_ENGINES)[number];

const reasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;
const reviewerProfileSchema = z.object({
  engine: z.enum(REVIEW_ENGINES),
  model: z.string().min(1).optional(),
  /** codex: `-c model_reasoning_effort=…`; claude: `--effort …`; antigravity: the ACP thought level. Omitted = the CLI's own default. */
  reasoningEffort: reasoningEffortSchema.optional(),
}).strict();
export type ReviewerProfile = z.infer<typeof reviewerProfileSchema>;

/**
 * `reviewer.config.json` schema. Defaults: Codex engine, a 60 s poll,
 * one review at a time, a 20 min per-review cap, 120k diff chars, two attempts.
 */
export const baseConfigSchema = z.object({
  /** Path to the agentfactory sqlite DB (read for in_review tasks, written via core's addComment).
   *  XOR with `board`. */
  db: z.string().min(1).optional(),
  /** Remote board (#46): url + a supervisor token (inline or via tokenEnv), or a plain service
   *  token without quota refunds. XOR with `db`. */
  board: boardSchema.optional(),
  /** workspace name → absolute machine-local clone path (diffs/fetches run against it). */
  repoPathOverrides: repoPathOverridesSchema.optional(),
  /** Stable supervisor identity for the health view (one heartbeat row per name). */
  name: z.string().min(1).default('reviewer'),
  /**
   * Workspace slugs to watch. OMIT to watch every workspace in the DB (opt-out model) —
   * re-read each tick, so a workspace created on the board is picked up with no config edit
   * or restart. When present, pins the reviewer to exactly these slugs (opt-in back-compat).
   */
  workspaces: z.array(z.string().min(1)).min(1).optional(),
  /** Workspace slugs to never watch — the opt-out list, applied whether or not `workspaces` is set. */
  excludeWorkspaces: z.array(z.string().min(1)).default([]),
  /** Which CLI runs the review. */
  engine: z.enum(REVIEW_ENGINES).default('codex'),
  /** Optional model override passed to the engine (codex `-m`, claude `--model`). */
  model: z.string().min(1).optional(),
  /** Ordered independent reviews of each submission; one combined verdict is posted. */
  reviewers: z.array(reviewerProfileSchema).min(1).refine(
    (profiles) => new Set(profiles.map((p) => JSON.stringify([p.engine, p.model ?? null]))).size === profiles.length,
    'reviewers must have distinct engine/model pairs',
  ).optional(),
  /** Opt-in discussion: one rebuttal exchange and an overall attempt deadline. */
  consensus: z.object({ enabled: z.boolean().default(false), totalMinutes: z.number().positive().max(120).default(30),
    maxPromptChars: z.number().int().min(1000).max(2000000).default(500000) }).strict().optional(),
  /** Queue poll interval, seconds. */
  pollSeconds: z.number().positive().default(60),
  /** Max concurrent review sessions per workspace. */
  maxConcurrent: z.number().int().positive().default(1),
  /** Hard wall-clock cap per review before the supervisor kills it. */
  reviewMinutes: z.number().positive().default(20),
  /** The diff is truncated to this many chars before going into the prompt (0 = no limit). */
  maxDiffChars: z.number().int().nonnegative().default(120000),
  /** Attempts a task gets before it is skip-listed (left for a human). */
  maxAttempts: z.number().int().positive().default(2),
  /**
   * Auto-generated change visualization (#16 storage): before reviewing an in_review
   * implementation task, spawn one extra one-shot engine session that authors the
   * self-contained HTML change-overview and attach it to the board. `engine`/`model`
   * default to the top-level review engine/model. Failures are log-only (their attempt
   * budget is per submission, separate from the review budget).
   */
  visualization: z
    .object({
      enabled: z.boolean().default(true),
      engine: z.enum(REVIEW_ENGINES).optional(),
      model: z.string().min(1).optional(),
    })
    .strict()
    .default({}),
  /**
   * Optional OpenTelemetry export. When set, each spawned review (and visualization) exports its
   * token usage to the board's `/v1/logs`, attributed to the task — the same wiring as the
   * dispatcher's workers (`claudeOtelEnv` / `codexOtelOverride` in core).
   */
  otel: otelConfigSchema.optional(),
});

/** The base schema plus the db/board XOR. Kept separate because ZodEffects cannot be
 *  `.extend`ed — sibling branches extend `baseConfigSchema` and re-apply `xorDbBoard`. */
export const configSchema = baseConfigSchema.superRefine(xorDbBoard).superRefine((config, ctx) => {
  if (config.consensus?.enabled && ((config.reviewers?.length ?? 0) < 2 || (config.reviewers?.length ?? 0) > 8)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reviewers'], message: 'consensus requires 2–8 distinct reviewer profiles' });
  }
});

export type ReviewerConfig = z.infer<typeof baseConfigSchema>;

/** Validate a parsed config object, applying defaults. Throws a ZodError on bad input. */
export function parseConfig(raw: unknown): ReviewerConfig {
  return configSchema.parse(raw);
}

/** Load + validate the config file via an injected reader (production passes `fs.readFileSync`). */
export function loadConfig(path: string, readFile: (p: string) => string): ReviewerConfig {
  return parseConfig(JSON.parse(readFile(path)));
}

/** Startup note for a board-mode token: silent for a supervisor token, a note for a plain service token. */
export function boardTokenNotice(id: { label: string; supervisor: boolean }): string | null {
  if (id.supervisor) return null;
  return `[reviewer] board token '${id.label}' is a plain service token: reviews are published, but they approve nothing automatically, and an attempt stopped by the provider's quota is not given back. For both, use a token made with: npm run token -- --label reviewer --supervisor`;
}
