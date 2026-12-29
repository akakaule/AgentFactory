import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import { createCore, detectQuotaStop, parseClaudeResultError, chooseModelForQuota, defaultEngineSettings } from '../src/index.js';
import { beginQuotaRead, recordQuotaRead, getQuota, setQuotaWaits } from '../src/quota.js';
import { recordQuotaStop } from '../src/ops/quotaStop.js';
import { releaseClaim } from '../src/ops/releaseClaim.js';

const at = (min: number) => () => new Date(Date.UTC(2026, 11, 29, 9) + min * 60_000).toISOString();

function seedTask(core: ReturnType<typeof createCore>, opts: { targetHost?: string | null; title?: string } = {}) {
  const t = core.createTask({
    title: opts.title ?? 'Quota task',
    spec: 'spec',
    acceptanceCriteria: 'criteria',
    ...(opts.targetHost !== undefined ? { targetHost: opts.targetHost } : {}),
  });
  core.updateStatus(t.key, 'queued', 'human');
  return t.key;
}

describe('detectQuotaStop & parseClaudeResultError', () => {
  it('detects Claude is_error, Codex turn.failed, and Agy model quota exhausted; rejects plain 429, denials, timeout, and free log text', () => {
    const claudeOut = JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: "You've hit your Opus limit · resets 3pm" });
    expect(parseClaudeResultError(claudeOut)).toContain('Opus limit');
    expect(detectQuotaStop({ engine: 'claude', stdout: claudeOut, timedOut: false })).toMatchObject({ pool: 'Opus', resetsAt: null });

    const codexOut = '{"type":"turn.started"}\n{"type":"turn.failed","error":{"message":"You exceeded your current quota, please check your plan"}}\n';
    expect(detectQuotaStop({ engine: 'codex', stdout: codexOut, timedOut: false })).toMatchObject({ pool: null, resetsAt: null });

    // Existing antigravityRunner.test.ts:175 fixture
    const agyOut = '{"type":"init","sessionId":"s1"}\n{"type":"error","message":"model quota exhausted"}\n';
    expect(detectQuotaStop({ engine: 'antigravity', stdout: agyOut, timedOut: false })).toMatchObject({ detail: 'model quota exhausted', pool: null });

    // Fresh reading supplies ONLY the reset time when an explicit quota message is present
    const resetAt = at(90)();
    const exhaustedEntry = {
      host: 'pc1', engine: 'claude' as const, state: 'ok' as const, error: null, readAt: at(0)(),
      freshUntil: at(30)(), allowed: null, windows: [{ pool: 'Opus only', minutes: 10080, usedPercent: 100, resetsAt: resetAt }],
    };
    expect(detectQuotaStop({
      engine: 'claude', stdout: claudeOut, timedOut: false,
      profile: { engine: 'claude', model: 'claude-opus-5-6' }, entries: [exhaustedEntry], host: 'pc1', now: Date.parse(at(1)()),
    })).toMatchObject({ pool: 'Opus', resetsAt: resetAt });

    // Reading alone NEVER turns a non-quota error into a quota stop
    const nonQuota = JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 500 internal server error' });
    expect(parseClaudeResultError(nonQuota)).toContain('500');
    expect(detectQuotaStop({
      engine: 'claude', stdout: nonQuota, timedOut: false,
      profile: { engine: 'claude', model: 'claude-opus-5-6' }, entries: [exhaustedEntry], host: 'pc1', now: Date.parse(at(1)()),
    })).toBeNull();

    // Plain 429, denials, timeout, Codex MCP tool failure, and free log text never count
    const plain429 = JSON.stringify({ type: 'result', is_error: true, result: 'HTTP 429 Too Many Requests: rate_limit_error' });
    expect(detectQuotaStop({ engine: 'claude', stdout: plain429, timedOut: false })).toBeNull();
    expect(detectQuotaStop({ engine: 'claude', stdout: claudeOut, timedOut: true })).toBeNull();
    expect(detectQuotaStop({ engine: 'claude', stdout: claudeOut, timedOut: false, permissionDenials: ['Bash'] })).toBeNull();
    const codexMcp = '{"type":"item.completed","item":{"type":"mcp_tool_call","status":"failed","error":"quota exceeded"}}\n';
    expect(detectQuotaStop({ engine: 'codex', stdout: codexMcp, timedOut: false })).toBeNull();
    expect(detectQuotaStop({ engine: 'claude', stdout: 'random log line: model quota exhausted\n', timedOut: false })).toBeNull();

    // Repair 9: Disk quota exceeded is NOT provider quota; embedded Claude JSON in log text and Codex error before turn.completed do not count
    expect(detectQuotaStop({ engine: 'codex', stdout: '{"type":"turn.failed","error":{"message":"Disk quota exceeded"}}\n', timedOut: false })).toBeNull();
    expect(detectQuotaStop({ engine: 'claude', stdout: `some log {"type":"result","is_error":true,"result":"You've hit your Opus limit"}\ntrailing line`, timedOut: false })).toBeNull();
    expect(detectQuotaStop({ engine: 'codex', stdout: '{"type":"error","message":"You exceeded your current quota"}\n{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}\n', timedOut: false })).toBeNull();
    // Round 2 (9): Claude valid result line followed by a wrapper diagnostic line IS recognized; embedded JSON inside a text line still is not
    const trailingDiag = `${claudeOut}\n[wrapper] process finished cleanly\n`;
    expect(parseClaudeResultError(trailingDiag)).toContain('Opus limit');
    expect(detectQuotaStop({ engine: 'claude', stdout: trailingDiag, timedOut: false })).toMatchObject({ pool: 'Opus' });
    // Recognise 5-hour and weekly limit phrasings
    for (const msg of ["You've hit your 5-hour limit", '5-hour limit reached', 'Weekly limit reached']) {
      const out = JSON.stringify({ type: 'result', is_error: true, result: msg });
      expect(detectQuotaStop({ engine: 'claude', stdout: out, timedOut: false }), msg).toMatchObject({ pool: 'all models' });
    }
  });
});

describe('recordQuotaStop transaction & bounded credits', () => {
  it('settles once, grants at most 3 credits, records hold, and is idempotent on repeat', () => {
    const db = makeTestDb();
    const core = createCore(db);
    const key = seedTask(core);
    const profile = { engine: 'claude' as const, model: 'claude-opus-5-6' };

    for (let i = 1; i <= 3; i++) {
      const exec = core.reserveExecution(key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true, host: 'pc1', profile })!;
      expect(exec.attempt).toBe(i);
      expect(exec.maxAttempts).toBe(2 + i - 1);
      core.claimNextTask({ taskKey: key, claimedBy: `default#AF-1-a${i}`, executionId: exec.id, host: 'pc1' });

      const res = recordQuotaStop(db, key, { executionId: exec.id, host: 'pc1', detail: "You've hit your Opus limit", pool: 'Opus' }, at(i));
      expect(res).toEqual({ applied: true, refunded: true, attempt: i, maxAttempts: 2 + i, skipListed: false });

      // Calling a second time is an idempotent no-op (zero extra credits, zero extra comments)
      const beforeComments = core.getTask(key).activity.length;
      expect(recordQuotaStop(db, key, { executionId: exec.id, host: 'pc1', detail: "You've hit your Opus limit", pool: 'Opus' }, at(i + 1))).toMatchObject({ applied: false });
      expect(core.getTask(key).activity.length).toBe(beforeComments);
      expect(core.getTask(key).status).toBe('queued');
      expect(core.getTask(key).activity.at(-2)?.body).toBe(`system-reap: stopped by quota (run ${exec.id})`);
    }

    // Budget keeps all 3 used attempts on record and effective max is 5 (base 2 + 3 refunds)
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({
      attemptsUsed: 3, maxAttempts: 5, baseMaxAttempts: 2, quotaRefunds: 3, remaining: 2, exhausted: false,
    });

    // 4th quota stop grants NO credit (still maxAttempts 5) and posts failure/v1
    const exec4 = core.reserveExecution(key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true, host: 'pc1', profile })!;
    expect(exec4).toMatchObject({ attempt: 4, maxAttempts: 5 });
    core.claimNextTask({ taskKey: key, claimedBy: 'default#AF-1-a4', executionId: exec4.id, host: 'pc1' });
    const res4 = recordQuotaStop(db, key, { executionId: exec4.id, host: 'pc1', detail: "You've hit your Opus limit", pool: 'Opus' }, at(10));
    expect(res4).toEqual({ applied: true, refunded: false, attempt: 4, maxAttempts: 5, skipListed: false });
    expect(core.getTask(key).failure).toMatchObject({ attempt: 4, maxAttempts: 5, skipListed: false });

    // 5th stop hits the effective cap and skip-lists; Restart resets to immutable base (2) with 0 refunds
    const exec5 = core.reserveExecution(key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true, host: 'pc1', profile })!;
    core.claimNextTask({ taskKey: key, claimedBy: 'default#AF-1-a5', executionId: exec5.id, host: 'pc1' });
    const res5 = recordQuotaStop(db, key, { executionId: exec5.id, host: 'pc1', detail: "You've hit your Opus limit", pool: 'Opus' }, at(11));
    expect(res5).toEqual({ applied: true, refunded: false, attempt: 5, maxAttempts: 5, skipListed: true });
    expect(core.getTask(key).failure?.skipListed).toBe(true);
    expect(core.reserveExecution(key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true, host: 'pc1', profile })).toBeNull();

    core.restartTask(key);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({
      generation: 2, attemptsUsed: 0, maxAttempts: 2, baseMaxAttempts: 2, quotaRefunds: 0, remaining: 2, exhausted: false,
    });
  });

  it('rejects submitted, cancelled, restarted, wrong-status, and stale-reaped executions', () => {
    const db = makeTestDb();
    const core = createCore(db);
    const profile = { engine: 'claude' as const, model: 'claude-opus-5-6' };

    // Submitted
    const k1 = seedTask(core, { title: 'Submitted' });
    const e1 = core.reserveExecution(k1, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true, host: 'pc1', profile })!;
    core.claimNextTask({ taskKey: k1, claimedBy: 'default#AF-1-a1', executionId: e1.id, host: 'pc1' });
    core.submitResult(k1, { summary: 'done', executionId: e1.id });
    expect(recordQuotaStop(db, k1, { executionId: e1.id, host: 'pc1', detail: 'quota exceeded' }, at(1)).applied).toBe(false);
    expect(core.getTask(k1).status).toBe('in_review');

    // Cancelled
    const k2 = seedTask(core, { title: 'Cancelled' });
    const e2 = core.reserveExecution(k2, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-2', startImmediately: true, host: 'pc1', profile })!;
    core.claimNextTask({ taskKey: k2, claimedBy: 'default#AF-2-a1', executionId: e2.id, host: 'pc1' });
    core.updateStatus(k2, 'cancelled', 'human');
    expect(recordQuotaStop(db, k2, { executionId: e2.id, host: 'pc1', detail: 'quota exceeded' }, at(2)).applied).toBe(false);

    // Stale-reaped first via fenced releaseClaim: attempt is spent, late quota stop is a no-op
    const k3 = seedTask(core, { title: 'Stale-reaped' });
    const e3 = core.reserveExecution(k3, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-3', startImmediately: true, host: 'pc1', profile })!;
    core.claimNextTask({ taskKey: k3, claimedBy: 'default#AF-3-a1', executionId: e3.id, host: 'pc1' });
    releaseClaim(db, k3, at(5), e3.id);
    expect(core.getRetryBudget(k3, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1, maxAttempts: 2, quotaRefunds: 0 });
    expect(recordQuotaStop(db, k3, { executionId: e3.id, host: 'pc1', detail: 'quota exceeded' }, at(6)).applied).toBe(false);

    // Unclaimed queued task settles cleanly without changing status
    const k4 = seedTask(core, { title: 'Unclaimed' });
    const e4 = core.reserveExecution(k4, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-4', startImmediately: true, host: 'pc1', profile })!;
    expect(recordQuotaStop(db, k4, { executionId: e4.id, host: 'pc1', detail: 'quota exceeded' }, at(7))).toMatchObject({ applied: true, refunded: true });
    expect(core.getTask(k4).status).toBe('queued');
  });

  it('resolves an already-ended claiming session and enforces the two-computer guard', () => {
    const db = makeTestDb();
    const core = createCore(db);
    const profile = { engine: 'claude' as const, model: 'claude-opus-5-6' };

    // Healthy dispatcher on box-b also serves default workspace
    core.recordSupervisorHeartbeat({ name: 'disp-a', kind: 'dispatcher', workspaces: ['default'], inFlight: 1, capacity: 2, pollSeconds: 15, host: 'box-a' });
    core.recordSupervisorHeartbeat({ name: 'disp-b', kind: 'dispatcher', workspaces: ['default'], inFlight: 0, capacity: 2, pollSeconds: 15, host: 'box-b' });

    // 1. Unbound task + healthy dispatcher on another host -> NO refund, failure notes Worker host
    const kUnbound = seedTask(core, { title: 'Unbound two hosts' });
    const e1 = core.reserveExecution(kUnbound, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true, host: 'box-a', profile })!;
    core.claimNextTask({ taskKey: kUnbound, claimedBy: 'default#AF-1-a1', executionId: e1.id, host: 'box-a' });
    // End the session BEFORE calling recordQuotaStop (mirrors dispatcher reap ordering)
    core.endAgentSession(kUnbound, e1.id);
    const r1 = recordQuotaStop(db, kUnbound, { executionId: e1.id, host: 'box-a', detail: 'quota exceeded' });
    expect(r1).toEqual({ applied: true, refunded: false, attempt: 1, maxAttempts: 2, skipListed: false });
    expect(core.getRetryBudget(kUnbound, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1, maxAttempts: 2, quotaRefunds: 0 });
    expect(core.getTask(kUnbound).activity.at(-1)?.body.toLowerCase()).toContain('worker host');

    // 2. Task bound to box-a -> refunds normally even with box-b healthy!
    const kBound = seedTask(core, { title: 'Bound to box-a', targetHost: 'box-a' });
    const e2 = core.reserveExecution(kBound, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-2', startImmediately: true, host: 'box-a', profile })!;
    core.claimNextTask({ taskKey: kBound, claimedBy: 'default#AF-2-a1', executionId: e2.id, host: 'box-a' });
    core.endAgentSession(kBound, e2.id);
    const r2 = recordQuotaStop(db, kBound, { executionId: e2.id, host: 'box-a', detail: 'quota exceeded' });
    expect(r2).toEqual({ applied: true, refunded: true, attempt: 1, maxAttempts: 3, skipListed: false });

    // Repair 3: Unbound task stopped BEFORE claiming (status queued) also spends attempt when another host serves the workspace
    const kPre = seedTask(core, { title: 'Unbound pre-claim two hosts' });
    const e3 = core.reserveExecution(kPre, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-3', startImmediately: true, host: 'box-a', profile })!;
    const r3 = recordQuotaStop(db, kPre, { executionId: e3.id, host: 'box-a', detail: 'quota exceeded' });
    expect(r3).toEqual({ applied: true, refunded: false, attempt: 1, maxAttempts: 2, skipListed: false });
    expect(core.getTask(kPre).activity.at(-1)?.body.toLowerCase()).toContain('worker host');
  });

  it('Repair 1 & 4 & 6: core derives claimed from row status, default-model Opus hold blocks default model, and stale release counts no-retry_id compat claim once', () => {
    const db = makeTestDb();
    const core = createCore(db);

    // Repair 1: reserved worker moves task to in_progress via update_status (claimedAt is null) -> core sees in_progress and releases it
    const k1 = seedTask(core, { title: 'update_status in_progress' });
    const e1 = core.reserveExecution(k1, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true, host: 'pc1', profile: { engine: 'claude' } })!;
    core.updateStatus(k1, 'in_progress', 'agent', null, undefined, e1.id);
    const r1 = recordQuotaStop(db, k1, { executionId: e1.id, host: 'pc1', detail: "You've hit your Opus limit", pool: 'Opus' }, at(0));
    expect(r1).toMatchObject({ applied: true, refunded: true });
    expect(core.getTask(k1).status).toBe('queued');
    expect(core.getExecution(e1.id)?.state).toBe('failed');

    // Repair 4: default model ({ engine: 'claude' }, no model named) hit Opus limit -> hold MUST block default Claude on next choice (while allowing Sonnet fallback)
    const q = getQuota(db, at(1));
    const waitDefault = chooseModelForQuota({
      role: 'worker', configured: [{ engine: 'claude' }], engines: defaultEngineSettings(),
      entries: q.entries, holds: q.holds, host: 'pc1', fallbacks: [], exclude: [], now: Date.parse(at(1)()),
    });
    expect(waitDefault).toMatchObject({ kind: 'wait', engine: 'claude' });
    const runSonnet = chooseModelForQuota({
      role: 'worker', configured: [{ engine: 'claude' }], engines: defaultEngineSettings(),
      entries: q.entries, holds: q.holds, host: 'pc1', fallbacks: [{ engine: 'claude', model: 'claude-sonnet-5-6' }], exclude: [], now: Date.parse(at(1)()),
    });
    expect(runSonnet).toMatchObject({ kind: 'run', profiles: [{ engine: 'claude', model: 'claude-sonnet-5-6' }] });

    // Repair 6: compatibility claim labelled -a2 with no retry_id on execution counts attempt 2 once inside releaseClaim
    const k2 = seedTask(core, { title: 'Compat claim no retry_id' });
    const first = core.reserveRetry(k2, { operation: 'dispatcher:implementation', maxAttempts: 2 })!;
    core.settleRetry(first.id, { state: 'failed', reason: 'first crash' });
    const compat = core.claimNextTask({ taskKey: k2, claimedBy: `default#${k2}-a2` })!;
    releaseClaim(db, k2, at(5), compat.executionId, { attempt: 2, maxAttempts: 2 });
    expect(core.getRetryBudget(k2, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 2, maxAttempts: 2, exhausted: true });
    expect(core.reserveExecution(k2, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-2', startImmediately: true })).toBeNull();
  });

  it('holds clear immediately on a newer non-out reading and show in activeWaits while active', () => {
    const db = makeTestDb();
    const core = createCore(db);
    const key = seedTask(core);
    const profile = { engine: 'claude' as const, model: 'claude-opus-5-6' };
    const exec = core.reserveExecution(key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true, host: 'pc1', profile })!;
    recordQuotaStop(db, key, { executionId: exec.id, host: 'pc1', detail: "You've hit your Opus limit", pool: 'Opus' }, at(0));

    // Hold blocks Opus on pc1 and surfaces in activeWaits even with no 100% provider_quota reading
    const q1 = getQuota(db, at(1));
    expect(q1.holds).toHaveLength(1);
    const choice1 = chooseModelForQuota({
      role: 'worker', configured: [profile], engines: defaultEngineSettings(),
      entries: q1.entries, holds: q1.holds, host: 'pc1', fallbacks: [], exclude: [], now: Date.parse(at(1)()),
    });
    expect(choice1).toMatchObject({ kind: 'wait', engine: 'claude', pool: 'Opus' });
    setQuotaWaits(db, { host: 'pc1', role: 'worker', workspace: 'default', waits: [{ taskKey: key, engine: 'claude', pool: 'Opus', resetsAt: q1.holds![0]!.until }] }, at(1));
    expect(getQuota(db, at(2)).waits).toHaveLength(1);

    // Newer reading showing quota available (<100%) clears the hold and wait immediately
    const ticket = beginQuotaRead(db, 'pc1', at(5))!;
    recordQuotaRead(db, {
      host: 'pc1', ...ticket,
      result: { allowed: null, windows: [{ pool: 'all models', minutes: 10080, usedPercent: 40, resetsAt: at(500)() }] },
    }, at(5));
    const q2 = getQuota(db, at(6));
    expect(q2.holds).toEqual([]);
    expect(q2.waits).toEqual([]);
    const choice2 = chooseModelForQuota({
      role: 'worker', configured: [profile], engines: defaultEngineSettings(),
      entries: q2.entries, holds: q2.holds, host: 'pc1', fallbacks: [], exclude: [], now: Date.parse(at(6)()),
    });
    expect(choice2).toMatchObject({ kind: 'run', profiles: [profile] });

    // Round 2 (4): default Claude ({ engine: 'claude' }) hit Opus limit; a newer reading where Opus only is STILL 100% must NOT clear or suppress the hold
    const kDef = seedTask(core, { title: 'Default Claude newer reading still out' });
    const eDef = core.reserveExecution(kDef, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-2', startImmediately: true, host: 'pc1', profile: { engine: 'claude' } })!;
    recordQuotaStop(db, kDef, { executionId: eDef.id, host: 'pc1', detail: "You've hit your Opus limit", pool: 'Opus' }, at(10));
    const t2 = beginQuotaRead(db, 'pc1', at(20))!;
    recordQuotaRead(db, {
      host: 'pc1', ...t2,
      result: { allowed: null, windows: [{ pool: 'all models', minutes: 10080, usedPercent: 25, resetsAt: at(500)() }, { pool: 'Opus only', minutes: 10080, usedPercent: 100, resetsAt: at(500)() }] },
    }, at(20));
    const q3 = getQuota(db, at(21));
    expect(q3.holds).toHaveLength(1);
    expect(chooseModelForQuota({
      role: 'worker', configured: [{ engine: 'claude' }], engines: defaultEngineSettings(),
      entries: q3.entries, holds: q3.holds, host: 'pc1', fallbacks: [], exclude: [], now: Date.parse(at(21)()),
    })).toMatchObject({ kind: 'wait', engine: 'claude' });
    // Once Opus only drops below 100%, BOTH getQuota and chooseModelForQuota clear it
    const t3 = beginQuotaRead(db, 'pc1', at(30))!;
    recordQuotaRead(db, {
      host: 'pc1', ...t3,
      result: { allowed: null, windows: [{ pool: 'all models', minutes: 10080, usedPercent: 25, resetsAt: at(500)() }, { pool: 'Opus only', minutes: 10080, usedPercent: 15, resetsAt: at(500)() }] },
    }, at(30));
    const q4 = getQuota(db, at(31));
    expect(q4.holds).toEqual([]);
    expect(chooseModelForQuota({
      role: 'worker', configured: [{ engine: 'claude' }], engines: defaultEngineSettings(),
      entries: q4.entries, holds: q4.holds, host: 'pc1', fallbacks: [], exclude: [], now: Date.parse(at(31)()),
    })).toMatchObject({ kind: 'run', profiles: [{ engine: 'claude' }] });

    // Launched Opus profile hit 'all models' limit: without a newer reading Sonnet waits too; with a newer reading
    // showing all models 50% and Opus only 100%, Sonnet runs while Opus and unnamed Claude wait; once good, all three run
    const sonnet = { engine: 'claude' as const, model: 'claude-sonnet-5-6' };
    const unnamed = { engine: 'claude' as const };
    const kOp = seedTask(core, { title: 'Opus profile still out' });
    const eOp = core.reserveExecution(kOp, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-3', startImmediately: true, host: 'pc1', profile })!;
    recordQuotaStop(db, kOp, { executionId: eOp.id, host: 'pc1', detail: "You've hit your weekly limit", pool: 'all models' }, at(40));
    const qPre = getQuota(db, at(41));
    expect(chooseModelForQuota({
      role: 'worker', configured: [sonnet], engines: defaultEngineSettings(),
      entries: qPre.entries, holds: qPre.holds, host: 'pc1', fallbacks: [], exclude: [], now: Date.parse(at(41)()),
    })).toMatchObject({ kind: 'wait', engine: 'claude', pool: 'all models' });

    const t4 = beginQuotaRead(db, 'pc1', at(50))!;
    recordQuotaRead(db, {
      host: 'pc1', ...t4,
      result: { allowed: null, windows: [{ pool: 'all models', minutes: 10080, usedPercent: 50, resetsAt: at(500)() }, { pool: 'Opus only', minutes: 10080, usedPercent: 100, resetsAt: at(500)() }] },
    }, at(50));
    const q5 = getQuota(db, at(51));
    expect(q5.holds).toHaveLength(1);
    const pick5 = (p: typeof profile | typeof sonnet | typeof unnamed) => chooseModelForQuota({
      role: 'worker', configured: [p], engines: defaultEngineSettings(),
      entries: q5.entries, holds: q5.holds, host: 'pc1', fallbacks: [], exclude: [], now: Date.parse(at(51)()),
    });
    expect(pick5(sonnet)).toMatchObject({ kind: 'run', profiles: [sonnet] });
    expect(pick5(profile)).toMatchObject({ kind: 'wait', engine: 'claude', pool: 'Opus only' });
    expect(pick5(unnamed)).toMatchObject({ kind: 'wait', engine: 'claude' });

    const t5 = beginQuotaRead(db, 'pc1', at(60))!;
    recordQuotaRead(db, {
      host: 'pc1', ...t5,
      result: { allowed: null, windows: [{ pool: 'all models', minutes: 10080, usedPercent: 50, resetsAt: at(500)() }, { pool: 'Opus only', minutes: 10080, usedPercent: 15, resetsAt: at(500)() }] },
    }, at(60));
    const q6 = getQuota(db, at(61));
    expect(q6.holds).toEqual([]);
    for (const p of [sonnet, profile, unnamed]) {
      expect(chooseModelForQuota({
        role: 'worker', configured: [p], engines: defaultEngineSettings(),
        entries: q6.entries, holds: q6.holds, host: 'pc1', fallbacks: [], exclude: [], now: Date.parse(at(61)()),
      })).toMatchObject({ kind: 'run', profiles: [p] });
    }
  });

  it('releaseClaim rechecks stale heartbeat/session inside tx and preserves interactive claims without retry rows', () => {
    const db = makeTestDb();
    const core = createCore(db);
    const k1 = seedTask(core, { title: 'Interactive claim' });
    const interactive = core.claimNextTask({ taskKey: k1, claimedBy: 'person-1' })!;
    const live = core.listLiveAgents().find((a) => a.key === k1)!;
    // Refuses when heartbeat is newer than staleBefore
    expect(() => releaseClaim(db, k1, at(10), interactive.executionId, { staleBefore: '2000-01-01T00:00:00.000Z', agentSessionId: live.agentSessionId })).toThrow();
    // Succeeds when staleBefore is ahead of heartbeat; interactive claim has no retry row and releases cleanly
    releaseClaim(db, k1, at(10), interactive.executionId, { staleBefore: '2099-01-01T00:00:00.000Z', agentSessionId: live.agentSessionId });
    expect(core.getTask(k1).status).toBe('queued');
  });

  it('refunds review quota stops without touching worker budget/claim/status, ignores otherHost, honors input engine/model, and supports Restart', () => {
    const db = makeTestDb();
    const core = createCore(db);
    // Two healthy dispatchers on different hosts must NEVER block review refunds
    core.recordSupervisorHeartbeat({ name: 'disp-a', kind: 'dispatcher', workspaces: ['default'], inFlight: 0, capacity: 2, pollSeconds: 15, host: 'box-a' });
    core.recordSupervisorHeartbeat({ name: 'disp-b', kind: 'dispatcher', workspaces: ['default'], inFlight: 0, capacity: 2, pollSeconds: 15, host: 'box-b' });

    const key = seedTask(core, { title: 'Review quota stop' });
    const wExec = core.reserveExecution(key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true, host: 'box-a', profile: { engine: 'claude', model: 'claude-opus-5-6' } })!;
    core.claimNextTask({ taskKey: key, claimedBy: 'default#AF-1-a1', executionId: wExec.id, host: 'box-a' });
    core.submitResult(key, { summary: 'done', executionId: wExec.id });
    const workerBudgetBefore = core.getRetryBudget(key, 'dispatcher:implementation');

    // 3 review quota stops refund even with two dispatchers; input engine/model records hold on member 2 (codex) instead of exec profile (claude)
    for (let i = 1; i <= 3; i++) {
      const rExec = core.reserveExecution(key, { operation: 'reviewer:implementation', maxAttempts: 1, owner: 'default#reviewer', startImmediately: true, profile: { engine: 'claude', model: 'claude-sonnet-5-6' } })!;
      const res = recordQuotaStop(db, key, { executionId: rExec.id, host: 'box-a', engine: 'codex', model: 'gpt-6.3-astra', detail: 'You exceeded your current quota' }, at(i));
      expect(res).toEqual({ applied: true, refunded: true, attempt: i, maxAttempts: 1 + i, skipListed: false });
      expect(core.getTask(key).status).toBe('in_review');
      expect(core.getTask(key).failure).toBeNull();
    }
    expect(getQuota(db, at(4)).holds).toMatchObject([{ host: 'box-a', engine: 'codex', model: 'gpt-6.3-astra' }]);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toEqual(workerBudgetBefore);

    // 4th stop exhausts budget and posts source:'reviewer' skipListed failure so restartTask resets to baseMaxAttempts=1
    const rExec4 = core.reserveExecution(key, { operation: 'reviewer:implementation', maxAttempts: 1, owner: 'default#reviewer', startImmediately: true, profile: { engine: 'codex', model: 'gpt-6.3-astra' } })!;
    const res4 = recordQuotaStop(db, key, { executionId: rExec4.id, host: 'box-a', detail: 'You exceeded your current quota' }, at(5));
    expect(res4).toEqual({ applied: true, refunded: false, attempt: 4, maxAttempts: 4, skipListed: true });
    expect(core.getTask(key).failure).toMatchObject({ source: 'reviewer', skipListed: true });
    core.restartTask(key);
    expect(core.getRetryBudget(key, 'reviewer:implementation')).toMatchObject({ generation: 2, attemptsUsed: 0, maxAttempts: 1, baseMaxAttempts: 1, quotaRefunds: 0 });
  });
});
