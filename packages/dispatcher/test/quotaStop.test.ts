import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dispatcher } from '../src/dispatcher.js';
import { parseConfig } from '../src/config.js';
import { worktreePath } from '../src/folderGuard.js';
import { makeConfig, makeCore, makeDeps, makeFakeConsole, makeFakeSpawn, seedQueued } from './helpers.js';

const roots: string[] = [];
function makeRepo(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-quota-stop-')));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
});

const CLAUDE_QUOTA_ERR = JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: "You've hit your Opus limit" });
const CLAUDE_OTHER_ERR = JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'API Error: 500 internal error' });

describe('dispatcher mid-run & pre-claim quota stop', () => {
  it('Claude exit-0 is_error quota stop refunds up to 3 then spends on 4th; non-quota exit-0 is_error spends immediately', async () => {
    // 1. Non-quota Claude exit-0 is_error before claim spends attempt immediately (no unlimited free retry)
    const core1 = makeCore('ws', makeRepo());
    const k1 = seedQueued(core1, 'ws', 'Non-quota exit-0 error');
    const f1 = makeFakeSpawn();
    const d1 = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core1, f1.spawn, { host: 'pc1', now: () => 1_000_000 }));
    await d1.tick();
    expect(f1.calls).toHaveLength(1);
    f1.calls[0]!.child.emitStdout(CLAUDE_OTHER_ERR);
    await f1.calls[0]!.child.exit(0);
    await d1.tick();
    expect(core1.getRetryBudget(k1, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 2, maxAttempts: 2 });
    expect(f1.calls).toHaveLength(2);
    f1.calls[1]!.child.emitStdout(CLAUDE_OTHER_ERR);
    await f1.calls[1]!.child.exit(0);
    await d1.tick();
    expect(core1.getTask(k1).failure?.skipListed).toBe(true);
    expect(f1.calls).toHaveLength(2); // stopped at maxAttempts=2
    d1.stop();

    // 2. Quota Claude exit-0 is_error refunds up to 3 times (using fallback or fresh time), then 4th spends
    const core2 = makeCore('ws', makeRepo());
    core2.setEngineSettings({ claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } });
    core2.setAgentModels({ global: { stages: { implementation: { engine: 'claude', model: 'claude-opus-5-6' } } }, workspaces: {} });
    const k2 = seedQueued(core2, 'ws', 'Quota exit-0 bounded');
    const f2 = makeFakeSpawn();
    let clock = Date.now();
    const d2 = new Dispatcher(makeConfig({ maxAttempts: 1 }), makeDeps(core2, f2.spawn, { host: 'pc1', now: () => clock }));

    for (let i = 0; i < 4; i++) {
      await d2.tick();
      expect(f2.calls).toHaveLength(i + 1);
      f2.calls[i]!.child.emitStdout(CLAUDE_QUOTA_ERR);
      await f2.calls[i]!.child.exit(0);
      // Advance clock past the 60m hold so the next tick tries again
      clock += 61 * 60_000;
    }
    await d2.tick();
    // 3 refunds on base 1 => 4 attempts total, 4th stop spent the final slot and skip-listed
    expect(f2.calls).toHaveLength(4);
    expect(core2.getRetryBudget(k2, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 4, maxAttempts: 4, baseMaxAttempts: 1, quotaRefunds: 3, exhausted: true });
    expect(core2.getTask(k2).failure?.skipListed).toBe(true);
    d2.stop();
  });

  it('claimed quota stop keeps worktree, switches to fallback model, preserves system-reap marker, and never stops an already-running task', async () => {
    const repo = makeRepo();
    const core = makeCore('ws', repo);
    core.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: false } });
    core.setAgentModels({
      global: {
        stages: { implementation: { engine: 'claude', model: 'claude-opus-5-6' } },
        reviewers: [{ engine: 'antigravity', model: 'gemini-4-neon' }],
      },
      workspaces: {},
    });
    core.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'codex', model: 'gpt-6.3-astra' }] });
    const k1 = seedQueued(core, 'ws', 'Task hits quota');
    const k2 = seedQueued(core, 'ws', 'Already running task');
    const fake = makeFakeSpawn();
    const d = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'], maxConcurrent: 2, maxAttempts: 2 }), {
      ...makeDeps(core, fake.spawn, { host: 'pc1', now: () => Date.UTC(2026, 11, 29, 9) }),
      resolveCodex: () => ({ command: 'codex.exe', args: [] }),
      folderGuard: { readStartTimes: () => new Map() },
    });

    await d.tick();
    expect(fake.calls).toHaveLength(2);
    const e1 = fake.calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID']!;
    core.claimNextTask({ taskKey: k1, claimedBy: fake.calls[0]!.req.env['AGENTFACTORY_WORKER']!, executionId: e1, host: 'pc1' });
    mkdirSync(worktreePath(repo, k1), { recursive: true });
    const e2 = fake.calls[1]!.req.env['AGENTFACTORY_EXECUTION_ID']!;
    core.claimNextTask({ taskKey: k2, claimedBy: fake.calls[1]!.req.env['AGENTFACTORY_WORKER']!, executionId: e2, host: 'pc1' });

    // k1 hits quota mid-run; k2 is already running on Claude
    fake.calls[0]!.child.emitStdout(CLAUDE_QUOTA_ERR);
    await fake.calls[0]!.child.exit(0);
    await d.tick();

    // k2 is NOT killed by the new hold
    expect(fake.calls[1]!.child.killed).toBe(false);
    // k1 worktree kept, exact system-reap marker posted, attempt refunded (maxAttempts=3), and k1 resumed on Codex fallback
    expect(existsSync(worktreePath(repo, k1))).toBe(true);
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls[2]!.req.command).toBe('codex.exe');
    expect(fake.calls[2]!.req.args).toContain('gpt-6.3-astra');
    expect(core.getRetryBudget(k1, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 2, maxAttempts: 3, baseMaxAttempts: 2, quotaRefunds: 1 });
    expect(core.getTask(k1).activity.some((a) => a.type === 'status_change' && a.body === `system-reap: stopped by quota (run ${e1})`)).toBe(true);
    d.stop();
  });

  it('effective maxAttempts after refund prevents premature skip-list on subsequent ordinary failure', async () => {
    const core = makeCore('ws', makeRepo());
    core.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: false } });
    core.setAgentModels({ global: { stages: { implementation: { engine: 'claude', model: 'claude-opus-5-6' } }, reviewers: [{ engine: 'antigravity', model: 'gemini-4-neon' }] }, workspaces: {} });
    core.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'codex', model: 'gpt-6.3-astra' }] });
    const key = seedQueued(core, 'ws', 'Refund then ordinary crash');
    const fake = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), {
      ...makeDeps(core, fake.spawn, { host: 'pc1', now: () => Date.UTC(2026, 11, 29, 9) }),
      resolveCodex: () => ({ command: 'codex.exe', args: [] }),
      folderGuard: { readStartTimes: () => new Map() },
    });

    // Attempt 1 hits quota -> refunded (effectiveMax = 3)
    await d.tick();
    const e1 = fake.calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID']!;
    core.claimNextTask({ taskKey: key, claimedBy: fake.calls[0]!.req.env['AGENTFACTORY_WORKER']!, executionId: e1, host: 'pc1' });
    fake.calls[0]!.child.emitStdout(CLAUDE_QUOTA_ERR);
    await fake.calls[0]!.child.exit(0);
    await d.tick();

    // Attempt 2 crashes normally -> attempt 2/3, NOT skip-listed!
    expect(fake.calls).toHaveLength(2);
    const e2 = fake.calls[1]!.req.env['AGENTFACTORY_EXECUTION_ID']!;
    core.claimNextTask({ taskKey: key, claimedBy: fake.calls[1]!.req.env['AGENTFACTORY_WORKER']!, executionId: e2, host: 'pc1' });
    await fake.calls[1]!.child.exit(1);
    await d.tick();

    expect(core.getTask(key).failure?.skipListed).toBe(false);
    expect(fake.calls).toHaveLength(3); // Attempt 3 runs!
    d.stop();
  });

  it('Codex failed MCP tool call remains an ordinary spent failure', async () => {
    const core = makeCore('ws', makeRepo());
    core.setEngineSettings({ claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: false } });
    core.setAgentModels({ global: { stages: { implementation: { engine: 'codex', model: 'gpt-6.3-astra' } } }, workspaces: {} });
    const key = seedQueued(core, 'ws', 'Codex MCP error');
    const fake = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, fake.spawn, { host: 'pc1', now: () => Date.UTC(2026, 11, 29, 9) }));

    await d.tick();
    fake.calls[0]!.child.emitStdout('{"type":"item.completed","item":{"type":"mcp_tool_call","status":"failed","error":"quota exceeded"}}\n');
    await fake.calls[0]!.child.exit(0);
    await d.tick();
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 2, maxAttempts: 2, quotaRefunds: 0 });
    d.stop();
  });

  it('stale reaper winning first spends attempt and late quota stop is a no-op', async () => {
    const core = makeCore('ws', makeRepo());
    const key = seedQueued(core, 'ws', 'Stale beats quota stop');
    const fake1 = makeFakeSpawn();
    const t0 = Date.now();
    const d1 = new Dispatcher(makeConfig({ maxAttempts: 2, staleClaimMinutes: 60 }), makeDeps(core, fake1.spawn, { host: 'pc1', now: () => t0 }));
    await d1.tick();
    const e1 = fake1.calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID']!;
    core.claimNextTask({ taskKey: key, claimedBy: fake1.calls[0]!.req.env['AGENTFACTORY_WORKER']!, executionId: e1, host: 'pc1' });

    // Stale reaper on another instance runs after 90m and wins first
    const fake2 = makeFakeSpawn();
    const console2 = makeFakeConsole();
    const d2 = new Dispatcher(makeConfig({ maxAttempts: 2, staleClaimMinutes: 60 }), {
      ...makeDeps(core, fake2.spawn, { host: 'pc1', now: () => t0 + 90 * 60_000, console: console2 }),
      folderGuard: { readStartTimes: () => new Map() },
    });
    await d2.tick();
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 2, maxAttempts: 2, quotaRefunds: 0 });

    // Late quota exit from d1's old child is a no-op (no refund, no release of d2's claim)
    fake1.calls[0]!.child.emitStdout(CLAUDE_QUOTA_ERR);
    await fake1.calls[0]!.child.exit(0);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 2, maxAttempts: 2, quotaRefunds: 0 });
    d1.stop();
    d2.stop();
  });

  it('Repair 1 & 4: update_status(in_progress) quota stop settles cleanly, applied:false while open falls back, and default Claude Opus hold does not immediately relaunch', async () => {
    // 1a. Reserved worker calls update_status(in_progress) directly without claimNextTask, then hits Opus limit on default Claude
    const core1 = makeCore('ws', '/repo/ws');
    core1.setEngineSettings({ claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } });
    const k1 = seedQueued(core1, 'ws', 'Direct in_progress + default Claude Opus hold');
    const f1 = makeFakeSpawn();
    const d1 = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core1, f1.spawn, { host: 'pc1', now: () => Date.now() }));
    await d1.tick();
    const e1 = f1.calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID']!;
    core1.updateStatus(k1, 'in_progress', 'agent', null, undefined, e1);
    f1.calls[0]!.child.emitStdout(CLAUDE_QUOTA_ERR);
    await f1.calls[0]!.child.exit(0);
    // Execution and attempt are settled, task is back in queued
    expect(core1.getTask(k1).status).toBe('queued');
    expect(core1.getExecution(e1)?.state).toBe('failed');
    // Next tick MUST hold default Claude (no immediate relaunch!)
    await d1.tick();
    expect(f1.calls).toHaveLength(1);
    d1.stop();

    // 1b. If recordQuotaStop returns applied:false while execution is STILL open, dispatcher falls back to ordinary failure (never leaves execution open)
    const core2 = makeCore('ws', '/repo/ws');
    const k2 = seedQueued(core2, 'ws', 'Applied false while open');
    const wrapped = { ...core2, recordQuotaStop: () => ({ applied: false, refunded: false, attempt: 1, maxAttempts: 2, skipListed: false }) };
    const f2 = makeFakeSpawn();
    const d2 = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(wrapped as never, f2.spawn, { host: 'pc1', now: () => Date.now() }));
    await d2.tick();
    const e2 = f2.calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID']!;
    f2.calls[0]!.child.emitStdout(CLAUDE_QUOTA_ERR);
    await f2.calls[0]!.child.exit(0);
    expect(core2.getExecution(e2)?.state).toBe('failed');
    d2.stop();
  });

  it('Repair 6: stale reaper counts compatibility claim without retry_id once so another dispatcher cannot relaunch attempt 2', async () => {
    const core = makeCore('ws', '/repo/ws');
    const key = seedQueued(core, 'ws', 'Compat stale claim');
    const r1 = core.reserveRetry(key, { operation: 'dispatcher:implementation', maxAttempts: 2 })!;
    core.settleRetry(r1.id, { state: 'failed', reason: 'crash 1' });
    core.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: `ws#${key}-a2` });

    const f1 = makeFakeSpawn();
    const d1 = new Dispatcher(makeConfig({ maxAttempts: 2, staleClaimMinutes: 60 }), makeDeps(core, f1.spawn, { host: 'pc1', now: () => Date.now() + 90 * 60_000 }));
    await d1.tick();
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 2, maxAttempts: 2, exhausted: true });
    expect(f1.calls).toHaveLength(0);
    d1.stop();
  });

  it('Round 2 (9): Claude exit-0 is_error followed by wrapper diagnostic line spends attempt instead of clean-exit refund', async () => {
    const core = makeCore('ws', '/repo/ws');
    const key = seedQueued(core, 'ws', 'Trailing diagnostic line');
    const f = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ maxAttempts: 1 }), makeDeps(core, f.spawn, { host: 'pc1', now: () => Date.now() }));
    await d.tick();
    expect(f.calls).toHaveLength(1);
    f.calls[0]!.child.emitStdout(`${CLAUDE_OTHER_ERR}\n[wrapper] exited 0\n`);
    await f.calls[0]!.child.exit(0);
    await d.tick();
    expect(f.calls).toHaveLength(1);
    expect(core.getTask(key).failure?.skipListed).toBe(true);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1, maxAttempts: 1, exhausted: true });
    d.stop();
  });
});
