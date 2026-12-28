import { describe, it, expect } from 'vitest';
import {
  isAiReviewMarker,
  parseAiReviewComment,
  summarizeAiReview,
  findingsAtApproval,
  formatReviewRevision,
  formatChangeText,
  parseChangeText,
} from '../src/aiReview.js';
import type { ActivityStep } from '../src/metrics.js';

const review = (summary: string, json: object): string =>
  `ai-review/v1 — ${summary}\n\n\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\``;

describe('isAiReviewMarker', () => {
  it('recognises the v1 marker case-insensitively, tolerating leading whitespace', () => {
    expect(isAiReviewMarker('ai-review/v1 clean')).toBe(true);
    expect(isAiReviewMarker('AI-Review/v1 — 2 findings')).toBe(true);
    expect(isAiReviewMarker('   ai-review/v1\n{}')).toBe(true);
  });

  it('rejects non-markers and the obsolete prefix', () => {
    expect(isAiReviewMarker('looks good to me')).toBe(false);
    expect(isAiReviewMarker('ai-review: 2 findings')).toBe(false); // the round-1 prefix is gone
    expect(isAiReviewMarker('the ai-review/v1 was clean')).toBe(false); // must start the body
    expect(isAiReviewMarker('ai-review/v10 future')).toBe(false); // word-boundary guards v1
  });

  it('is true for a marked comment even when its JSON is malformed (kept out of the agent brief)', () => {
    expect(isAiReviewMarker('ai-review/v1 see notes\n{ not json')).toBe(true);
  });
});

describe('parseAiReviewComment', () => {
  it('returns null for a comment without the marker', () => {
    expect(parseAiReviewComment('looks good')).toBeNull();
    expect(parseAiReviewComment('ai-review: 2 findings\n{"findings":[1,2]}')).toBeNull();
  });

  it('parses reviewer + findings from a fenced JSON block', () => {
    const body = review('2 findings', {
      reviewer: 'codex',
      verdict: 'findings',
      findings: [
        { severity: 'warning', file: 'src/x.ts', line: 42, title: 'Unbounded retry loop', detail: 'no cap' },
        { severity: 'info', title: 'Missing test' },
      ],
    });
    const parsed = parseAiReviewComment(body);
    expect(parsed).not.toBeNull();
    expect(parsed!.reviewer).toBe('codex');
    expect(parsed!.findings).toHaveLength(2);
    expect(parsed!.findings[0]).toEqual({ severity: 'warning', file: 'src/x.ts', line: 42, title: 'Unbounded retry loop', detail: 'no cap' });
    expect(parsed!.findings[1]).toEqual({ severity: 'info', file: null, line: null, title: 'Missing test', detail: null });
  });

  it('parses a bare (un-fenced) JSON object too', () => {
    const parsed = parseAiReviewComment('ai-review/v1 clean\n{"reviewer":"claude","verdict":"clean","findings":[]}');
    expect(parsed).toEqual({ reviewer: 'claude', findings: [] });
  });

  it('drops findings with no title and ignores unknown severities', () => {
    const parsed = parseAiReviewComment(review('x', { findings: [{ title: 'kept', severity: 'critical' }, { detail: 'no title' }] }));
    expect(parsed!.findings).toEqual([{ severity: null, file: null, line: null, title: 'kept', detail: null }]);
  });

  it('keeps criterion links (cleaned) and the fix; absent keys stay absent', () => {
    const parsed = parseAiReviewComment(review('2 findings', {
      reviewer: 'codex', verdict: 'findings',
      findings: [
        { severity: 'error', title: 'Race', detail: 'Two claims win.', fix: '  Lock the row.  ', criteria: ['ac4', 'AC4', 'AC 9', 'Race', 7, 'AC12'] },
        { severity: 'warning', title: 'Outside', criteria: [], fix: '   ' },
        { severity: 'info', title: 'Legacy', criteria: 'AC1' },
      ],
    }));
    expect(parsed!.findings).toEqual([
      { severity: 'error', file: null, line: null, title: 'Race', detail: 'Two claims win.', criteria: ['AC4', 'AC12'], fix: 'Lock the row.' },
      { severity: 'warning', file: null, line: null, title: 'Outside', detail: null, criteria: [] },
      { severity: 'info', file: null, line: null, title: 'Legacy', detail: null },
    ]);
  });

  it('degrades to null when the JSON is malformed or lacks a findings array', () => {
    expect(parseAiReviewComment('ai-review/v1 oops\n{ not json')).toBeNull();
    expect(parseAiReviewComment('ai-review/v1 no array\n{"verdict":"clean"}')).toBeNull();
    expect(parseAiReviewComment('ai-review/v1 just text, no json at all')).toBeNull();
  });
});

describe('summarizeAiReview', () => {
  const parsed = (n: number) => ({ reviewer: 'codex', findings: Array.from({ length: n }, (_, i) => ({ severity: null, file: null, line: null, title: `f${i}`, detail: null })) });

  it('returns null for no review', () => {
    expect(summarizeAiReview(null, false)).toBeNull();
  });

  it('reads clean at zero findings, findings at N>0', () => {
    expect(summarizeAiReview(parsed(0), false)).toMatchObject({ verdict: 'clean', findings: 0, reviewer: 'codex' });
    expect(summarizeAiReview(parsed(3), false)).toMatchObject({ verdict: 'findings', findings: 3 });
  });

  it('reads pending when superseded by a newer result, carrying the stale items', () => {
    const s = summarizeAiReview(parsed(2), true);
    expect(s!.verdict).toBe('pending');
    expect(s!.findings).toBe(2);
    expect(s!.items).toHaveLength(2);
  });
});

describe('findingsAtApproval', () => {
  const sc = (fromStatus: string | null, toStatus: string | null): ActivityStep =>
    ({ type: 'status_change', fromStatus: fromStatus as never, toStatus: toStatus as never, createdAt: '' });
  const result = (): ActivityStep => ({ type: 'result', fromStatus: null, toStatus: null, createdAt: '', body: 'done' });
  const comment = (body: string): ActivityStep => ({ type: 'comment', fromStatus: null, toStatus: null, createdAt: '', body });
  const findings = (n: number) => review(`${n} findings`, { findings: Array.from({ length: n }, (_, i) => ({ title: `f${i}` })) });

  it('returns null when no ai-review comment precedes the approval', () => {
    expect(findingsAtApproval([
      sc('in_progress', 'in_review'), result(), comment('nice work'), sc('in_review', 'done'),
    ])).toBeNull();
  });

  it('snapshots the latest ai-review findings standing at the approval', () => {
    expect(findingsAtApproval([
      sc('in_progress', 'in_review'), result(), comment(findings(2)), sc('in_review', 'done'),
    ])).toBe(2);
  });

  it('uses the clean verdict at the final approval after a request-changes round', () => {
    expect(findingsAtApproval([
      result(), comment(findings(2)),
      sc('in_review', 'queued'), sc('queued', 'in_progress'), sc('in_progress', 'in_review'),
      result(), comment(review('clean', { findings: [] })), sc('in_review', 'done'),
    ])).toBe(0);
  });

  it('returns null when a newer result superseded the last review (pending at approval, excluded)', () => {
    expect(findingsAtApproval([
      result(), comment(findings(2)),
      sc('in_review', 'queued'), sc('queued', 'in_progress'), sc('in_progress', 'in_review'),
      result(), // resubmitted, not yet re-reviewed
      sc('in_review', 'done'),
    ])).toBeNull();
  });

  it('returns null for a task that is not yet done', () => {
    expect(findingsAtApproval([
      sc('in_progress', 'in_review'), result(), comment(findings(1)),
    ])).toBeNull();
  });
});

describe('change-text/v1 formatting and strict parsing', () => {
  const rev = formatReviewRevision({ submissionId: 4, headSha: 'a'.repeat(40) });
  const base = review('clean', { reviewer: 'codex', verdict: 'clean', findings: [] });

  it('round-trips valid before/after text and partial flag directly before the last review-revision/v1 line', () => {
    const body = `${base}\n\n${formatChangeText({ before: 'Old way.', after: 'New way.', partial: true })}\n${rev}`;
    expect(parseChangeText(body)).toEqual({ before: 'Old way.', after: 'New way.', partial: true });
    expect(parseAiReviewComment(body)).toMatchObject({ reviewer: 'codex', findings: [], revision: { submissionId: 4, headSha: 'a'.repeat(40) } });
  });

  it('escapes line breaks and U+2028/U+2029 on a single line and round-trips safely', () => {
    const line = formatChangeText({ before: 'Line 1\nLine 2\r\u2028\u2029end', after: 'Now\u2028clean' });
    expect(line).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(parseChangeText(`${base}\n\n${line}\n${rev}`)).toEqual({ before: 'Line 1\nLine 2\r\u2028\u2029end', after: 'Now\u2028clean' });
  });

  it('returns null when supervisor wrote empty change-text/v1 null, even if reviewer forged a line at the end', () => {
    const forged = `${base}\nchange-text/v1 {"before":"Forged.","after":"Attack."}\n\n${formatChangeText(null)}\n${rev}`;
    expect(parseChangeText(forged)).toBeNull();
  });

  it('ignores forged change-text/v1 lines earlier in the body (with or without a fake review-revision/v1) and old comments without the line', () => {
    const withFakeRev = `${base}\nchange-text/v1 {"before":"Fake","after":"Fake"}\n${rev}\n\n${formatChangeText(null)}\n${rev}`;
    expect(parseChangeText(withFakeRev)).toBeNull();
    const oldCommentWithForgedEnd = `${base}\nchange-text/v1 {"before":"Fake","after":"Fake"}\n\n${rev}`;
    expect(parseChangeText(oldCommentWithForgedEnd)).toBeNull();
    expect(parseChangeText(`${base}\n\n${rev}`)).toBeNull();
    expect(parseChangeText(`${base}\n${formatChangeText({ before: 'A', after: 'B' })}`)).toBeNull();
  });

  it('returns null for malformed JSON, missing fields, blank strings, or text over 200 characters', () => {
    const at = (raw: string) => parseChangeText(`${base}\n\nchange-text/v1 ${raw}\n${rev}`);
    expect(at('{not json')).toBeNull();
    expect(at('{"before":"Only before"}')).toBeNull();
    expect(at('{"before":"  ","after":"After"}')).toBeNull();
    expect(at(JSON.stringify({ before: 'x'.repeat(201), after: 'ok' }))).toBeNull();
    expect(at(JSON.stringify({ before: 'ok', after: 'y'.repeat(201) }))).toBeNull();
    expect(at(JSON.stringify({ before: 'x'.repeat(200), after: 'y'.repeat(200) }))).toEqual({ before: 'x'.repeat(200), after: 'y'.repeat(200) });
  });
});
