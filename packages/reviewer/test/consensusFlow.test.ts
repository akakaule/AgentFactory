import { describe, expect, it } from 'vitest';
import { parseChangeText } from '@agentfactory/core';
import { Reviewer } from '../src/reviewer.js';
import { parseConfig } from '../src/config.js';
import { aiReviewBody, makeCore, makeDeps, makeFakeConsole, makeFakeSpawn, seedInReview, SEED_HEAD } from './helpers.js';

function setup(stage: 'implementation' | 'description' = 'implementation') {
  const core = makeCore(); const key = seedInReview(core, 'ws', 'Consensus', stage);
  const { spawn, calls } = makeFakeSpawn(); let output = ''; let now = 0; let head = SEED_HEAD;
  const config = parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false },
    consensus: { enabled: true, totalMinutes: 30 }, reviewers: [{ engine: 'claude', model: 'fable' }, { engine: 'codex', model: 'astra' }] });
  const r = new Reviewer(config, makeDeps(core, spawn, { console: makeFakeConsole(), now: () => now, readOutput: () => output,
    computeDiff: async () => ({ baseRef: 'main', baseSha: 'b'.repeat(40), headSha: head, diff: '+bug', commits: 1 }),
    revisionDiff: async (_repo: string, baseSha: string) => ({ baseRef: baseSha, baseSha, headSha: head, diff: '+bug', commits: 1 }) }));
  const finish = async (body: string, code = 0) => {
    const call = calls.at(-1)!; output = body; call.child.emitStdout(body); await call.child.exit(code); output = '';
  };
  const vote = (decision: string) => JSON.stringify({ votes: [{ id: 'F1', decision, severity: 'error', evidence: 'a.ts:1 inspected', duplicateOf: null }] });
  return { core, key, calls, r, finish, vote, setTime: (t: number) => { now = t; }, changeHead: () => { head = 'c'.repeat(40); } };
}
describe('supervised consensus', () => {
  it('does not accept a failed Codex process as a consensus vote', async () => {
    const s = setup(); await s.r.tick(); await s.finish(aiReviewBody(0)); await s.finish(aiReviewBody(0), 1);
    expect(s.core.getTask(s.key).aiReview).toBeNull();
    expect(s.core.getTask(s.key).failure?.detail).toContain('codex exited code 1');
  });
  it('advances a document only after both independent clean reviews', async () => {
    const s = setup('description'); await s.r.tick(); await s.finish(aiReviewBody(0));
    expect(s.core.getTask(s.key).status).toBe('in_review');
    await s.finish(aiReviewBody(0));
    expect(s.core.getTask(s.key)).toMatchObject({ status: 'queued', stage: 'implementation' });
    expect(s.calls).toHaveLength(2);
  });
  it('rejects a malformed discussion ballot without publishing a partial review', async () => {
    const s = setup(); await s.r.tick(); await s.finish(aiReviewBody(1)); await s.finish(aiReviewBody(0));
    await s.finish('{"votes":[]}');
    expect(s.core.getTask(s.key).aiReview).toBeNull();
    expect(s.core.getTask(s.key).failure?.detail).toContain('every candidate');
  });
  it('abandons a discussion after the submission changes', async () => {
    const s = setup(); await s.r.tick(); await s.finish(aiReviewBody(1)); await s.finish(aiReviewBody(0));
    s.core.reviewRequestChanges(s.key, { feedback: 'Rework the submission' });
    s.core.claimNextTask({ workspace: 'ws', claimedBy: 'replacement' });
    s.core.submitResult(s.key, { summary: 'Replacement result' });
    await s.finish(s.vote('confirm'));
    expect(s.calls).toHaveLength(3); expect(s.core.getTask(s.key).aiReview).toBeNull();
  });
  it('waits for both cross-examinations and posts exactly one agreed review', async () => {
    const s = setup(); await s.r.tick(); await s.finish(aiReviewBody(1, 'claude')); await s.finish(aiReviewBody(0));
    expect(s.core.getTask(s.key).aiReview).toBeNull();
    expect(s.calls).toHaveLength(3);
    await s.finish(s.vote('confirm'));
    expect(s.calls.at(-1)!.req.stdin).not.toContain('a.ts:1 inspected');
    await s.finish(s.vote('confirm'));
    expect(s.core.getTask(s.key).failure).toBeNull();
    expect(s.core.getTask(s.key).aiReview).toMatchObject({ verdict: 'findings', findings: 1, consensus: { status: 'agreed' } });
    expect(s.core.getTask(s.key).activity.filter(a => a.body.startsWith('ai-review/v2'))).toHaveLength(1);
  });
  it('carries criterion links, the fix and vote reasons through to the posted review and the brief', async () => {
    const s = setup(); await s.r.tick();
    await s.finish(aiReviewBody(1, 'claude').replace('"detail":"why it matters"', '"criteria":["ac1"],"detail":"why it matters","fix":"Guard the write."'));
    await s.finish(aiReviewBody(0));
    const reasoned = (reason: string) => s.vote('confirm').replace('"duplicateOf":null', `"duplicateOf":null,"reason":"${reason}"`);
    await s.finish(reasoned('It corrupts the claim.')); await s.finish(reasoned('It breaks the only criterion.'));
    const task = s.core.getTask(s.key);
    expect(task.aiReview?.items).toEqual([{ severity: 'error', file: 'a.ts', line: 1, title: 'finding 1', detail: 'why it matters', criteria: ['AC1'], fix: 'Guard the write.' }]);
    expect(task.aiReview?.consensus?.candidates[0]?.votes.map(v => v.reason)).toEqual(['It corrupts the claim.', 'It breaks the only criterion.']);
    expect(task.reviewBrief?.issues[0]).toMatchObject({ group: 'must', criteria: ['AC1'], fix: 'Guard the write.' });
    expect(task.reviewBrief?.criteria.map(r => [r.id, r.status])).toEqual([['AC1', 'not_met']]);
  });
  it('finishes disputes without document auto-advance or another poll retry', async () => {
    const s = setup('description'); await s.r.tick(); await s.finish(aiReviewBody(1)); await s.finish(aiReviewBody(0));
    await s.finish(s.vote('confirm')); await s.finish(s.vote('reject'));
    await s.finish(s.vote('confirm')); await s.finish(s.vote('reject'));
    expect(s.core.getTask(s.key).failure).toBeNull();
    expect(s.core.getTask(s.key)).toMatchObject({ status: 'in_review', aiReview: { verdict: 'disputed' } });
    await s.r.tick(); expect(s.calls).toHaveLength(6);
  });
  it('rejects a changed revision before final publication', async () => {
    const s = setup(); await s.r.tick(); await s.finish(aiReviewBody(0)); s.changeHead(); await s.finish(aiReviewBody(0));
    expect(s.core.getTask(s.key).aiReview).toBeNull();
  });
  it('enforces the total deadline before starting another model', async () => {
    const s = setup(); await s.r.tick(); s.setTime(31 * 60000); await s.finish(aiReviewBody(0));
    expect(s.calls).toHaveLength(1);
    expect(s.core.getTask(s.key).failure?.detail).toContain('deadline');
  });

  it('strips change before peer discussion and writes change-text/v1 directly before review-revision/v1', async () => {
    const s = setup('implementation'); await s.r.tick();
    const withChange = (body: string, before: string, after: string) =>
      body.replace('"verdict":', `"change":{"before":"${before}","after":"${after}"},"verdict":`);
    await s.finish(withChange(aiReviewBody(1, 'claude'), 'FIRST_BEFORE_SECRET', 'FIRST_AFTER_SECRET'));
    await s.finish(withChange(aiReviewBody(0), 'SECOND_BEFORE_SECRET', 'SECOND_AFTER_SECRET'));
    // Cross-examination prompts must never contain either reviewer's before/after text or ask for "change"
    expect(s.calls[2]!.req.stdin).not.toContain('FIRST_BEFORE_SECRET');
    expect(s.calls[2]!.req.stdin).not.toContain('SECOND_BEFORE_SECRET');
    expect(s.calls[2]!.req.stdin).not.toContain('"change":');
    await s.finish(JSON.stringify({ ...JSON.parse(s.vote('confirm')), change: null }));
    expect(s.calls[3]!.req.stdin).not.toContain('FIRST_BEFORE_SECRET');
    expect(s.calls[3]!.req.stdin).not.toContain('SECOND_BEFORE_SECRET');
    expect(s.calls[3]!.req.stdin).not.toContain('"change":');
    await s.finish(s.vote('confirm'));
    const posted = s.core.getTask(s.key).activity.find((a) => a.body.startsWith('ai-review/v2'))!.body;
    expect(parseChangeText(posted)).toEqual({ before: 'FIRST_BEFORE_SECRET', after: 'FIRST_AFTER_SECRET' });
    // Consensus JSON history itself does not carry the stripped change field
    const jsonOnly = posted.split('\n\nchange-text/v1 ')[0]!;
    expect(jsonOnly).not.toContain('FIRST_BEFORE_SECRET');
    expect(jsonOnly).not.toContain('SECOND_BEFORE_SECRET');
  });

  it('drops the change instruction when a diff just fits maxPromptChars on main so no consensus review is lost', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Tight consensus', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    let output = '';
    const diffText = 'x'.repeat(61_000);
    const config = parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false },
      consensus: { enabled: true, totalMinutes: 30, maxPromptChars: 64_000 },
      reviewers: [{ engine: 'claude', model: 'fable' }, { engine: 'codex', model: 'astra' }] });
    const r = new Reviewer(config, makeDeps(core, spawn, { console: makeFakeConsole(), now: () => 0, readOutput: () => output,
      computeDiff: async () => ({ baseRef: 'main', baseSha: 'b'.repeat(40), headSha: SEED_HEAD, diff: diffText, commits: 1 }),
      revisionDiff: async (_repo: string, baseSha: string) => ({ baseRef: baseSha, baseSha, headSha: SEED_HEAD, diff: diffText, commits: 1 }) }));
    const finish = async (body: string) => { const c = calls.at(-1)!; output = body; c.child.emitStdout(body); await c.child.exit(0); output = ''; };
    await r.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.req.stdin.length).toBeLessThanOrEqual(64_000);
    expect(calls[0]!.req.stdin).not.toContain('"change":');
    await finish(aiReviewBody(0, 'claude'));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.req.stdin.length).toBeLessThanOrEqual(64_000);
    expect(calls[1]!.req.stdin).not.toContain('"change":');
    await finish(aiReviewBody(0, 'codex'));
    expect(core.getTask(key).failure).toBeNull();
    const posted = core.getTask(key).activity.find((a) => a.body.startsWith('ai-review/v2'))!.body;
    expect(posted).toContain('\nchange-text/v1 null\nreview-revision/v1 ');
    expect(parseChangeText(posted)).toBeNull();
  });
});
