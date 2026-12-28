import { z } from 'zod';
import { reviewSubmissionFingerprint, parseAiReviewComment, normalizeChangeText, type AiReviewFinding, type ChangeText, type ReviewRevision, type TaskDetail } from '@agentfactory/core';
import type { ReviewEngine, ReviewerProfile } from './config.js';
import type { ConsensusState } from './consensus.js';
import { extractReviewJson } from './reviewJson.js';

export interface ReviewRound {
  fingerprint: string;
  members: Array<{ profile: ReviewerProfile; prompt: string; basePrompt?: string; partial?: boolean }>;
  results: Array<{ reviewer: string; body: string; findings: AiReviewFinding[] }>;
  /** Extracted per-reviewer before/after text, indexed by configuration order (never shown to peers). */
  changeTexts?: Array<ChangeText | null>;
  includeChange?: boolean;
  consensus?: ConsensusState;
  deadlineMs?: number;
  revision?: { headSha: string; baseSha: string };
  /** The submission the round reviews (and the head it diffed) — stamped on the posted verdict. */
  bound?: ReviewRevision;
  /** Reviewers skipped because of provider quota (named honestly in the posted verdict). */
  skipped?: Array<{ reviewer: string; reason: string }>;
}

/** Comments/telemetry do not supersede a submission; deliverable edits and result IDs do. */
export function reviewFingerprint(task: TaskDetail): string {
  return reviewSubmissionFingerprint(task);
}

const outputSchema = z.object({
  verdict: z.enum(['clean', 'findings']),
  findings: z.array(z.object({
    title: z.string().trim().min(1),
    severity: z.enum(['info', 'warning', 'error']).nullish(),
    file: z.string().nullish(), line: z.number().int().nullish(), detail: z.string().nullish(),
  })),
}).refine((v) => (v.verdict === 'clean') === (v.findings.length === 0), 'verdict contradicts findings');

/** Plain-word summary of an outputSchema failure without echoing arbitrary model text. */
function formatOutputError(err: z.ZodError): string {
  const issue = err.issues[0];
  if (!issue) return 'review JSON has an invalid shape';
  if (issue.code === 'custom') return issue.message;
  const [first, index, field] = issue.path;
  if (first === undefined) return 'review JSON must be an object';
  if (first === 'verdict') return 'missing or invalid verdict (expected clean or findings)';
  if (first === 'findings') {
    if (typeof index !== 'number') return 'missing or invalid findings array';
    if (field === undefined) return `finding #${index + 1} must be an object`;
    if (field === 'title') return `finding #${index + 1} is missing a non-empty title`;
    return `finding #${index + 1} has an invalid ${String(field)}`;
  }
  return 'review JSON has an invalid shape';
}

/** Fail closed: validate a reviewer's answer and publish marker, one JSON fence (without `change`), then remaining text. */
export function validateReview(body: string, engine: ReviewEngine): { body: string; findings: AiReviewFinding[]; change: ChangeText | null } {
  if (/^ai-review\/v2\b/i.test(body.trimStart())) throw new Error('invalid ai-review/v1 output');
  const { value, start, end } = extractReviewJson(body);
  const checked = outputSchema.safeParse(value);
  if (!checked.success) throw new Error(formatOutputError(checked.error));
  const { change: rawChange, ...cleanValue } = value as Record<string, unknown>;
  const parsedChange = normalizeChangeText(rawChange);
  const change = parsedChange ? { before: parsedChange.before, after: parsedChange.after } : null;
  const before = body.slice(0, start).replace(/^\s*ai-review\/v1[^\r\n]*\r?\n?/i, '').replace(/```(?:json)?[^\S\r\n]*\r?\n?$/i, '');
  const after = body.slice(end).replace(/^\r?\n?[^\S\r\n]*```[^\S\r\n]*/, '');
  const rest = [before.trim(), after.trim()].filter(Boolean).join('\n\n');
  const n = checked.data.findings.length;
  const head = n === 0 ? `ai-review/v1 - clean (${engine})` : `ai-review/v1 - ${n} findings (${engine})`;
  const marked = `${head}\n\`\`\`json\n${JSON.stringify(cleanValue)}\n\`\`\`${rest ? `\n\n${rest}` : ''}`;
  const parsed = parseAiReviewComment(marked);
  if (!parsed) throw new Error('invalid ai-review/v1 output');
  return { body: marked, findings: parsed.findings, change };
}

export function collectReview(round: ReviewRound, body: string, memberIndex?: number): void {
  const index = memberIndex ?? round.results.length;
  const member = round.members[index];
  if (!member) throw new Error('review round already complete');
  const { body: marked, findings, change } = validateReview(body, member.profile.engine);
  const { engine, model, reasoningEffort } = member.profile;
  const reviewer = `${engine}${model ? `/${model}` : ''}${reasoningEffort ? ` (${reasoningEffort})` : ''}`;
  round.results.push({ reviewer, body: marked, findings });
  round.changeTexts ??= Array.from({ length: round.members.length }, () => null);
  round.changeTexts[index] = change ? { ...change, ...(member.partial ? { partial: true } : {}) } : null;
}

/** First valid before/after text in configured reviewer order (never arrival order). */
export function selectRoundChangeText(round: ReviewRound): ChangeText | null {
  return round.changeTexts?.find((c): c is ChangeText => c !== null) ?? null;
}

export function combinedReview(round: ReviewRound): string {
  if (round.results.length !== round.members.length) throw new Error('review round incomplete');
  const reviewer = round.results.map((r) => r.reviewer).join(' + ');
  const findings = round.results.flatMap((r) => r.findings.map((f) => ({ ...f, title: `[${r.reviewer}] ${f.title}` })));
  const summary = round.skipped?.length
    ? `Completed reviewers: ${reviewer}. Skipped: ${round.skipped.map((s) => `${s.reviewer} (${s.reason})`).join(', ')}. Findings from each completed reviewer are retained.`
    : 'All configured reviewers completed independently. Findings from each reviewer are retained.';
  return [
    `ai-review/v1 - ${findings.length ? `${findings.length} findings` : 'clean'} (${reviewer})`,
    summary,
    '```json', JSON.stringify({ reviewer, verdict: findings.length ? 'findings' : 'clean', findings }), '```',
    ...round.results.map((r) => `\n### ${r.reviewer}\n${r.body}`),
  ].join('\n');
}
