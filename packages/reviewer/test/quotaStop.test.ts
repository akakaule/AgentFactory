import { describe, it, expect } from 'vitest';
import { createHttpCore, NotFoundError } from '@agentfactory/core';
import { buildApp } from '../../web/server/app.js';
import { Reviewer } from '../src/reviewer.js';
import { parseConfig } from '../src/config.js';
import { aiReviewBody, makeCore, makeDeps, makeFakeConsole, makeFakeSpawn, seedInReview, sampleHtml, SEED_BASE, SEED_HEAD } from './helpers.js';

const CODEX_QUOTA_ERR = '{"type":"turn.started"}\n{"type":"turn.failed","error":{"message":"You exceeded your current quota, please check your plan"}}\n';
const CODEX_ORD_ERR = '{"type":"turn.started"}\n{"type":"turn.failed","error":{"message":"API Error: 500 internal server error"}}\n';
const CODEX_OK = '{"type":"turn.started"}\n{"type":"turn.completed","usage":{"input_tokens":120,"output_tokens":40}}\n';
const CLAUDE_QUOTA_ERR = JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: "You've hit your Opus limit · resets 3pm" });
const CLAUDE_ORD_ERR = JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'Error: Reached max turns (1)' });
const claudeOk = (text: string) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 100, output_tokens: 20 } });
const AGY_QUOTA_ERR = '{"type":"init","sessionId":"s1"}\n{"type":"error","message":"model quota exhausted"}\n';
const AGY_ORD_ERR = '{"type":"init","sessionId":"s1"}\n{"type":"error","message":"You are not logged into Antigravity."}\n';
const AGY_OK = '{"type":"init","sessionId":"s1"}\n{"type":"result","stopReason":"end_turn","model":"gemini-4-neon","usage":{"inputTokens":200,"outputTokens":30}}\n';

function seedAuthored(core: ReturnType<typeof makeCore>, title: string, profile: { engine: 'claude' | 'codex' | 'antigravity'; model: string }) {
  const t = core.createTask({ title, spec: 's', acceptanceCriteria: 'a', workspace: 'ws' });
  core.updateStatus(t.key, 'queued', 'human');
  const exec = core.reserveExecution(t.key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: `ws#${t.key}`, startImmediately: true, profile })!;
  core.claimNextTask({ taskKey: t.key, claimedBy: `ws#${t.key}-a1`, executionId: exec.id });
  core.submitResult(t.key, { summary: 'done', executionId: exec.id, links: [{ kind: 'branch', label: 'feature/af-1', url: 'https://example.test/b' }] });
  return t.key;
}

describe('reviewer quota stop refund and wait', () => {
  it('each engine handles real-format good verdict, surrounded verdict, quota stop, ordinary error, truncated output, and quota-discussing review text', async () => {
    const engines = [
      {
        engine: 'claude' as const, model: 'claude-opus-5-6',
        good: { stdout: claudeOk(aiReviewBody(0, 'claude')), file: '', code: 0 },
        surrounded: { stdout: `[wrapper] starting\n${claudeOk(`Here is the review:\n\n${aiReviewBody(1, 'claude')}\n\nDone.`)}\n[wrapper] exit 0\n`, file: '', code: 0 },
        quotaTalk: { stdout: claudeOk('ai-review/v1 - 1 findings (claude)\n```json\n{"reviewer":"claude","verdict":"findings","findings":[{"severity":"warning","title":"Quota check","detail":"Handles You\'ve hit your Opus limit and model quota exhausted"}]}\n```'), file: '', code: 0 },
        quotaStop: { stdout: CLAUDE_QUOTA_ERR, file: '', code: 0 },
        ordError: { stdout: CLAUDE_ORD_ERR, file: '', code: 0 },
        truncated: { stdout: '{"type":"result","subtype":"success","is_error":false,"result":"ai-review/v1 - clean', file: '', code: 0 },
      },
      {
        engine: 'codex' as const, model: 'gpt-6.3-astra',
        good: { stdout: CODEX_OK, file: aiReviewBody(0, 'codex'), code: 0 },
        surrounded: { stdout: CODEX_OK, file: `Notes before.\n\n${aiReviewBody(1, 'codex')}\n\nNotes after.`, code: 0 },
        quotaTalk: { stdout: '{"type":"turn.started"}\n{"type":"item.completed","item":{"type":"agent_message","text":"You exceeded your current quota"}}\n{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}\n', file: 'ai-review/v1 - 1 findings (codex)\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"warning","title":"Quota text","detail":"You exceeded your current quota"}]}\n```', code: 0 },
        quotaStop: { stdout: CODEX_QUOTA_ERR, file: '', code: 1 },
        ordError: { stdout: CODEX_ORD_ERR, file: '', code: 1 },
        truncated: { stdout: '{"type":"turn.started"}\n{"type":"item.updated"', file: 'ai-review/v1\n```json\n{"verdict":', code: 0 },
      },
      {
        engine: 'antigravity' as const, model: 'gemini-4-neon',
        good: { stdout: AGY_OK, file: aiReviewBody(0, 'antigravity'), code: 0 },
        surrounded: { stdout: AGY_OK, file: `Preface\n${aiReviewBody(1, 'antigravity')}\nClosing`, code: 0 },
        quotaTalk: { stdout: AGY_OK, file: 'ai-review/v1 - 1 findings (antigravity)\n```json\n{"reviewer":"antigravity","verdict":"findings","findings":[{"severity":"warning","title":"Quota copy","detail":"model quota exhausted"}]}\n```', code: 0 },
        quotaStop: { stdout: AGY_QUOTA_ERR, file: '', code: 1 },
        ordError: { stdout: AGY_ORD_ERR, file: '', code: 1 },
        truncated: { stdout: '{"type":"init","sessionId":"s1"}\n{"type":"resu', file: 'ai-review/v1\n```json\n{"findings":[', code: 0 },
      },
    ];

    for (const e of engines) {
      const runOnce = async (sample: { stdout: string; file: string; code: number }) => {
        const core = makeCore();
        core.setEngineSettings({ claude: { enabled: e.engine === 'claude' }, codex: { enabled: e.engine === 'codex' }, antigravity: { enabled: e.engine === 'antigravity' } });
        const key = seedInReview(core, 'ws', `${e.engine} case`, 'implementation');
        const { spawn, calls } = makeFakeSpawn();
        const clock = Date.now();
        const r = new Reviewer(
          parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: e.engine, model: e.model, maxAttempts: 1 }),
          { ...makeDeps(core, spawn, { now: () => clock, readOutput: () => sample.file, console: makeFakeConsole() }), host: 'pc1', agyRunner: { command: 'node', args: ['/runner.js'] }, writeFile: () => {} },
        );
        await r.tick();
        expect(calls).toHaveLength(1);
        calls[0]!.child.emitStdout(sample.stdout);
        await calls[0]!.child.exit(sample.code);
        return { core, key, r, calls };
      };

      // 1. Good verdict & surrounded verdict & quota-discussing review text all post as ordinary reviews (0 holds, 0 refunds)
      for (const [label, sample, findings] of [['good', e.good, 0], ['surrounded', e.surrounded, 1], ['quotaTalk', e.quotaTalk, 1]] as const) {
        const { core, key, r } = await runOnce(sample);
        expect(core.getTask(key).aiReview?.findings, `${e.engine} ${label}`).toBe(findings);
        expect(core.getTask(key).failure, `${e.engine} ${label}`).toBeNull();
        expect(core.getRetryBudget(key, 'reviewer:implementation')?.quotaRefunds, `${e.engine} ${label}`).toBe(0);
        expect(core.getQuota().holds, `${e.engine} ${label}`).toEqual([]);
        r.stop();
      }
      // 2. Quota stop refunds, records hold, leaves failure null, next tick waits instead of relaunching
      {
        const { core, key, r, calls } = await runOnce(e.quotaStop);
        expect(core.getRetryBudget(key, 'reviewer:implementation'), e.engine).toMatchObject({ attemptsUsed: 1, maxAttempts: 2, quotaRefunds: 1, exhausted: false });
        expect(core.getTask(key).status).toBe('in_review');
        expect(core.getTask(key).failure, e.engine).toBeNull();
        await r.tick();
        expect(calls, e.engine).toHaveLength(1);
        expect(core.getQuota().holds, e.engine).toHaveLength(1);
        expect(core.getQuota().waits, e.engine).toMatchObject([{ host: 'pc1', taskKey: key, role: 'review', engine: e.engine }]);
        expect(core.getQuota().waits[0]?.resetsAt, e.engine).toBeTruthy();
        r.stop();
      }
      // 3. Ordinary error & cut-off output spend attempt immediately (0 refunds, review_failed)
      for (const [label, sample] of [['ordError', e.ordError], ['truncated', e.truncated]] as const) {
        const { core, key, r } = await runOnce(sample);
        expect(core.getRetryBudget(key, 'reviewer:implementation'), `${e.engine} ${label}`).toMatchObject({ attemptsUsed: 1, maxAttempts: 1, quotaRefunds: 0, exhausted: true });
        expect(core.getTask(key).failure, `${e.engine} ${label}`).toMatchObject({ source: 'reviewer', reason: 'review_failed', skipListed: true });
        r.stop();
      }
    }
  });

  it('bounds refunds at 3, skip-lists on 4th stop, supports Restart, and never kills another running review', async () => {
    const core = makeCore();
    core.setEngineSettings({ claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: false } });
    const k1 = seedInReview(core, 'ws', 'Hits cap', 'implementation');
    const k2 = seedInReview(core, 'ws', 'Running peer', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    let clock = Date.now();
    const r = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra', maxConcurrent: 2, maxAttempts: 1 }),
      { ...makeDeps(core, spawn, { now: () => clock, readOutput: () => '', console: makeFakeConsole() }), host: 'pc1' },
    );

    await r.tick();
    expect(calls).toHaveLength(2);
    // k1 hits quota -> k2 is NOT killed
    calls[0]!.child.emitStdout(CODEX_QUOTA_ERR);
    await calls[0]!.child.exit(1);
    expect(calls[1]!.child.killed).toBe(false);
    // Let k2 finish cleanly so only k1 remains
    calls[1]!.child.emitStdout(CODEX_OK);
    await calls[1]!.child.exit(0);

    // Finish 3 more quota stops on k1 (total 4): 3 refunds + 1 spent -> skip-listed
    for (let i = 0; i < 3; i++) {
      clock += 61 * 60_000;
      await r.tick();
      const last = calls.at(-1)!;
      last.child.emitStdout(CODEX_QUOTA_ERR);
      await last.child.exit(1);
    }
    expect(core.getRetryBudget(k1, 'reviewer:implementation')).toMatchObject({ attemptsUsed: 4, maxAttempts: 4, baseMaxAttempts: 1, quotaRefunds: 3, exhausted: true });
    expect(core.getTask(k1).failure).toMatchObject({ source: 'reviewer', skipListed: true });
    expect(r.isSkipListed(k1)).toBe(true);

    // Operator Restart resets to baseMaxAttempts=1 with 0 refunds
    core.restartTask(k1);
    clock += 61 * 60_000;
    const before = calls.length;
    await r.tick();
    expect(calls.length).toBe(before + 1);
    expect(core.getRetryBudget(k1, 'reviewer:implementation')).toMatchObject({ generation: 2, attemptsUsed: 1, maxAttempts: 1, quotaRefunds: 0 });
    r.stop();
  });

  it('dual review: abandons the whole round on quota stop, refunds and holds the stopped member, and starts a fresh round next tick', async () => {
    const core = makeCore();
    core.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: false } });
    const key = seedAuthored(core, 'Dual fresh round', { engine: 'antigravity', model: 'gemini-4-neon' });
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      parseConfig({
        db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, maxAttempts: 1,
        reviewers: [{ engine: 'claude', model: 'claude-sonnet-5-6' }, { engine: 'codex', model: 'gpt-6.3-astra' }],
      }),
      { ...makeDeps(core, spawn, { now: () => Date.now(), console: makeFakeConsole() }), host: 'pc1' },
    );

    await r.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.req.command).toBe('claude.exe');
    calls[0]!.child.emitStdout(claudeOk(aiReviewBody(1, 'claude')));
    await calls[0]!.child.exit(0);
    // Member 2 (codex) starts and hits quota -> whole round abandoned, refunded, hold recorded on codex
    expect(calls).toHaveLength(2);
    expect(calls[1]!.req.command).toBe('codex.exe');
    calls[1]!.child.emitStdout(CODEX_QUOTA_ERR);
    await calls[1]!.child.exit(1);
    expect(core.getTask(key).aiReview).toBeNull();
    expect(core.getTask(key).failure).toBeNull();
    expect(core.getRetryBudget(key, 'reviewer:implementation')).toMatchObject({ attemptsUsed: 1, maxAttempts: 2, quotaRefunds: 1 });
    expect(core.getQuota().holds).toMatchObject([{ host: 'pc1', engine: 'codex', model: 'gpt-6.3-astra' }]);

    // Next tick starts an ordinary fresh review with the free reviewer (Claude alone + Quota skip note)
    await r.tick();
    expect(calls).toHaveLength(3);
    expect(calls[2]!.req.command).toBe('claude.exe');
    expect(core.getTask(key).activity.some((a) => a.body.includes('Quota skip (review)') && a.body.includes('codex/gpt-6.3-astra'))).toBe(true);
    calls[2]!.child.emitStdout(claudeOk(aiReviewBody(1, 'claude')));
    await calls[2]!.child.exit(0);
    expect(core.getTask(key).aiReview?.findings).toBe(1);
    r.stop();
  });

  it('handles lost replies after commit, intervening Restart, applied:false without extra settleRetry, recovered 3x failure, and total board outage', async () => {
    // 1. Tries 1-2 fail, try 3 commits a refund on the board then loses its reply -> NO false review_failed or skip-list
    const core1 = makeCore();
    core1.setEngineSettings({ claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: false } });
    const k1 = seedInReview(core1, 'ws', 'Try 3 commits then loses reply', 'implementation');
    let tries1 = 0;
    const sleeps1: number[] = [];
    const wrapped1 = {
      ...core1,
      recordQuotaStop: (k: string, input: Parameters<typeof core1.recordQuotaStop>[1]) => {
        tries1 += 1;
        if (tries1 < 3) throw new Error('board request failed (503): down');
        core1.recordQuotaStop(k, input);
        throw new Error('board request failed (503): lost reply after commit');
      },
    };
    const { spawn: s1, calls: c1 } = makeFakeSpawn();
    const clock1 = Date.now();
    const r1 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra', maxAttempts: 1 }),
      { ...makeDeps(wrapped1 as never, s1, { now: () => clock1, console: makeFakeConsole() }), host: 'pc1', sleep: async (ms) => { sleeps1.push(ms); } },
    );
    await r1.tick();
    c1[0]!.child.emitStdout(CODEX_QUOTA_ERR);
    await c1[0]!.child.exit(1);
    expect(tries1).toBe(3);
    expect(sleeps1).toEqual([250, 500]);
    expect(core1.getCurrentExecution(k1)).toBeNull();
    expect(core1.getRetryBudget(k1, 'reviewer:implementation')).toMatchObject({ attemptsUsed: 1, maxAttempts: 2, quotaRefunds: 1, exhausted: false });
    expect(core1.getTask(k1).aiReview).toBeNull();
    expect(core1.getTask(k1).failure).toBeNull();
    expect(r1.isSkipListed(k1)).toBe(false);
    expect(core1.getTask(k1).activity.filter((a) => a.type === 'comment')).toHaveLength(1);
    r1.stop();

    // 2. Try 1 commits 4th stop (skip-lists) & loses reply, person clicks Restart, tries 2-3 fail -> gen 2 stays clean & un-skipped
    const core2 = makeCore();
    core2.setEngineSettings({ claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: false } });
    const k2 = seedInReview(core2, 'ws', 'Restart then 2 failed retries', 'implementation');
    for (let i = 0; i < 3; i++) {
      const e = core2.reserveExecution(k2, { operation: 'reviewer:implementation', maxAttempts: 1, owner: 'ws#reviewer', startImmediately: true, profile: { engine: 'codex', model: 'gpt-6.3-astra' } })!;
      core2.recordQuotaStop(k2, { executionId: e.id, host: 'pc1', detail: 'quota exceeded' });
    }
    let tries2 = 0;
    const wrapped2 = {
      ...core2,
      recordQuotaStop: (k: string, input: Parameters<typeof core2.recordQuotaStop>[1]) => {
        tries2 += 1;
        if (tries2 === 1) { core2.recordQuotaStop(k, input); throw new Error('board request failed (503): lost reply'); }
        throw new Error('board request failed (503): still down');
      },
    };
    const { spawn: s2, calls: c2 } = makeFakeSpawn();
    const r2 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra', maxAttempts: 1 }),
      {
        ...makeDeps(wrapped2 as never, s2, { now: () => Date.now() + 61 * 60_000, console: makeFakeConsole() }),
        host: 'pc1',
        sleep: async () => { if (tries2 === 1) core2.restartTask(k2); },
      },
    );
    await r2.tick();
    c2[0]!.child.emitStdout(CODEX_QUOTA_ERR);
    await c2[0]!.child.exit(1);
    expect(tries2).toBe(3);
    expect(core2.getTask(k2).failure).toBeNull();
    expect(r2.isSkipListed(k2)).toBe(false);
    expect(core2.getRetryBudget(k2, 'reviewer:implementation')).toMatchObject({ generation: 2, attemptsUsed: 0, maxAttempts: 1, quotaRefunds: 0 });
    r2.stop();

    // 3. applied:false returns immediately with NO second settleRetry (even if settleRetry would throw 503) and NO failure note
    const core3 = makeCore();
    core3.setEngineSettings({ claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: false } });
    const k3 = seedInReview(core3, 'ws', 'applied:false final', 'implementation');
    let tries3 = 0;
    let postStopSettles = 0;
    const wrapped3 = {
      ...core3,
      recordQuotaStop: (k: string, input: Parameters<typeof core3.recordQuotaStop>[1]) => {
        tries3 += 1;
        const res = core3.recordQuotaStop(k, input);
        if (tries3 === 1) throw new Error('board request failed (503): lost reply');
        return res;
      },
      settleRetry: (id: string, input: Parameters<typeof core3.settleRetry>[1]) => {
        if (tries3 > 0) { postStopSettles += 1; throw new Error('board request failed (503): settle failed'); }
        return core3.settleRetry(id, input);
      },
    };
    const { spawn: s3, calls: c3 } = makeFakeSpawn();
    const r3 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra', maxAttempts: 1 }),
      { ...makeDeps(wrapped3 as never, s3, { now: () => Date.now(), console: makeFakeConsole() }), host: 'pc1' },
    );
    await r3.tick();
    c3[0]!.child.emitStdout(CODEX_QUOTA_ERR);
    await c3[0]!.child.exit(1);
    expect(tries3).toBe(2);
    expect(postStopSettles).toBe(0);
    expect(core3.getTask(k3).failure).toBeNull();
    expect(r3.isSkipListed(k3)).toBe(false);
    expect(core3.getRetryBudget(k3, 'reviewer:implementation')).toMatchObject({ quotaRefunds: 1, exhausted: false });
    r3.stop();

    // 4. All 3 recordQuotaStop tries fail without committing, then board recovers -> WE settle failed & burnAttempt posts review_failed cleanly
    const core4 = makeCore();
    core4.setEngineSettings({ claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: false } });
    const k4 = seedInReview(core4, 'ws', '3x 503 then board back', 'implementation');
    let tries4 = 0;
    const wrapped4 = { ...core4, recordQuotaStop: () => { tries4 += 1; throw new Error('board request failed (503): down'); } };
    const { spawn: s4, calls: c4 } = makeFakeSpawn();
    const r4 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra', maxAttempts: 1 }),
      { ...makeDeps(wrapped4 as never, s4, { now: () => Date.now(), console: makeFakeConsole() }), host: 'pc1' },
    );
    await r4.tick();
    c4[0]!.child.emitStdout(CODEX_QUOTA_ERR);
    await c4[0]!.child.exit(1);
    expect(tries4).toBe(3);
    expect(core4.getCurrentExecution(k4)).toBeNull();
    expect(core4.getRetryBudget(k4, 'reviewer:implementation')).toMatchObject({ attemptsUsed: 1, maxAttempts: 1, quotaRefunds: 0, exhausted: true });
    expect(core4.getTask(k4).failure).toMatchObject({ source: 'reviewer', reason: 'review_failed', skipListed: true });
    r4.stop();

    // 5. Board still completely away when settling fallback -> writes nothing, leaves to lease
    const core5 = makeCore();
    core5.setEngineSettings({ claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: false } });
    const k5 = seedInReview(core5, 'ws', 'Board totally away', 'implementation');
    let tries5 = 0;
    const wrapped5 = {
      ...core5,
      recordQuotaStop: () => { tries5 += 1; throw new Error('board request failed (503): down'); },
      settleRetry: (id: string, input: Parameters<typeof core5.settleRetry>[1]) => {
        if (tries5 >= 3) throw new Error('board request failed (503): still away');
        return core5.settleRetry(id, input);
      },
    };
    const { spawn: s5, calls: c5 } = makeFakeSpawn();
    const r5 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra', maxAttempts: 1 }),
      { ...makeDeps(wrapped5 as never, s5, { now: () => Date.now(), console: makeFakeConsole() }), host: 'pc1' },
    );
    await r5.tick();
    c5[0]!.child.emitStdout(CODEX_QUOTA_ERR);
    await c5[0]!.child.exit(1);
    expect(tries5).toBe(3);
    expect(core5.getTask(k5).failure).toBeNull();
    expect(core5.getTask(k5).activity.filter((a) => a.type === 'comment')).toHaveLength(0);
    r5.stop();
  });

  it('honors operator --output-format text for Claude: appends no conflicting flag, never misclassifies quoted JSON as quota stop, treats unclear end as ordinary failure', async () => {
    // 1. Plain-text Claude review quoting a standalone JSON quota-error example keeps its valid verdict (0 refunds, 0 holds)
    const core1 = makeCore();
    core1.setEngineSettings({ claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } });
    const k1 = seedInReview(core1, 'ws', 'Plain text quotes quota JSON', 'implementation');
    const { spawn: s1, calls: c1 } = makeFakeSpawn();
    const r1 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'claude', model: 'claude-opus-5-6', maxAttempts: 1 }),
      { ...makeDeps(core1, s1, { now: () => Date.now(), console: makeFakeConsole() }), host: 'pc1', resolveEngine: () => ({ command: 'claude.exe', args: ['--output-format', 'text'] }) },
    );
    await r1.tick();
    expect(c1[0]!.req.args.filter((a) => a === '--output-format')).toHaveLength(1);
    expect(c1[0]!.req.args[c1[0]!.req.args.indexOf('--output-format') + 1]).toBe('text');
    c1[0]!.child.emitStdout(`${aiReviewBody(1, 'claude')}\n\nExample error:\n${CLAUDE_QUOTA_ERR}\n`);
    await c1[0]!.child.exit(0);
    expect(core1.getTask(k1).aiReview?.findings).toBe(1);
    expect(core1.getTask(k1).failure).toBeNull();
    expect(core1.getRetryBudget(k1, 'reviewer:implementation')?.quotaRefunds).toBe(0);
    expect(core1.getQuota().holds).toEqual([]);
    r1.stop();

    // 2. In text mode, even an unclear error line with quota JSON is an ordinary failure (0 refunds, 0 holds)
    const core2 = makeCore();
    core2.setEngineSettings({ claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } });
    const k2 = seedInReview(core2, 'ws', 'Plain text unclear error', 'implementation');
    const { spawn: s2, calls: c2 } = makeFakeSpawn();
    const r2 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'claude', model: 'claude-opus-5-6', maxAttempts: 1 }),
      { ...makeDeps(core2, s2, { now: () => Date.now(), console: makeFakeConsole() }), host: 'pc1', resolveEngine: () => ({ command: 'claude.exe', args: ['--output-format', 'text'] }) },
    );
    await r2.tick();
    c2[0]!.child.emitStdout(`${CLAUDE_QUOTA_ERR}\n`);
    await c2[0]!.child.exit(1);
    expect(core2.getRetryBudget(k2, 'reviewer:implementation')).toMatchObject({ attemptsUsed: 1, maxAttempts: 1, quotaRefunds: 0, exhausted: true });
    expect(core2.getTask(k2).failure).toMatchObject({ source: 'reviewer', reason: 'review_failed', skipListed: true });
    expect(core2.getQuota().holds).toEqual([]);
    r2.stop();
  });

  it('visualization quota stop skips viz log-only and spends nothing of the review budget', async () => {
    const core = makeCore();
    core.setEngineSettings({ claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } });
    const key = seedInReview(core, 'ws', 'Viz hits quota', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: true, engine: 'claude' }, engine: 'claude', maxAttempts: 1 }),
      { ...makeDeps(core, spawn, { now: () => Date.now(), console: makeFakeConsole() }), host: 'pc1' },
    );

    await r.tick(); // viz attempt 1 hits quota
    calls[0]!.child.emitStdout(CLAUDE_QUOTA_ERR);
    await calls[0]!.child.exit(0);
    expect(core.getTask(key).hasVisualization).toBe(false);
    expect(core.getTask(key).failure).toBeNull();
    expect(core.getRetryBudget(key, 'reviewer:implementation')).toBeNull();
    expect(core.getQuota().holds).toEqual([]);

    // Next tick skips viz and runs the review cleanly
    await r.tick();
    expect(calls).toHaveLength(2);
    calls[1]!.child.emitStdout(claudeOk(aiReviewBody(0, 'claude')));
    await calls[1]!.child.exit(0);
    expect(core.getTask(key).aiReview?.verdict).toBe('clean');
    r.stop();

    // Also confirm Claude JSON envelope works for visualization success
    const core2 = makeCore();
    core2.setEngineSettings({ claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } });
    const key2 = seedInReview(core2, 'ws', 'Viz json ok', 'implementation');
    const { spawn: s2, calls: c2 } = makeFakeSpawn();
    const r2 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: true, engine: 'claude' }, engine: 'claude', maxAttempts: 1 }),
      { ...makeDeps(core2, s2, { now: () => Date.now(), console: makeFakeConsole() }), host: 'pc1' },
    );
    await r2.tick();
    c2[0]!.child.emitStdout(claudeOk(sampleHtml('json-viz')));
    await c2[0]!.child.exit(0);
    expect(core2.getVisualizationHtml(key2)).toBe(sampleHtml('json-viz'));
    r2.stop();
  });

  it('handles two reviewers on same host, restart in between, newer hand-in while waiting, and older board fallback without warning spam', async () => {
    // 1. Two reviewers on same host + restart + newer hand-in
    const core = makeCore();
    core.setEngineSettings({ claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: false } });
    const key = seedInReview(core, 'ws', 'Hand-in while waiting', 'implementation');
    let clock = Date.now();
    const { spawn: s1, calls: c1 } = makeFakeSpawn();
    const r1 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra', maxAttempts: 1 }),
      { ...makeDeps(core, s1, { now: () => clock, console: makeFakeConsole() }), host: 'pc1' },
    );
    await r1.tick();
    c1[0]!.child.emitStdout(CODEX_QUOTA_ERR);
    await c1[0]!.child.exit(1);

    // Second reviewer process on the same host (or after restart) sees persisted hold and waits
    const { spawn: s2, calls: c2 } = makeFakeSpawn();
    const r2 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra', maxAttempts: 1 }),
      { ...makeDeps(core, s2, { now: () => clock, readOutput: () => aiReviewBody(0, 'codex'), console: makeFakeConsole() }), host: 'pc1' },
    );
    await r2.tick();
    expect(c2).toHaveLength(0);
    expect(core.getQuota().waits).toMatchObject([{ taskKey: key, role: 'review', engine: 'codex' }]);

    // Newer hand-in while waiting bumps retry_budget to gen 2 (0 refunds) and clears wait while out of in_review
    core.reviewRequestChanges(key, { feedback: 'rework' });
    expect(core.getQuota().waits).toEqual([]);
    core.claimNextTask({ workspace: 'ws', claimedBy: 'worker' });
    core.submitResult(key, {
      summary: 'second try',
      revision: { headSha: SEED_HEAD, baseSha: SEED_BASE, source: 'origin' },
      links: [{ kind: 'branch', label: 'feature/af-1', url: 'https://example.test/b' }],
    });
    expect(core.getRetryBudget(key, 'reviewer:implementation')).toMatchObject({ generation: 2, attemptsUsed: 0, quotaRefunds: 0 });
    clock += 61 * 60_000;
    await r2.tick();
    expect(c2).toHaveLength(1);
    c2[0]!.child.emitStdout(CODEX_OK);
    await c2[0]!.child.exit(0);
    expect(core.getTask(key).aiReview?.verdict).toBe('clean');
    r1.stop();
    r2.stop();

    // 2. Plain token (403 supervisor-only) or pre-#209 board (404): warns once with exact message, falls back to ordinary failure, no refund
    for (const [err, expectedWarn] of [
      [new NotFoundError('404'), 'board lacks /quota-stop'],
      [new Error('board request failed (403): supervisor capability required'), "no refund for a quota stop: the reviewer's token has no supervisor right"],
    ] as const) {
      const coreOld = makeCore();
      coreOld.setEngineSettings({ claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: false } });
      const kOld = seedInReview(coreOld, 'ws', 'Old board', 'implementation');
      const wrapped = { ...coreOld, recordQuotaStop: () => { throw err; } };
      const log = makeFakeConsole();
      const { spawn, calls } = makeFakeSpawn();
      const rOld = new Reviewer(
        parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', maxAttempts: 2 }),
        { ...makeDeps(wrapped as never, spawn, { now: () => Date.now(), console: log }), host: 'pc1' },
      );
      await rOld.tick();
      calls[0]!.child.emitStdout(CODEX_QUOTA_ERR);
      await calls[0]!.child.exit(1);
      await rOld.tick();
      calls[1]!.child.emitStdout(CODEX_QUOTA_ERR);
      await calls[1]!.child.exit(1);
      expect(coreOld.getRetryBudget(kOld, 'reviewer:implementation')).toMatchObject({ attemptsUsed: 2, maxAttempts: 2, quotaRefunds: 0, exhausted: true });
      expect(coreOld.getTask(kOld).failure).toMatchObject({ source: 'reviewer', reason: 'review_failed', skipListed: true });
      expect(log.warnings.filter((w) => w.includes(expectedWarn))).toHaveLength(1);
      rOld.stop();
    }
  });

  it('measures the same quota-stopped review across local SQLite, HTTP supervisor token, and HTTP plain service token', async () => {
    const runMode = async (mode: 'sqlite' | 'http-supervisor' | 'http-plain') => {
      const core = makeCore();
      core.setEngineSettings({ claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: false } });
      const key = seedInReview(core, 'ws', `Quota stop (${mode})`, 'implementation');
      const { spawn, calls } = makeFakeSpawn();
      const log = makeFakeConsole();
      let reviewerCore: ReturnType<typeof makeDeps>['core'] = core;
      let configInput: Record<string, unknown> = { db: ':memory:' };

      if (mode !== 'sqlite') {
        const app = buildApp(core, { auth: { mode: 'token' } });
        const token = core.createApiToken({
          label: mode === 'http-supervisor' ? 'reviewer-sup' : 'reviewer-plain',
          isService: true,
          isSupervisor: mode === 'http-supervisor',
        }).token;
        reviewerCore = createHttpCore('http://board', token, {
          fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
        });
        configInput = { board: { url: 'http://board', token } };
      }

      const r = new Reviewer(
        parseConfig({ ...configInput, workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra', maxAttempts: 2 }),
        { ...makeDeps(reviewerCore as never, spawn, { now: () => Date.now(), console: log }), host: 'pc1' },
      );
      await r.tick();
      expect(calls).toHaveLength(1);
      calls[0]!.child.emitStdout(CODEX_QUOTA_ERR);
      await calls[0]!.child.exit(1);
      r.stop();

      return {
        key,
        budget: core.getRetryBudget(key, 'reviewer:implementation'),
        failure: core.getTask(key).failure,
        holds: core.getQuota().holds,
        logs: log.logs,
        warnings: log.warnings,
        errors: log.errors,
      };
    };

    const sqlite = await runMode('sqlite');
    const httpSupervisor = await runMode('http-supervisor');
    const httpPlain = await runMode('http-plain');

    for (const res of [sqlite, httpSupervisor]) {
      expect(res.budget).toMatchObject({ attemptsUsed: 1, baseMaxAttempts: 2, maxAttempts: 3, quotaRefunds: 1, exhausted: false });
      expect(res.failure).toBeNull();
      expect(res.holds).toHaveLength(1);
      expect(res.logs).toEqual([
        `[reviewer] reviewing ${res.key} (implementation) via codex — ws#${res.key}-r1, log /logs/${res.key}-review-1.log`,
        `[reviewer] ws#${res.key}-r1 quota stop on ${res.key}: credit granted`,
      ]);
      expect(res.warnings).toEqual([]);
      expect(res.errors).toEqual([]);
    }

    expect(httpPlain.budget).toMatchObject({ attemptsUsed: 1, baseMaxAttempts: 2, maxAttempts: 2, quotaRefunds: 0, exhausted: false });
    expect(httpPlain.failure).toMatchObject({ source: 'reviewer', reason: 'review_failed', attempt: 1, maxAttempts: 2, skipListed: false });
    expect(httpPlain.holds).toEqual([]);
    expect(httpPlain.logs).toEqual([
      `[reviewer] reviewing ${httpPlain.key} (implementation) via codex — ws#${httpPlain.key}-r1, log /logs/${httpPlain.key}-review-1.log`,
    ]);
    expect(httpPlain.warnings).toEqual([
      "[reviewer] no refund for a quota stop: the reviewer's token has no supervisor right",
      `[reviewer] review of ${httpPlain.key} failed (attempt 1/2): engine exited code 1 with no verdict`,
    ]);
    expect(httpPlain.errors).toEqual([]);
  });
});
