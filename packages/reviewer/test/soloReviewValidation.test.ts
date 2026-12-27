import { describe, it, expect } from 'vitest';
import { Reviewer } from '../src/reviewer.js';
import { ensureMarker } from '../src/review.js';
import { parseConfig } from '../src/config.js';
import {
  aiReviewBody,
  makeConfig,
  makeCore,
  makeDeps,
  makeFakeConsole,
  makeFakeSpawn,
  sampleHtml,
  seedInReview,
} from './helpers.js';

const hasAiReviewComment = (core: ReturnType<typeof makeCore>, key: string): boolean =>
  core.getTask(key).activity.some((a) => a.type === 'comment' && /^ai-review\/v[12]\b/i.test(a.body.trimStart()));

describe('solo review output validation', () => {
  it.each([
    ['not JSON (unmarked prose)', 'Sorry, I could not inspect the diff.', /no review JSON/],
    ['not JSON (marked prose)', 'ai-review/v1 - clean (codex)\nLooks good, no JSON here.', /no review JSON/],
    ['wrong shape (non-object JSON)', 'ai-review/v1\n```json\n[]\n```', /must be an object/],
    ['wrong shape (missing findings array)', '```json\n{"reviewer":"codex","verdict":"clean"}\n```', /missing or invalid findings array/],
    ['wrong shape (missing verdict)', 'ai-review/v1\n```json\n{"reviewer":"codex","findings":[]}\n```', /missing or invalid verdict/],
    ['wrong shape (verdict contradicts empty findings)', 'ai-review/v1\n```json\n{"reviewer":"codex","verdict":"findings","findings":[]}\n```', /verdict contradicts findings/],
    ['wrong shape (verdict contradicts non-empty findings)', 'ai-review/v1\n```json\n{"reviewer":"codex","verdict":"clean","findings":[{"title":"bug","severity":"error"}]}\n```', /verdict contradicts findings/],
    ['wrong shape (unknown severity)', 'ai-review/v1\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"title":"bug","severity":"critical"}]}\n```', /finding #1 has an invalid severity/],
    ['finding without title', '```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","detail":"missing null check"}]}\n```', /finding #1 is missing a non-empty title/],
    ['finding with blank title', 'ai-review/v1 - 1 findings (codex)\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","title":"   ","detail":"blank"}]}\n```', /finding #1 is missing a non-empty title/],
  ])('burns attempts and posts no ai-review comment on invalid solo output: %s', async (_label, badOutput, expectedDetail) => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Invalid solo review', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      makeConfig({ maxAttempts: 2 }),
      makeDeps(core, spawn, { readOutput: () => badOutput, console: makeFakeConsole() }),
    );

    // Attempt 1: fails cleanly, posts failure/v1 (not ai-review/v1), not yet skip-listed
    await r.tick();
    expect(calls).toHaveLength(1);
    await calls[0]!.child.exit(0);
    let task = core.getTask(key);
    expect(hasAiReviewComment(core, key)).toBe(false);
    expect(task.aiReview).toBeNull();
    expect(task.failure).toMatchObject({ reason: 'review_failed', source: 'reviewer', skipListed: false });
    expect(task.failure?.detail).toMatch(expectedDetail);
    const note = task.activity.find((a) => a.type === 'comment' && a.body.startsWith('failure/v1'))!;
    expect(note.body).toContain(`/logs/${key}-review-1.out`);
    expect(note.body).toContain(`/logs/${key}-review-1.log`);
    expect(r.isSkipListed(key)).toBe(false);

    // Attempt 2: burns the last attempt and skip-lists with a failure note (Restart eligible)
    await r.tick();
    expect(calls).toHaveLength(2);
    await calls[1]!.child.exit(0);
    task = core.getTask(key);
    expect(hasAiReviewComment(core, key)).toBe(false);
    expect(task.aiReview).toBeNull();
    expect(task.failure).toMatchObject({ reason: 'review_failed', source: 'reviewer', skipListed: true });
    expect(r.isSkipListed(key)).toBe(true);

    // Further ticks do not spawn until restarted
    await r.tick();
    expect(calls).toHaveLength(2);

    // Operator restart clears the failure and lets a valid review land
    core.restartTask(key);
    await r.tick();
    expect(calls).toHaveLength(3);
  });

  it('does not auto-advance a description (spec) stage on a titleless finding', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Spec review', 'description');
    const { spawn, calls } = makeFakeSpawn();
    const titleless = 'ai-review/v1 - 1 findings (codex)\nFound a gap.\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","detail":"missing requirement"}]}\n```';
    const r = new Reviewer(
      makeConfig({ maxAttempts: 2 }),
      makeDeps(core, spawn, { readOutput: () => titleless, console: makeFakeConsole() }),
    );

    await r.tick();
    await calls[0]!.child.exit(0);
    const task = core.getTask(key);
    expect(task.stage).toBe('description');
    expect(task.status).toBe('in_review');
    expect(task.aiReview).toBeNull();
    expect(hasAiReviewComment(core, key)).toBe(false);
    expect(task.failure).toMatchObject({ reason: 'review_failed', source: 'reviewer' });
  });

  it('rejects broken solo output when only one reviewer engine is enabled on the board', async () => {
    const core = makeCore();
    core.setEngineSettings({ codex: { enabled: false } });
    const key = seedInReview(core, 'ws', 'Single active engine', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const config = parseConfig({
      db: ':memory:',
      workspaces: ['ws'],
      visualization: { enabled: false },
      reviewers: [{ engine: 'claude' }, { engine: 'codex' }],
    });
    const r = new Reviewer(config, makeDeps(core, spawn, { console: makeFakeConsole() }));

    await r.tick();
    expect(calls).toHaveLength(1);
    calls[0]!.child.emitStdout('Not JSON at all');
    await calls[0]!.child.exit(0);

    const task = core.getTask(key);
    expect(hasAiReviewComment(core, key)).toBe(false);
    expect(task.aiReview).toBeNull();
    expect(task.failure).toMatchObject({ reason: 'review_failed', source: 'reviewer' });
    const note = task.activity.find((a) => a.type === 'comment' && a.body.startsWith('failure/v1'))!;
    expect(note.body).toContain(`Log: /logs/${key}-review-1.log`);
  });

  it('keeps failure notes concise (no unbounded model output) and leaves existing malformed board comments intact', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Huge broken output', 'implementation');
    // A pre-existing malformed comment from a human or old reviewer stays readable on the board
    core.addComment(key, { actor: 'human', body: 'ai-review/v1 - old broken note\nnot json' });
    const huge = `ai-review/v1\n\`\`\`json\n{"verdict":"${'x'.repeat(20_000)}","findings":[]}\n\`\`\``;
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig({ engine: 'claude' }), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await r.tick();
    calls[0]!.child.emitStdout(huge);
    await calls[0]!.child.exit(0);

    const task = core.getTask(key);
    expect(task.activity.some((a) => a.body === 'ai-review/v1 - old broken note\nnot json')).toBe(true);
    const note = task.activity.find((a) => a.type === 'comment' && a.body.startsWith('failure/v1'))!;
    expect(note.body.length).toBeLessThan(1000);
    expect(note.body).toContain('missing or invalid verdict');
    expect(note.body).toContain(`Log: /logs/${key}-review-1.log`);
  });

  it('ensureMarker never writes a clean marker for unreadable text', () => {
    expect(() => ensureMarker('just prose, no json', 'codex')).toThrow();
    expect(() => ensureMarker('{"verdict":"clean"}', 'codex')).toThrow();
  });
});

describe('valid solo reviews keep working', () => {
  it('accepts today\'s ai-review/v1 format with criteria and fix', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Current v1 format', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const body = [
      'ai-review/v1 - 1 findings (codex)',
      'One real issue.',
      '```json',
      JSON.stringify({
        reviewer: 'codex',
        verdict: 'findings',
        findings: [{
          severity: 'error',
          file: 'src/a.ts',
          line: 10,
          title: 'Missing guard',
          criteria: ['AC1'],
          detail: 'Null dereference on empty input.',
          fix: 'Return early when input is empty.',
        }],
      }),
      '```',
    ].join('\n');
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { readOutput: () => body, console: makeFakeConsole() }));

    await r.tick();
    await calls[0]!.child.exit(0);
    const task = core.getTask(key);
    expect(task.aiReview).toMatchObject({
      verdict: 'findings',
      findings: 1,
      reviewer: 'codex',
    });
    expect(task.aiReview?.items[0]).toMatchObject({
      title: 'Missing guard',
      criteria: ['AC1'],
      fix: 'Return early when input is empty.',
    });
  });

  it.each([
    ['legacy v1 without criteria/fix', 'ai-review/v1 - 1 findings (codex)\nOld format.\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"warning","file":"src/a.ts","line":4,"title":"Legacy finding","detail":"old detail"}]}\n```', 1],
    ['minimal v1 without optional fields or marker', '```json\n{"verdict":"findings","findings":[{"title":"Title only"}]}\n```', 1],
    ['bare JSON clean without fence or marker', '{"reviewer":"codex","verdict":"clean","findings":[]}', 0],
  ])('accepts older/minimal v1 solo forms: %s', async (_label, output, expectedFindings) => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Older v1', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { readOutput: () => output, console: makeFakeConsole() }));

    await r.tick();
    await calls[0]!.child.exit(0);
    const task = core.getTask(key);
    expect(task.aiReview?.findings).toBe(expectedFindings);
    expect(task.aiReview?.verdict).toBe(expectedFindings === 0 ? 'clean' : 'findings');
    expect(task.failure).toBeNull();
  });

  it('keeps Codex, Claude, and Antigravity solo reviews working (and rejects broken agy output)', async () => {
    // Claude valid
    const coreClaude = makeCore();
    const keyClaude = seedInReview(coreClaude, 'ws', 'Claude solo', 'implementation');
    const fakeClaude = makeFakeSpawn();
    const rClaude = new Reviewer(makeConfig({ engine: 'claude' }), makeDeps(coreClaude, fakeClaude.spawn, { console: makeFakeConsole() }));
    await rClaude.tick();
    fakeClaude.calls[0]!.child.emitStdout(aiReviewBody(0, 'claude'));
    await fakeClaude.calls[0]!.child.exit(0);
    expect(coreClaude.getTask(keyClaude).aiReview?.verdict).toBe('clean');

    // Antigravity valid + invalid (also asserts usage recording and log closure on refused answer)
    const coreAgy = makeCore();
    coreAgy.setEngineSettings({ antigravity: { enabled: true } });
    const keyAgy = seedInReview(coreAgy, 'ws', 'Agy solo', 'implementation');
    const fakeAgy = makeFakeSpawn();
    let agyOut = 'unstructured prose from agy';
    let logsClosed = 0;
    const depsAgy = {
      ...makeDeps(coreAgy, fakeAgy.spawn, { readOutput: () => agyOut, console: makeFakeConsole() }),
      openLog: () => ({ write: () => {}, end: () => { logsClosed += 1; } }),
      agyRunner: { command: 'node', args: ['/abs/runner.js'] },
      writeFile: () => {},
    };
    const rAgy = new Reviewer(makeConfig({ engine: 'antigravity', maxAttempts: 2 }), depsAgy);
    const agyResult = JSON.stringify({ type: 'result', stopReason: 'end_turn', model: 'gemini-4-neon', usage: { inputTokens: 100, outputTokens: 10 } }) + '\n';

    await rAgy.tick();
    fakeAgy.calls[0]!.child.emitStdout(agyResult);
    await fakeAgy.calls[0]!.child.exit(0);
    expect(coreAgy.getTask(keyAgy).aiReview).toBeNull();
    expect(coreAgy.getTask(keyAgy).failure?.reason).toBe('review_failed');
    expect(logsClosed).toBe(1);
    expect(coreAgy.getTask(keyAgy).metrics.tokenBreakdown).toEqual([
      expect.objectContaining({ role: 'review', agent: 'antigravity', tokensIn: 100, tokensOut: 10 }),
    ]);

    agyOut = aiReviewBody(0, 'antigravity');
    await rAgy.tick();
    fakeAgy.calls[1]!.child.emitStdout(agyResult);
    await fakeAgy.calls[1]!.child.exit(0);
    expect(coreAgy.getTask(keyAgy).aiReview).toMatchObject({ verdict: 'clean', reviewer: 'antigravity' });
    expect(coreAgy.getTask(keyAgy).failure).toBeNull();
    expect(logsClosed).toBe(2);
  });

  it('keeps pr-review tasks, visualization linking, and clean spec auto-advance working', async () => {
    // pr-review task
    const corePr = makeCore();
    const pr = corePr.createTask({
      title: 'Review PR 42',
      spec: 'review it',
      acceptanceCriteria: 'review given',
      workspace: 'ws',
      kind: 'pr-review',
      links: [{ kind: 'branch', label: 'feature/pr-42', url: 'https://example.test/pr/42' }],
    });
    corePr.updateStatus(pr.key, 'in_review', 'human');
    const fakePr = makeFakeSpawn();
    const rPr = new Reviewer(makeConfig(), makeDeps(corePr, fakePr.spawn, { readOutput: () => aiReviewBody(1, 'codex'), console: makeFakeConsole() }));
    await rPr.tick();
    await fakePr.calls[0]!.child.exit(0);
    expect(corePr.getTask(pr.key).aiReview).toMatchObject({ verdict: 'findings', findings: 1 });

    // visualization + solo review
    const coreViz = makeCore();
    const keyViz = seedInReview(coreViz, 'ws', 'Viz solo', 'implementation');
    const fakeViz = makeFakeSpawn();
    const rViz = new Reviewer(
      makeConfig({ visualization: { enabled: true } }),
      makeDeps(coreViz, fakeViz.spawn, {
        readOutput: (p) => (p.includes('-viz-') ? sampleHtml() : aiReviewBody(0, 'codex')),
        console: makeFakeConsole(),
      }),
    );
    await rViz.tick();
    await fakeViz.calls[0]!.child.exit(0);
    expect(coreViz.getTask(keyViz).hasVisualization).toBe(true);
    await rViz.tick();
    await fakeViz.calls[1]!.child.exit(0);
    expect(coreViz.getTask(keyViz).aiReview?.verdict).toBe('clean');
    const vizComment = coreViz.getTask(keyViz).activity.find((a) => a.type === 'comment' && a.body.startsWith('ai-review/v1'));
    expect(vizComment?.body).toContain(`Visualization: /api/tasks/${keyViz}/visualization`);

    // clean spec (description) auto-advances
    const coreSpec = makeCore();
    const keySpec = seedInReview(coreSpec, 'ws', 'Clean spec', 'description');
    const fakeSpec = makeFakeSpawn();
    const rSpec = new Reviewer(makeConfig(), makeDeps(coreSpec, fakeSpec.spawn, { readOutput: () => aiReviewBody(0, 'codex'), console: makeFakeConsole() }));
    await rSpec.tick();
    await fakeSpec.calls[0]!.child.exit(0);
    expect(coreSpec.getTask(keySpec).status).toBe('queued');
    expect(coreSpec.getTask(keySpec).stage).toBe('implementation');
  });
});

describe('JSON extraction boundaries on solo and round paths', () => {
  it.each([
    ['bare JSON followed by explaining text', '{"reviewer":"codex","verdict":"clean","findings":[]}\n\nChecked every file; no issues found.', 0, 'codex'],
    ['prose before and after bare JSON (with braces in prose)', 'Checked {a, b} first.\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","title":"Real defect"}]}\nSee {c} for context.', 1, 'codex'],
    ['prose before and after fenced JSON', 'Summary before.\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```\nClosing note after.', 0, 'codex'],
    ['one-line prefix before bare JSON', 'Here is my review: {"reviewer":"codex","verdict":"clean","findings":[]}', 0, 'codex'],
    ['prose comma before line-start review object', 'Here it is,\n{"reviewer":"codex","verdict":"clean","findings":[]}', 0, 'codex'],
    ['empty {} and JSON code example beside the review', 'Default config {} and sample {"user":"alice","ok":true} look fine.\n```ts\nconst x = { a: 1 };\n```\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```', 0, 'codex'],
    ['prose summary mentioning {"verdict":"rejected"} before valid fenced review', 'ai-review/v1 - clean (codex)\nSummary mentions {"verdict":"rejected"} in prose.\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```', 0, 'codex'],
    ['inline Claude example before validated Codex clean review publishes Codex', '[for example ```json {"reviewer":"claude","verdict":"clean","findings":[]} ```]\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```', 0, 'codex'],
    ['fenced answer whose finding strings contain fences and braces', 'ai-review/v1 - 1 findings (codex)\nSummary.\n```json\n' + JSON.stringify({ reviewer: 'codex', verdict: 'findings', findings: [{ severity: 'error', title: 'Real defect', detail: 'Code has `{foo}` and ```json\n{"verdict":"clean","findings":[]}\n``` inside string', fix: 'Return { ok: true }' }] }) + '\n```', 1, 'codex'],
  ])('solo accepts one unambiguous object with surrounding text and posts the checked object: %s', async (_label, output, expectedFindings, expectedReviewer) => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Surrounding text', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { readOutput: () => output, console: makeFakeConsole() }));

    await r.tick();
    await calls[0]!.child.exit(0);
    const task = core.getTask(key);
    expect(task.failure).toBeNull();
    expect(task.aiReview).toMatchObject({
      verdict: expectedFindings === 0 ? 'clean' : 'findings',
      findings: expectedFindings,
      reviewer: expectedReviewer,
    });
    if (expectedFindings > 0) expect(task.aiReview?.items[0]?.title).toBe('Real defect');
  });

  it.each([
    ['bare array wrapping object', '[{"reviewer":"codex","verdict":"clean","findings":[]}]', /must be an object/],
    ['prose around array wrapping object', 'Here is the review:\n[{"reviewer":"codex","verdict":"clean","findings":[]}]\nDone.', /must be an object/],
    ['one-line prose before array wrapping object', 'Here is my review: [{"reviewer":"codex","verdict":"clean","findings":[]}]', /must be an object/],
    ['fenced array wrapping object', 'ai-review/v1\n```json\n[{"reviewer":"codex","verdict":"clean","findings":[]}]\n```', /must be an object/],
    ['truncated fenced array wrapping clean object', 'ai-review/v1\n```json\n[{"verdict":"clean","findings":[]}\n```', /malformed or truncated/],
    ['clean example at line start followed by cut-off real review', '{"reviewer":"codex","verdict":"clean","findings":[]}\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","title":"Bug"\n```', /malformed or truncated/],
    ['clean example in prose followed by cut-off fenced error review', 'Example: {"reviewer":"codex","verdict":"clean","findings":[]}\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","title":"Bug"\n```', /malformed or truncated/],
    ['inline clean example followed by cut-off brace at EOF', 'Example: {"reviewer":"codex","verdict":"clean","findings":[]}\n{\n  ', /malformed or truncated/],
    ['list after prose prefix with two comma-separated objects', 'Here is my review: [\n{"reviewer":"codex","verdict":"clean","findings":[]},\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","title":"Bug"}]}\n]', /must be an object/],
    ['list after prose prefix with single object', 'Here is my review: [\n{"reviewer":"codex","verdict":"clean","findings":[]}\n]', /must be an object/],
    ['two bare objects', '{"verdict":"clean","findings":[]}\n{"verdict":"findings","findings":[{"title":"bug","severity":"error"}]}', /multiple JSON/],
    ['two fenced objects', '```json\n{"verdict":"clean","findings":[]}\n```\n```json\n{"verdict":"findings","findings":[{"title":"bug","severity":"error"}]}\n```', /multiple JSON/],
    ['fenced Claude example in [for example] followed by fenced Codex review', '[for example:\n```json\n{"reviewer":"claude","verdict":"clean","findings":[]}\n```\n]\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```', /multiple JSON/],
    ['fenced object plus trailing bare object', '```json\n{"verdict":"clean","findings":[]}\n```\n{"verdict":"findings","findings":[{"title":"bug","severity":"error"}]}', /multiple JSON/],
  ])('solo rejects array-wrapped and multi-object answers (including spec stage): %s', async (_label, badOutput, expectedDetail) => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Strict JSON root', 'description');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { readOutput: () => badOutput, console: makeFakeConsole() }));

    await r.tick();
    await calls[0]!.child.exit(0);
    const task = core.getTask(key);
    expect(task.stage).toBe('description');
    expect(task.status).toBe('in_review');
    expect(hasAiReviewComment(core, key)).toBe(false);
    expect(task.aiReview).toBeNull();
    expect(task.failure?.reason).toBe('review_failed');
    expect(task.failure?.detail).toMatch(expectedDetail);
  });

  it('discussion ballot failure note does not echo long invalid model values or unknown keys', async () => {
    const cases = [
      JSON.stringify({ votes: [{ id: 'F1', decision: `SENSITIVE_${'x'.repeat(5000)}`, severity: 'error', evidence: 'a.ts:1', duplicateOf: null }] }),
      JSON.stringify({ [`SECRET_KEY_${'y'.repeat(5000)}`]: 1, votes: [{ id: 'F1', decision: 'confirm', severity: 'error', evidence: 'a.ts:1', duplicateOf: null }] }),
    ];
    for (const badBallot of cases) {
      const core = makeCore();
      const key = seedInReview(core, 'ws', 'Consensus ballot check', 'implementation');
      const { spawn, calls } = makeFakeSpawn();
      let codexOut = aiReviewBody(0, 'codex');
      const config = parseConfig({
        db: ':memory:', workspaces: ['ws'], visualization: { enabled: false },
        consensus: { enabled: true, totalMinutes: 30 },
        reviewers: [{ engine: 'claude', model: 'fable' }, { engine: 'codex', model: 'astra' }],
      });
      const r = new Reviewer(config, makeDeps(core, spawn, { readOutput: () => codexOut, console: makeFakeConsole() }));

      await r.tick();
      calls[0]!.child.emitStdout(aiReviewBody(1, 'claude'));
      await calls[0]!.child.exit(0);
      await calls[1]!.child.exit(0);
      calls[2]!.child.emitStdout(badBallot);
      await calls[2]!.child.exit(0);

      const task = core.getTask(key);
      expect(task.aiReview).toBeNull();
      expect(task.failure?.reason).toBe('review_failed');
      const note = task.activity.find((a) => a.type === 'comment' && a.body.startsWith('failure/v1'))!;
      expect(note.body.length).toBeLessThan(1000);
      expect(note.body).not.toContain('SENSITIVE_');
      expect(note.body).not.toContain('SECRET_KEY_');
      expect(note.body).toContain(`Log: /logs/${key}-review-r1-1-claude-cross-examination.log`);
    }
  });
});
