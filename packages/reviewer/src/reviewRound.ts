import { z } from 'zod';
import { reviewSubmissionFingerprint, parseAiReviewComment, type AiReviewFinding, type ReviewRevision, type TaskDetail } from '@agentfactory/core';
import type { ReviewEngine, ReviewerProfile } from './config.js';
import { ensureMarker } from './review.js';
import type { ConsensusState } from './consensus.js';
import { extractReviewJson } from './reviewJson.js';

export interface ReviewRound {
  fingerprint: string;
  members: Array<{ profile: ReviewerProfile; prompt: string }>;
  results: Array<{ reviewer: string; body: string; findings: AiReviewFinding[] }>;
  consensus?: ConsensusState;
  deadlineMs?: number;
  revision?: { headSha: string; baseSha: string };
  /** The submission the round reviews (and the head it diffed) — stamped on the posted verdict. */
  bound?: ReviewRevision;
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

/** Fail closed: validate a reviewer's answer before marking or posting it. */
export function validateReview(body: string, engine: ReviewEngine): { body: string; findings: AiReviewFinding[] } {
  if (/^ai-review\/v2\b/i.test(body.trimStart())) throw new Error('invalid ai-review/v1 output');
  const { value, start, end } = extractReviewJson(body);
  const checked = outputSchema.safeParse(value);
  if (!checked.success) throw new Error(formatOutputError(checked.error));
  const jsonText = JSON.stringify(value);
  const canonical = parseAiReviewComment(`ai-review/v1\n\`\`\`json\n${jsonText}\n\`\`\``);
  const fenced = /```(?:json)?\s*$/i.test(body.slice(0, start)) && /^\s*```/.test(body.slice(end));
  const same = (text: string) => {
    try { const m = ensureMarker(text, engine), p = parseAiReviewComment(m); return p && canonical && JSON.stringify(p.findings) === JSON.stringify(canonical.findings) ? { body: m, findings: p.findings } : null; }
    catch { return null; }
  };
  const direct = same(fenced ? `${body.slice(0, start)}${jsonText}${body.slice(end)}` : `${body.slice(0, start)}\n\`\`\`json\n${jsonText}\n\`\`\`\n${body.slice(end)}`);
  if (direct) return direct;
  const prose = `${body.slice(0, start).replace(/```(?:json)?\s*$/i, '')}${body.slice(end).replace(/^\s*```/, '')}`.trim();
  const placed = same(`\`\`\`json\n${jsonText}\n\`\`\`${prose ? `\n\n${prose}` : ''}`);
  if (!placed) throw new Error('invalid ai-review/v1 output');
  return placed;
}

export function collectReview(round: ReviewRound, body: string): void {
  const member = round.members[round.results.length];
  if (!member) throw new Error('review round already complete');
  const { body: marked, findings } = validateReview(body, member.profile.engine);
  const { engine, model, reasoningEffort } = member.profile;
  const reviewer = `${engine}${model ? `/${model}` : ''}${reasoningEffort ? ` (${reasoningEffort})` : ''}`;
  round.results.push({ reviewer, body: marked, findings });
}

export function combinedReview(round: ReviewRound): string {
  if (round.results.length !== round.members.length) throw new Error('review round incomplete');
  const reviewer = round.results.map((r) => r.reviewer).join(' + ');
  const findings = round.results.flatMap((r) => r.findings.map((f) => ({ ...f, title: `[${r.reviewer}] ${f.title}` })));
  return [
    `ai-review/v1 - ${findings.length ? `${findings.length} findings` : 'clean'} (${reviewer})`,
    'All configured reviewers completed independently. Findings from each reviewer are retained.',
    '```json', JSON.stringify({ reviewer, verdict: findings.length ? 'findings' : 'clean', findings }), '```',
    ...round.results.map((r) => `\n### ${r.reviewer}\n${r.body}`),
  ].join('\n');
}
