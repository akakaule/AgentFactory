import { describe, expect, it, vi } from 'vitest';
import { createCore, formatReviewRevision, openDb, runMigrations } from '@agentfactory/core';
import { parseConfig } from '../src/config.js';
import { createIntakeProvider } from '../src/createProvider.js';
import { FixtureTaskIntakeDecisionProvider, IntakeProviderError } from '../src/provider.js';
import { JevTaskIntakeDecisionProvider } from '../src/providers/jev.js';
import { IntakeSupervisor } from '../src/supervisor.js';

describe('intake supervisor', () => {
  function setup() {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], settleSeconds: 0 });
    const task = core.createTask({ title: 'one', spec: 's', acceptanceCriteria: 'a' });
    const config = parseConfig({ db: ':memory:', provider: { name: 'fixture' } });
    return { db, core, task, config };
  }

  it('reassesses an edited revision', async () => {
    const { core, task, config } = setup();
    const provider = new FixtureTaskIntakeDecisionProvider();
    const assess = vi.spyOn(provider, 'assess');
    const supervisor = new IntakeSupervisor(config, { core, provider });
    await supervisor.tick();
    core.updateTask(task.key, { title: 'edited' });
    await supervisor.tick();
    expect(assess).toHaveBeenCalledTimes(2);
    expect(core.getTask(task.key).intake?.state).toBe('current');
  });

  it('applies live workspace-policy opt-out before provider input', async () => {
    const { core, config } = setup();
    core.updateWorkspace('default', { policy: 'PRIVATE_POLICY_SENTINEL' });
    const provider = new FixtureTaskIntakeDecisionProvider();
    const assess = vi.spyOn(provider, 'assess');
    const supervisor = new IntakeSupervisor(config, { core, provider });
    await supervisor.tick();
    expect(JSON.stringify(assess.mock.calls)).not.toContain('PRIVATE_POLICY_SENTINEL');
  });

  it('changes outgoing policy text when the live setting changes without restarting', async () => {
    const { core, config } = setup();
    core.updateWorkspace('default', { policy: 'PRIVATE_POLICY_SENTINEL' });
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], settleSeconds: 0, sendWorkspacePolicy: true });
    const fetchImpl = vi.fn().mockImplementation(async () => new Response('{}', { status: 400 }));
    const provider = new JevTaskIntakeDecisionProvider({ endpoint: 'https://example.test', apiKey: 'test', model: 'test', sendWorkspacePolicy: true, fetchImpl });
    const supervisor = new IntakeSupervisor(config, { core, provider });
    await supervisor.tick();
    expect(fetchImpl.mock.calls[0]?.[1].body).toContain('PRIVATE_POLICY_SENTINEL');
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], settleSeconds: 0, sendWorkspacePolicy: false });
    core.createTask({ title: 'two', spec: 's', acceptanceCriteria: 'a' });
    await supervisor.tick();
    expect(fetchImpl.mock.calls[1]?.[1].body).not.toContain('PRIVATE_POLICY_SENTINEL');
  });

  it('stops polling after auth failure and refunds its attempt', async () => {
    const { core, db, config } = setup();
    const assess = vi.fn().mockRejectedValue(new IntakeProviderError('auth', 'sanitized'));
    const exit = vi.fn();
    const supervisor = new IntakeSupervisor(config, { core, provider: { name: 'fixture', assess }, exit });
    await supervisor.safeTick();
    await supervisor.safeTick();
    expect(assess).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM retry_attempt').get()).toMatchObject({ n: 0 });
  });

  it('retries invalid responses after durable backoff', async () => {
    const { core, db, task, config } = setup();
    const fixture = new FixtureTaskIntakeDecisionProvider();
    const assess = vi.fn().mockRejectedValueOnce(new IntakeProviderError('invalid_response', 'sanitized')).mockImplementation((...args: Parameters<typeof fixture.assess>) => fixture.assess(...args));
    const supervisor = new IntakeSupervisor(config, { core, provider: { name: 'fixture', assess } });
    await supervisor.tick();
    expect(core.getTask(task.key).intake).toBeNull();
    await supervisor.tick();
    expect(assess).toHaveBeenCalledTimes(1);
    db.prepare("UPDATE retry_attempt SET settled_at = '2020-01-01T00:00:00.000Z'").run();
    await supervisor.tick();
    expect(assess).toHaveBeenCalledTimes(2);
    expect(core.getTask(task.key).intake?.state).toBe('current');
  });

  it('treats HTTP 529 as retryable overload', async () => {
    const { core, db, task, config } = setup();
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], settleSeconds: 0, maxAttempts: 2 });
    const provider = new JevTaskIntakeDecisionProvider({ endpoint: 'https://example.test', apiKey: 'test', model: 'test', fetchImpl: vi.fn().mockResolvedValue(new Response('{}', { status: 529 })) });
    const supervisor = new IntakeSupervisor(config, { core, provider });
    await supervisor.tick();
    expect(core.getTask(task.key).intake).toBeNull();
    await supervisor.tick();
    expect(db.prepare('SELECT COUNT(*) AS n FROM retry_attempt').get()).toMatchObject({ n: 1 });
    db.prepare("UPDATE retry_attempt SET settled_at = '2020-01-01T00:00:00.000Z'").run();
    await supervisor.tick();
    await supervisor.tick();
    await supervisor.tick();
    expect(db.prepare('SELECT COUNT(*) AS n FROM retry_attempt').get()).toMatchObject({ n: 2 });
    expect(core.getTask(task.key).intake?.state).toBe('unavailable');
    expect(core.intakeHistory(task.key)).toHaveLength(1);
  });
  it('uses fixture decisions, selection ordering, reservations, and the intake heartbeat', async () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], maxPerTick: 5, settleSeconds: 0 });
    const queued = core.createTask({ title: 'queued', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(queued.key, 'queued', 'human');
    const backlog = core.createTask({ title: 'backlog', spec: 's', acceptanceCriteria: 'a' });
    const supervisor = new IntakeSupervisor(parseConfig({ db: ':memory:', provider: { name: 'fixture' } }), {
      core, provider: new FixtureTaskIntakeDecisionProvider(), console: { log() {}, warn() {}, error() {} },
    });
    await supervisor.tick();
    expect(core.getTask(queued.key).intake?.state).toBe('current');
    expect(core.getTask(backlog.key).intake?.state).toBe('current');
    expect(core.listSupervisors()[0]?.kind).toBe('intake');
    const attempts = db.prepare("SELECT a.state FROM retry_attempt a JOIN retry_budget b ON b.id = a.budget_id WHERE b.operation LIKE 'intake:assess:%'").all() as Array<{ state: string }>;
    expect(attempts.every((a) => a.state === 'succeeded')).toBe(true);
  });

  it('reports the version of its own build with its heartbeat', async () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    const supervisor = new IntakeSupervisor(parseConfig({ db: ':memory:', provider: { name: 'fixture' } }), {
      core, provider: new FixtureTaskIntakeDecisionProvider(), console: { log() {}, warn() {}, error() {} }, version: '0.3.0-2-gabc1234',
    });
    await supervisor.tick();
    expect(core.listSupervisors()[0]?.version).toBe('0.3.0-2-gabc1234');
  });

  it('reports the host it runs on with its heartbeat', async () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    const supervisor = new IntakeSupervisor(parseConfig({ db: ':memory:', provider: { name: 'fixture' } }), {
      core, provider: new FixtureTaskIntakeDecisionProvider(), console: { log() {}, warn() {}, error() {} }, host: 'agentvm01',
    });
    await supervisor.tick();
    expect(core.listSupervisors()[0]?.host).toBe('agentvm01');
  });

  it('assesses a held task (spec written, waiting to be built) without waiting out settleSeconds, and releases it', async () => {
    const { core, config } = setup();
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], settleSeconds: 3600 });
    const t = core.createTask({ title: 'feature', spec: 'intent', stage: 'description' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'writer' });
    const sub = core.submitResult(t.key, { summary: 'spec', spec: 'the written spec', acceptanceCriteria: 'AC1' }).submission!;
    // a clean review bound to the submission it read (only a bound one auto-advances a tracked doc stage)
    const run = core.reserveExecution(t.key, { operation: 'reviewer:description', maxAttempts: 2, startImmediately: true })!;
    core.addComment(t.key, { actor: 'agent', executionId: run.id, body: `ai-review/v1 - clean (codex)\nok\n\`\`\`json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n\`\`\`\n${formatReviewRevision({ submissionId: sub.id })}` });
    core.settleRetry(run.id, { state: 'succeeded' });
    expect(core.getTask(t.key).intakeHold).not.toBeNull();
    const provider = new FixtureTaskIntakeDecisionProvider();
    const assess = vi.spyOn(provider, 'assess');
    await new IntakeSupervisor(config, { core, provider }).tick();
    expect(assess).toHaveBeenCalledTimes(1); // the held task only: the settling backlog task waits
    expect(core.getTask(t.key)).toMatchObject({ intakeHold: null, intake: { state: 'current' } });
  });

  it('accepts default-off configuration without a provider for safe startup checks', () => {
    expect(parseConfig({ db: ':memory:' }).provider).toBeUndefined();
  });

  it('keeps running a tick when heartbeat recording fails', async () => {
    const { core, task, config } = setup();
    const warn = vi.fn();
    const supervisor = new IntakeSupervisor(config, {
      core: {
        ...core,
        recordSupervisorHeartbeat: () => { throw new Error('heartbeat db locked'); },
      },
      provider: new FixtureTaskIntakeDecisionProvider(),
      console: { log() {}, warn, error() {} },
    });
    await supervisor.tick();
    expect(warn).toHaveBeenCalledWith('[intake] heartbeat failed:', expect.any(Error));
    expect(core.getTask(task.key).intake?.state).toBe('current');
  });

  it('isolates per-task errors (e.g. deleted task) so remaining candidates still get assessed', async () => {
    const { core, task, config } = setup();
    const second = core.createTask({ title: 'two', spec: 's', acceptanceCriteria: 'a' });
    const error = vi.fn();
    const supervisor = new IntakeSupervisor(config, {
      core: {
        ...core,
        getTask: (key) => {
          if (key === task.key) throw new Error('task deleted mid-tick');
          return core.getTask(key);
        },
      },
      provider: new FixtureTaskIntakeDecisionProvider(),
      console: { log() {}, warn() {}, error },
    });
    await supervisor.tick();
    expect(error).toHaveBeenCalledWith(`[intake] failed to assess ${task.key}:`, expect.any(Error));
    expect(core.getTask(second.key).intake?.state).toBe('current');
  });

  it('queries only active eligible non-archived task statuses and skips listing when off', async () => {
    const { core, config } = setup();
    const listTasks = vi.spyOn(core, 'listTasks');
    const supervisor = new IntakeSupervisor(config, { core, provider: new FixtureTaskIntakeDecisionProvider() });
    await supervisor.tick();
    expect(listTasks.mock.calls).toEqual([
      [{ status: 'queued', archived: false }],
      [{ status: 'backlog', archived: false }],
      [{ status: 'in_progress', archived: false }],
    ]);

    listTasks.mockClear();
    core.setIntakeSettings({ mode: 'off', workspaces: ['default'] });
    await supervisor.tick();
    expect(listTasks).not.toHaveBeenCalled();
  });

  it('wires config.provider.sendWorkspacePolicy through to JevTaskIntakeDecisionProvider', async () => {
    const state = {
      key: 'AF-1', title: 'T', spec: 'S', acceptanceCriteria: 'A', stage: 'implementation' as const,
      plan: null, links: [], attachmentCount: 0, workspacePolicy: 'SECRET_POLICY',
    };
    const fetchDefault = vi.fn().mockResolvedValue(new Response('{}', { status: 400 }));
    const cfgOff = parseConfig({ db: ':memory:', provider: { name: 'jev', endpoint: 'https://example.test' } });
    const pOff = createIntakeProvider(cfgOff.provider!, { TYPESAFE_API_KEY: 'k' }, fetchDefault);
    await expect(pOff.assess(state, new AbortController().signal)).rejects.toThrow();
    expect(fetchDefault.mock.calls[0]?.[1]?.body).not.toContain('SECRET_POLICY');

    const fetchOn = vi.fn().mockResolvedValue(new Response('{}', { status: 400 }));
    const cfgOn = parseConfig({ db: ':memory:', provider: { name: 'jev', endpoint: 'https://example.test', sendWorkspacePolicy: true } });
    const pOn = createIntakeProvider(cfgOn.provider!, { TYPESAFE_API_KEY: 'k' }, fetchOn);
    await expect(pOn.assess(state, new AbortController().signal)).rejects.toThrow();
    expect(fetchOn.mock.calls[0]?.[1]?.body).toContain('SECRET_POLICY');
  });

  it('honors config.settleSeconds as a local floor over live board settleSeconds', async () => {
    const { core, task } = setup();
    const now = Date.parse(task.updatedAt) + 10_000; // 10s after creation
    const config = parseConfig({ db: ':memory:', settleSeconds: 30, provider: { name: 'fixture' } });
    const provider = new FixtureTaskIntakeDecisionProvider();
    const assess = vi.spyOn(provider, 'assess');
    // Board settleSeconds is 0, but local floor is 30s -> waits at +10s
    await new IntakeSupervisor(config, { core, provider, now: () => now }).tick();
    expect(assess).not.toHaveBeenCalled();
    // At +35s -> eligible
    await new IntakeSupervisor(config, { core, provider, now: () => now + 25_000 }).tick();
    expect(assess).toHaveBeenCalledTimes(1);
  });
});
