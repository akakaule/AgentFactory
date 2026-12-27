import { describe, it, expect } from 'vitest';
import { openCore } from '@agentfactory/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../../mcp/src/server.js';
import { buildApp } from '../../web/server/app.js';
import { Dispatcher } from '../src/dispatcher.js';
import { parseConfig } from '../src/config.js';
import { makeConfig, makeDeps, makeFakeConsole, makeFakeSpawn, seedQueuedStage } from './helpers.js';

async function connectWorkerMcp(core: ReturnType<typeof openCore>, env: NodeJS.ProcessEnv = {}) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const stage = env['AGENTFACTORY_STAGE'] as 'description' | 'plan' | 'implementation' | undefined;
  const server = buildServer(core, {
    defaultWorkspace: env['AGENTFACTORY_WORKSPACE'],
    workerLabel: env['AGENTFACTORY_WORKER'],
    executionId: env['AGENTFACTORY_EXECUTION_ID'],
    taskKey: env['AGENTFACTORY_TASK_KEY'],
    stage,
  });
  const client = new Client({ name: 'test-worker', version: '0' });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

function postClaudeOtel(
  app: ReturnType<typeof buildApp>,
  key: string,
  { input, cacheRead = 0, output, costUsd, model = 'claude-opus-4-8', role = 'worker' }:
    { input: number; cacheRead?: number; output: number; costUsd: number; model?: string; role?: string },
) {
  return app.request('/v1/logs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      resourceLogs: [{
        resource: {
          attributes: [
            { key: 'task.key', value: { stringValue: key } },
            { key: 'af.role', value: { stringValue: role } },
          ],
        },
        scopeLogs: [{
          logRecords: [{
            body: { stringValue: 'claude_code.api_request' },
            attributes: [
              { key: 'event.name', value: { stringValue: 'api_request' } },
              { key: 'input_tokens', value: { intValue: String(input) } },
              { key: 'output_tokens', value: { intValue: String(output) } },
              { key: 'cache_read_tokens', value: { intValue: String(cacheRead) } },
              { key: 'cache_creation_tokens', value: { intValue: '0' } },
              { key: 'cost_usd', value: { doubleValue: costUsd } },
              { key: 'model', value: { stringValue: model } },
            ],
          }],
        }],
      }],
    }),
  });
}

describe('supervised run counts tokens once', () => {
  it('self-report on submit_result + dispatcher stdout metrics are not summed (self before measured)', async () => {
    const core = openCore(':memory:', { autoFence: false });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    const key = seedQueuedStage(core, 'ws', 'Plan work', 'plan');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await d.tick();
    const { req, child } = calls[0]!;
    const client = await connectWorkerMcp(core, req.env);
    try {
      expect((await client.callTool({ name: 'get_next_task', arguments: {} })).isError).toBeFalsy();
      expect((await client.callTool({
        name: 'submit_result',
        arguments: {
          key, summary: 'Planned', plan: '1. Do it',
          metrics: { model: 'claude-opus-4-8', tokensIn: 1000, tokensOut: 200, costUsd: 0.1 },
        },
      })).isError).toBeFalsy();

      child.emitStdout(JSON.stringify({
        type: 'result', total_cost_usd: 0.5,
        usage: { input_tokens: 1200, output_tokens: 300 },
        modelUsage: { 'claude-opus-4-8': {} },
      }));
      await child.exit(0);

      expect(core.getTask(key).metrics).toMatchObject({ tokensIn: 1200, tokensOut: 300, costUsd: 0.5 });
    } finally {
      await client.close();
      d.stop();
    }
  });

  it('self-report on submit_result + OTel in several pieces before and after submit are not summed', async () => {
    const core = openCore(':memory:', { autoFence: false });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    const app = buildApp(core);
    const key = seedQueuedStage(core, 'ws', 'Plan with OTel', 'plan');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ otel: { endpoint: 'http://localhost:8787' } }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );

    await d.tick();
    const { req, child } = calls[0]!;
    const client = await connectWorkerMcp(core, req.env);
    try {
      expect((await client.callTool({ name: 'get_next_task', arguments: {} })).isError).toBeFalsy();
      expect((await postClaudeOtel(app, key, { input: 600, cacheRead: 50, output: 100, costUsd: 0.006 })).status).toBe(200);
      expect((await postClaudeOtel(app, key, { input: 400, output: 100, costUsd: 0.004 })).status).toBe(200);

      expect((await client.callTool({
        name: 'submit_result',
        arguments: {
          key, summary: 'Planned', plan: '1. Do it',
          metrics: { model: 'claude-opus-4-8', tokensIn: 900, tokensOut: 150, costUsd: 0.009 },
        },
      })).isError).toBeFalsy();

      // A final OTel flush lands after submit_result already settled the execution.
      expect((await postClaudeOtel(app, key, { input: 200, output: 40, costUsd: 0.002 })).status).toBe(200);
      await child.exit(0);

      const m = core.getTask(key).metrics;
      expect(m.tokensIn).toBe(1250);
      expect(m.tokensOut).toBe(240);
      expect(m.costUsd).toBeCloseTo(0.012, 10);
    } finally {
      await client.close();
      d.stop();
    }
  });

  it('late OTel pieces arriving only after submit_result replace the self-report and sum together', async () => {
    const core = openCore(':memory:', { autoFence: false });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    const app = buildApp(core);
    const key = seedQueuedStage(core, 'ws', 'Late OTel', 'plan');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ otel: { endpoint: 'http://localhost:8787' } }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );

    await d.tick();
    const { req, child } = calls[0]!;
    const client = await connectWorkerMcp(core, req.env);
    try {
      expect((await client.callTool({ name: 'get_next_task', arguments: {} })).isError).toBeFalsy();
      expect((await client.callTool({
        name: 'submit_result',
        arguments: {
          key, summary: 'Planned', plan: '1. Do it',
          metrics: { model: 'claude-opus-4-8', tokensIn: 900, tokensOut: 150, costUsd: 0.009 },
        },
      })).isError).toBeFalsy();
      expect(core.getTask(key).metrics.tokensIn).toBe(900); // fallback present before OTel arrives

      expect((await postClaudeOtel(app, key, { input: 700, output: 100, costUsd: 0.007 })).status).toBe(200);
      expect((await postClaudeOtel(app, key, { input: 300, output: 50, costUsd: 0.003 })).status).toBe(200);
      await child.exit(0);

      const m = core.getTask(key).metrics;
      expect(m.tokensIn).toBe(1000);
      expect(m.tokensOut).toBe(150);
      expect(m.costUsd).toBeCloseTo(0.01, 10);
    } finally {
      await client.close();
      d.stop();
    }
  });

  it('keeps the self-report when the supervisor measures nothing (empty stdout, OTel off)', async () => {
    const core = openCore(':memory:', { autoFence: false });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    const app = buildApp(core);
    const key = seedQueuedStage(core, 'ws', 'Unmeasured run', 'plan');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await d.tick();
    const { req, child } = calls[0]!;
    const client = await connectWorkerMcp(core, req.env);
    try {
      expect((await client.callTool({ name: 'get_next_task', arguments: {} })).isError).toBeFalsy();
      expect((await client.callTool({
        name: 'submit_result',
        arguments: {
          key, summary: 'Planned', plan: '1. Do it',
          metrics: { model: 'claude-opus-4-8', tokensIn: 1100, tokensOut: 220, costUsd: 0.11 },
        },
      })).isError).toBeFalsy();

      await child.exit(0); // stdout had no usage JSON

      expect(core.getTask(key).metrics).toMatchObject({ tokensIn: 1100, tokensOut: 220, costUsd: 0.11, model: 'claude-opus-4-8' });
      // Telemetry feed (recentTokenMetrics / seedFromMetrics) must ignore self:<id> just like NULL.
      const feed = await (await app.request('/api/telemetry')).json() as unknown[];
      expect(feed).toEqual([]);
    } finally {
      await client.close();
      d.stop();
    }
  });

  it('Antigravity supervised run: ACP result replaces self-report even when OTel is configured', async () => {
    const core = openCore(':memory:', { autoFence: false });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    core.setEngineSettings({ antigravity: { enabled: true } });
    const key = seedQueuedStage(core, 'ws', 'Agy plan', 'plan');
    const { spawn, calls } = makeFakeSpawn();
    const cfg = parseConfig({
      db: ':memory:', workspaces: ['ws'], maxAttempts: 2,
      stageEngines: { plan: 'antigravity' },
      otel: { endpoint: 'http://localhost:8787' },
    });
    const deps = {
      ...makeDeps(core, spawn, { console: makeFakeConsole() }),
      resolveAgy: () => 'C:\\agy\\agy.exe',
      agyRunner: { command: 'node', args: ['/abs/core/dist/bin/antigravityRunner.js'] },
    };
    const d = new Dispatcher(cfg, deps as ConstructorParameters<typeof Dispatcher>[1]);

    await d.tick();
    const { req, child } = calls[0]!;
    const client = await connectWorkerMcp(core, req.env);
    try {
      expect((await client.callTool({ name: 'get_next_task', arguments: {} })).isError).toBeFalsy();
      expect((await client.callTool({
        name: 'submit_result',
        arguments: {
          key, summary: 'Planned', plan: '1. Do it',
          metrics: { model: 'gemini-4-neon', tokensIn: 900, tokensOut: 40 },
        },
      })).isError).toBeFalsy();

      child.emitStdout(JSON.stringify({
        type: 'result', stopReason: 'end_turn', model: 'gemini-4-neon',
        usage: { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 400, cachedWriteTokens: 0 },
      }) + '\n');
      await child.exit(0);

      expect(core.getTask(key).metrics).toMatchObject({ model: 'gemini-4-neon', tokensIn: 1400, tokensOut: 50 });
    } finally {
      await client.close();
      d.stop();
    }
  });

  it('interactive session keeps its self-report', async () => {
    const core = openCore(':memory:', { autoFence: false });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    const key = seedQueuedStage(core, 'ws', 'Interactive plan', 'plan');
    const client = await connectWorkerMcp(core, { AGENTFACTORY_WORKSPACE: 'ws' });
    try {
      expect((await client.callTool({ name: 'get_next_task', arguments: {} })).isError).toBeFalsy();
      expect((await client.callTool({
        name: 'submit_result',
        arguments: {
          key, summary: 'Planned', plan: '1. Do it',
          metrics: { model: 'claude-fable-5', tokensIn: 41000, tokensOut: 9000, costUsd: 0.92 },
        },
      })).isError).toBeFalsy();

      expect(core.getTask(key).metrics).toMatchObject({
        model: 'claude-fable-5', tokensIn: 41000, tokensOut: 9000, costUsd: 0.92,
      });
    } finally {
      await client.close();
    }
  });

  it('two runs of one task each count once (measured run 1 + unmeasured fallback run 2, and two measured runs)', async () => {
    const core = openCore(':memory:', { autoFence: false });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    const key = seedQueuedStage(core, 'ws', 'Two runs', 'plan');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    // Run 1: self-report + dispatcher stdout → only measured (1200/300) counts.
    await d.tick();
    let client = await connectWorkerMcp(core, calls[0]!.req.env);
    try {
      expect((await client.callTool({ name: 'get_next_task', arguments: {} })).isError).toBeFalsy();
      expect((await client.callTool({
        name: 'submit_result',
        arguments: { key, summary: 'v1', plan: 'plan 1', metrics: { model: 'claude-opus-4-8', tokensIn: 800, tokensOut: 100 } },
      })).isError).toBeFalsy();
      calls[0]!.child.emitStdout(JSON.stringify({ type: 'result', usage: { input_tokens: 1200, output_tokens: 300 }, total_cost_usd: 0.5 }));
      await calls[0]!.child.exit(0);
    } finally {
      await client.close();
    }
    expect(core.getTask(key).metrics).toMatchObject({ tokensIn: 1200, tokensOut: 300, costUsd: 0.5 });

    // Human requests changes; wait 5ms so Run 2's reserved_at is strictly after Run 1's created_at.
    core.reviewRequestChanges(key, { feedback: 'revise' });
    await new Promise((r) => setTimeout(r, 5));

    // Run 2: supervisor measures nothing → Run 2's self-report (600/80) is kept alongside Run 1's measured (1200/300).
    await d.tick();
    client = await connectWorkerMcp(core, calls[1]!.req.env);
    try {
      expect((await client.callTool({ name: 'get_next_task', arguments: {} })).isError).toBeFalsy();
      expect((await client.callTool({
        name: 'submit_result',
        arguments: { key, summary: 'v2', plan: 'plan 2', metrics: { model: 'claude-opus-4-8', tokensIn: 600, tokensOut: 80, costUsd: 0.2 } },
      })).isError).toBeFalsy();
      await calls[1]!.child.exit(0);
    } finally {
      await client.close();
    }
    expect(core.getTask(key).metrics).toMatchObject({ tokensIn: 1800, tokensOut: 380, costUsd: 0.7 });

    // Run 3: self-report + dispatcher stdout → replaces only Run 3's self-report, keeping Run 1 + Run 2 intact.
    core.reviewRequestChanges(key, { feedback: 'one more tweak' });
    await new Promise((r) => setTimeout(r, 5));
    await d.tick();
    client = await connectWorkerMcp(core, calls[2]!.req.env);
    try {
      expect((await client.callTool({ name: 'get_next_task', arguments: {} })).isError).toBeFalsy();
      expect((await client.callTool({
        name: 'submit_result',
        arguments: { key, summary: 'v3', plan: 'plan 3', metrics: { model: 'claude-opus-4-8', tokensIn: 500, tokensOut: 50 } },
      })).isError).toBeFalsy();
      calls[2]!.child.emitStdout(JSON.stringify({ type: 'result', usage: { input_tokens: 700, output_tokens: 120 }, total_cost_usd: 0.3 }));
      await calls[2]!.child.exit(0);
    } finally {
      await client.close();
      d.stop();
    }
    expect(core.getTask(key).metrics).toMatchObject({ tokensIn: 2500, tokensOut: 500, costUsd: 1.0 });
  });
});
