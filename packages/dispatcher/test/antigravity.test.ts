import { describe, it, expect } from 'vitest';
import { Dispatcher } from '../src/dispatcher.js';
import { parseConfig } from '../src/config.js';
import { makeCore, makeDeps, makeFakeSpawn, seedQueuedStage } from './helpers.js';

const ON = { enabled: true };
const line = (e: unknown): string => JSON.stringify(e) + '\n';
const RESULT = { type: 'result', stopReason: 'end_turn', model: 'gemini-4-neon', effort: 'high',
  usage: { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 400, cachedWriteTokens: 0, thoughtTokens: 5 } };

function setup(configOverrides: Record<string, unknown> = {}, extraDeps: (ctx: { core: ReturnType<typeof makeCore>; fake: ReturnType<typeof makeFakeSpawn> }) => Record<string, unknown> = () => ({})) {
  const core = makeCore();
  core.setEngineSettings({ antigravity: ON });
  const key = seedQueuedStage(core, 'ws', 'Implement', 'implementation');
  const cfg = parseConfig({ ...(configOverrides['board'] ? {} : { db: ':memory:' }), workspaces: ['ws'], maxAttempts: 2, stageEngines: { implementation: 'antigravity' }, ...configOverrides });
  const fake = makeFakeSpawn();
  const written = new Map<string, string>();
  const deps = {
    ...makeDeps(core, fake.spawn, { writeMcp: (path: string, contents: string) => void written.set(path, contents) }),
    resolveAgy: () => 'C:\\agy\\agy.exe',
    agyRunner: { command: 'node', args: ['/abs/core/dist/bin/antigravityRunner.js'] },
    ...extraDeps({ core, fake }),
  };
  const dispatcher = new Dispatcher(cfg, deps as ConstructorParameters<typeof Dispatcher>[1]);
  const runnerConfig = (i = 0): Record<string, unknown> => {
    const args = fake.calls[i]!.req.args;
    return JSON.parse(written.get(args[args.indexOf('--config') + 1]!)!) as Record<string, unknown>;
  };
  return { core, key, fake, dispatcher, runnerConfig, written };
}

describe('Antigravity worker engine', () => {
  it('accepts the engine and its permission-mode override in the config', () => {
    const cfg = parseConfig({ db: 'x', stageEngines: { implementation: 'antigravity' }, antigravityPermissionMode: 'bypassPermissions' });
    expect(cfg.stageEngines?.implementation).toBe('antigravity');
    expect(cfg.antigravityPermissionMode).toBe('bypassPermissions');
    expect(() => parseConfig({ db: 'x', antigravityPermissionMode: 'yolo' })).toThrow();
  });

  it('spawns the ACP runner with a config file that names env keys, never secret values', async () => {
    const { core, key, fake, dispatcher, runnerConfig } = setup({ permissionMode: 'auto' });
    core.setAgentModels({ global: { stages: { implementation: { engine: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' } } }, workspaces: {} });
    await dispatcher.tick();
    const req = fake.calls[0]!.req;
    expect(req.command).toBe('node');
    expect(req.args.slice(0, 2)).toEqual(['/abs/core/dist/bin/antigravityRunner.js', '--config']);
    expect(req).toHaveProperty('stdin', expect.stringContaining('get_next_task'));
    expect(req.env['AGENTFACTORY_TASK_KEY']).toBe(key);
    const config = runnerConfig();
    expect(config).toMatchObject({
      command: 'C:\\agy\\agy.exe', mode: 'auto', model: 'gemini-4-neon', effort: 'xhigh',
      allowMcpServers: ['agentfactory'],
      mcpServers: [{ name: 'agentfactory', command: 'node', args: ['/abs/mcp/dist/index.js'] }],
    });
    expect(config['skipPermissions']).toBeFalsy();
    const envKeys = (config['mcpServers'] as { envKeys: string[] }[])[0]!.envKeys;
    expect(envKeys).toEqual(expect.arrayContaining(['AGENTFACTORY_TASK_KEY', 'AGENTFACTORY_TOKEN', 'AGENTFACTORY_WORKER', 'AGENTFACTORY_EXECUTION_ID']));
    expect(JSON.stringify(config)).not.toContain(key);
    dispatcher.stop();
  });

  it('never writes the worker token to disk or argv in board mode', async () => {
    const secret = 'tok-secret-123';
    const { fake, dispatcher, runnerConfig, written } = setup(
      { board: { url: 'http://board.test', token: 'supervisor-token', tokenEnv: 'AF_DISPATCHER_TOKEN', workerToken: secret, workerTokenEnv: 'AF_WORKER_TOKEN' } },
      () => ({
        baseEnv: {
          PATH: '/usr/bin',
          AF_DISPATCHER_TOKEN: 'supervisor-token',
          AF_WORKER_TOKEN: secret,
          AF_REVIEWER_TOKEN: 'rev-secret',
          AGENTFACTORY_INTAKE_TOKEN: 'intake-secret',
          af_watcher_token: 'watch-secret',
          AF_TOKENS_PER_DAY: '42',
          AF_MYTOKEN: 'keep',
        },
      }),
    );
    await dispatcher.tick();
    expect(fake.calls).toHaveLength(1);
    const env = fake.calls[0]!.req.env;
    expect(env['AGENTFACTORY_TOKEN']).toBe(secret); // the runner forwards it from its env
    const envKeys = (runnerConfig()['mcpServers'] as { envKeys: string[] }[])[0]!.envKeys;
    expect(envKeys).toContain('AGENTFACTORY_TOKEN');
    for (const k of ['AF_DISPATCHER_TOKEN', 'AF_WORKER_TOKEN', 'AF_REVIEWER_TOKEN', 'AGENTFACTORY_INTAKE_TOKEN', 'af_watcher_token']) {
      expect(env[k]).toBeUndefined();
    }
    expect(env['AF_TOKENS_PER_DAY']).toBe('42');
    expect(env['AF_MYTOKEN']).toBe('keep');
    expect([...written.keys()].every((p) => p.endsWith('.agy.json'))).toBe(true);
    for (const contents of written.values()) expect(contents).not.toContain(secret);
    expect(fake.calls[0]!.req.args.join(' ')).not.toContain(secret);
    expect(String(fake.calls[0]!.req.stdin ?? '')).not.toContain(secret);
    dispatcher.stop();
  });

  it('reaps a runner that exits while the board is still marking the attempt running', async () => {
    const { core, key, fake, dispatcher } = setup({}, ({ core: c, fake: f }) => ({
      core: {
        ...c,
        settleRetry: async (id: string, input: Parameters<typeof c.settleRetry>[1]) => {
          if (input.state === 'running') {
            // the runner dies while this (normally HTTP) call is still in flight
            const child = f.calls.at(-1)!.child;
            await new Promise((r) => setImmediate(r));
            child.emitStdout(line({ type: 'error', message: 'invalid runner config: boom' }));
            void child.exit(2);
            await new Promise((r) => setImmediate(r));
          }
          return c.settleRetry(id, input);
        },
      },
    }));
    await dispatcher.tick();
    await new Promise((r) => setImmediate(r));
    expect(core.getTask(key).failure).toMatchObject({ detail: expect.stringContaining('invalid runner config: boom') });
    expect(fake.calls).toHaveLength(1);
    dispatcher.stop();
  });

  it('a missing agy spends attempts like any launch failure instead of retrying every poll', async () => {
    const { core, key, fake, dispatcher } = setup({}, () => ({
      resolveAgy: () => { throw new Error('Antigravity CLI (agy) not found; install it or set AGENTFACTORY_AGY_BIN'); },
    }));
    await dispatcher.tick();
    expect(core.getTask(key).failure).toMatchObject({ attempt: 1, detail: expect.stringContaining('agy) not found') });
    await dispatcher.tick();
    expect(core.getTask(key).failure).toMatchObject({ attempt: 2, skipListed: true });
    await dispatcher.tick();
    expect(core.getTask(key).failure).toMatchObject({ attempt: 2 });
    expect(fake.calls).toHaveLength(0);
    dispatcher.stop();
  });

  it('reads output that arrives after exit before reaping, and reaps anyway if the pipe never closes', async () => {
    const { core, key, fake, dispatcher } = setup({}, () => ({ stdioCloseGraceMs: 20 }));
    await dispatcher.tick();
    core.claimNextTask({ taskKey: key, stage: 'implementation', claimedBy: fake.calls[0]!.req.env['AGENTFACTORY_WORKER']! });
    core.submitResult(key, { summary: 'Done' });
    await fake.calls[0]!.child.exitBeforeOutput(0);
    fake.calls[0]!.child.emitStdout(line(RESULT)); // the final result line lands after exit
    await fake.calls[0]!.child.close(0);
    expect(core.getTask(key).metrics.tokensIn).toBe(1400);
    dispatcher.stop();

    // a lingering descendant holds the pipe: the session is still reaped after the grace period
    const second = setup({}, () => ({ stdioCloseGraceMs: 20 }));
    await second.dispatcher.tick();
    await second.fake.calls[0]!.child.exitBeforeOutput(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(second.core.getTask(second.key).failure).not.toBeNull();
    second.dispatcher.stop();
  });

  it('antigravityPermissionMode overrides permissionMode for Antigravity workers', async () => {
    const { fake, dispatcher, runnerConfig } = setup({ permissionMode: 'acceptEdits', antigravityPermissionMode: 'bypassPermissions' });
    await dispatcher.tick();
    expect(fake.calls).toHaveLength(1);
    expect(runnerConfig()).toMatchObject({ mode: 'auto', skipPermissions: true });
    dispatcher.stop();
  });

  it('stays off until enabled on the board: the stage falls back to Claude', async () => {
    const core = makeCore();
    seedQueuedStage(core, 'ws', 'Implement', 'implementation');
    const fake = makeFakeSpawn();
    const dispatcher = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'], stageEngines: { implementation: 'antigravity' } }), makeDeps(core, fake.spawn));
    await dispatcher.tick();
    expect(fake.calls[0]!.req.command).toBe('claude.exe');
    dispatcher.stop();
  });

  it('bounds runner failures before claim, even on exit zero', async () => {
    const { core, key, fake, dispatcher } = setup();
    await dispatcher.tick();
    for (let i = 0; i < 2; i++) {
      fake.calls[i]!.child.emitStdout(line({ type: 'error', message: 'agy does not offer model "x"' }));
      await fake.calls[i]!.child.exit(0);
      await dispatcher.tick();
    }
    expect(fake.calls).toHaveLength(2);
    expect(core.getTask(key).failure).toMatchObject({ skipListed: true, attempt: 2 });
    dispatcher.stop();
  });

  it('treats a denied permission before claim as a denial', async () => {
    const { core, key, fake, dispatcher } = setup();
    await dispatcher.tick();
    fake.calls[0]!.child.emitStdout(line({ type: 'permission', tool: 'mcp_other_tool', decision: 'deny' }));
    fake.calls[0]!.child.emitStdout(line(RESULT));
    await fake.calls[0]!.child.exit(0);
    expect(core.getTask(key).failure).toMatchObject({ reason: 'permission_denied', detail: expect.stringContaining('mcp_other_tool') });
    dispatcher.stop();
  });

  it('records usage (even with OTel configured) and the transcript on submission', async () => {
    const { core, key, fake, dispatcher } = setup({ otel: { endpoint: 'http://localhost:8787/v1/logs' } });
    core.setModelPrices({ 'gemini-4-neon': { input: 2, cachedInput: 0.5, output: 10 } });
    await dispatcher.tick();
    const worker = fake.calls[0]!.req.env['AGENTFACTORY_WORKER']!;
    core.claimNextTask({ taskKey: key, stage: 'implementation', claimedBy: worker });
    fake.calls[0]!.child.emitStdout(line({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Implemented' } } }));
    fake.calls[0]!.child.emitStdout(line(RESULT));
    core.submitResult(key, { summary: 'Done' });
    await fake.calls[0]!.child.exit(0);
    const task = core.getTask(key);
    expect(task.status).toBe('in_review');
    expect(task.metrics.tokenBreakdown).toEqual([
      expect.objectContaining({ role: 'worker', agent: 'antigravity', model: 'gemini-4-neon', tokensIn: 1400, tokensOut: 50 }),
    ]);
    // 600 * 2 + 400 * 0.5 + 50 * 10 per 1M
    expect(task.metrics.costUsd).toBeCloseTo(0.0019);
    expect(core.getTranscript(key)).toMatchObject({ engine: 'antigravity', state: 'final', blocks: [expect.objectContaining({ text: 'Implemented' })] });
    dispatcher.stop();
  });
});
