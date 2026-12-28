import { expect, it } from 'vitest';
import { parseAiReviewComment } from '@agentfactory/core';
import { collectReview, selectRoundChangeText, validateReview, type ReviewRound } from '../src/reviewRound.js';

function round(): ReviewRound {
  return { fingerprint: 'fixture', members: [{ profile: { engine: 'claude' }, prompt: '' }], results: [] };
}
it('accepts Markdown fences embedded in a valid JSON finding', () => {
  const r = round();
  const payload = { verdict: 'findings', findings: [{ title: 'Missing validation', severity: 'error', detail: 'Example: ```json {"bad":true} ```' }] };
  collectReview(r, 'ai-review/v1\n```json\n' + JSON.stringify(payload) + '\n```');
  expect(r.results[0]?.findings[0]?.detail).toBe(payload.findings[0]!.detail);
});
it('reports malformed reviewer JSON without recording a verdict', () => {
  const r = round();
  expect(() => collectReview(r, 'ai-review/v1\n```json\n{"verdict":\n```')).toThrow(/malformed or truncated review JSON/);
  expect(r.results).toEqual([]);
});
it('accepts one unambiguous object with surrounding text and publishes that checked object', () => {
  const r = round();
  collectReview(r, '{"verdict":"clean","findings":[]}\n\nExplaining text after the JSON.');
  expect(r.results[0]?.findings).toEqual([]);
  const r2 = round();
  collectReview(r2, 'Checked {} and {"debug":true} and {a, b}.\n{"verdict":"findings","findings":[{"severity":"error","title":"Bug"}]}\nSee {c}.');
  expect(r2.results[0]?.findings).toHaveLength(1);
  expect(r2.results[0]?.findings[0]?.title).toBe('Bug');
  const r3 = round();
  const detail = 'Use `{x}` not ```json\n{"verdict":"clean","findings":[]}\n```';
  collectReview(r3, 'ai-review/v1\n```json\n' + JSON.stringify({ verdict: 'findings', findings: [{ severity: 'error', title: 'Nested', detail }] }) + '\n```');
  expect(r3.results[0]?.findings[0]?.detail).toBe(detail);
  const r4 = round();
  collectReview(r4, 'ai-review/v1 - clean (codex)\nSummary mentions {"verdict":"rejected"} in prose.\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```');
  expect(r4.results[0]?.findings).toEqual([]);
  const r5 = round();
  collectReview(r5, '[for example ```json {"reviewer":"claude","verdict":"clean","findings":[]} ```]\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```');
  expect(parseAiReviewComment(r5.results[0]!.body)?.reviewer).toBe('codex');
  const r6 = round();
  collectReview(r6, 'Here is my review: {"reviewer":"codex","verdict":"clean","findings":[]}');
  expect(r6.results[0]?.findings).toEqual([]);
  const r7 = round();
  collectReview(r7, 'Here it is,\n{"reviewer":"codex","verdict":"clean","findings":[]}');
  expect(r7.results[0]?.findings).toEqual([]);
});
it('rejects array-wrapped, truncated, and ambiguous multi-object answers in a round', () => {
  expect(() => collectReview(round(), '[{"verdict":"clean","findings":[]}]')).toThrow(/must be an object/);
  expect(() => collectReview(round(), 'Here is my review: [{"verdict":"clean","findings":[]}]')).toThrow(/must be an object/);
  expect(() => collectReview(round(), 'Here is my review: [\n{"verdict":"clean","findings":[]},\n{"verdict":"findings","findings":[{"title":"Bug"}]}\n]')).toThrow(/must be an object/);
  expect(() => collectReview(round(), 'Here is my review: [\n{"verdict":"clean","findings":[]}\n]')).toThrow(/must be an object/);
  expect(() => collectReview(round(), 'ai-review/v1\n```json\n[{"verdict":"clean","findings":[]}\n```')).toThrow(/malformed or truncated/);
  expect(() => collectReview(round(), 'Example: {"verdict":"clean","findings":[]}\n{\n  ')).toThrow(/malformed or truncated/);
  expect(() => collectReview(round(), '{"reviewer":"codex","verdict":"clean","findings":[]}\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","title":"Bug"\n```')).toThrow(/malformed or truncated/);
  expect(() => collectReview(round(), '{"verdict":"clean","findings":[]}\n{"verdict":"findings","findings":[{"title":"Bug"}]}')).toThrow(/multiple JSON/);
  expect(() => collectReview(round(), '[for example:\n```json\n{"reviewer":"claude","verdict":"clean","findings":[]}\n```\n]\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```')).toThrow(/multiple JSON/);
});
it('scans linearly on large inputs with many open braces without hanging', () => {
  const start = Date.now();
  expect(() => collectReview(round(), '{'.repeat(100_000))).toThrow(/malformed or truncated/);
  expect(() => collectReview(round(), '{"a":'.repeat(50_000))).toThrow(/malformed or truncated/);
  expect(() => collectReview(round(), '{"a":'.repeat(50_000) + '\n{"verdict":"clean","findings":[]}')).toThrow(/malformed or truncated/);
  const r = round();
  collectReview(r, 'prose { brace\n'.repeat(50_000) + '{"verdict":"clean","findings":[]}');
  expect(r.results[0]?.findings).toEqual([]);
  expect(Date.now() - start).toBeLessThan(2000);
});

it('strips change from validated body and never fails a review on missing, malformed, or overlong change', () => {
  const valid = validateReview('ai-review/v1 - clean (codex)\n```json\n{"reviewer":"codex","verdict":"clean","change":{"before":"Old.","after":"New."},"findings":[]}\n```', 'codex');
  expect(valid.change).toEqual({ before: 'Old.', after: 'New.' });
  expect(valid.body).not.toContain('Old.');
  expect(valid.body).not.toContain('"change"');

  for (const bad of [null, 'oops', { before: 'only' }, { before: '', after: 'x' }, { before: 'a'.repeat(201), after: 'ok' }]) {
    const out = validateReview(`{"verdict":"clean","change":${JSON.stringify(bad)},"findings":[]}`, 'codex');
    expect(out.change).toBeNull();
    expect(out.findings).toEqual([]);
    expect(out.body).not.toContain('"change"');
  }
});

it('picks the first valid change in configuration order regardless of arrival order, keeping that reviewer\'s partial flag', () => {
  const makeMulti = (p0: boolean, p1: boolean): ReviewRound => ({
    fingerprint: 'fixture',
    members: [
      { profile: { engine: 'claude' }, prompt: '', partial: p0 },
      { profile: { engine: 'codex' }, prompt: '', partial: p1 },
    ],
    results: [],
  });
  const ans = (before: string, after: string) => JSON.stringify({ verdict: 'clean', change: { before, after }, findings: [] });

  // Second configured reviewer arrives first; first configured reviewer still wins with its own partial=false
  const r1 = makeMulti(false, true);
  collectReview(r1, ans('Second before', 'Second after'), 1);
  collectReview(r1, ans('First before', 'First after'), 0);
  expect(selectRoundChangeText(r1)).toEqual({ before: 'First before', after: 'First after' });

  // First configured reviewer omits/breaks change; second configured reviewer's change and partial=true are used
  const r2 = makeMulti(false, true);
  collectReview(r2, JSON.stringify({ verdict: 'clean', change: { before: 'x'.repeat(201), after: 'bad' }, findings: [] }), 0);
  collectReview(r2, ans('Second before', 'Second after'), 1);
  expect(selectRoundChangeText(r2)).toEqual({ before: 'Second before', after: 'Second after', partial: true });

  // Model-supplied partial:true is dropped; only the supervisor's member.partial controls partial
  const modelPartial = JSON.stringify({ verdict: 'clean', change: { before: 'Old.', after: 'New.', partial: true }, findings: [] });
  expect(validateReview(modelPartial, 'codex').change).toEqual({ before: 'Old.', after: 'New.' });
  const r3 = makeMulti(false, false);
  collectReview(r3, modelPartial, 0);
  collectReview(r3, ans('Other.', 'Other.'), 1);
  expect(selectRoundChangeText(r3)).toEqual({ before: 'Old.', after: 'New.' });
});
