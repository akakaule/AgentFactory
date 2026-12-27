import { describe, it, expect } from 'vitest';
import { makeClient, textOf } from './harness.js';

describe('dispatched MCP claim', () => {
  it('honors the server task/stage pin rather than claiming the first queued row', async () => {
    const { core, client } = await makeClient({ taskKey: 'AF-2', stage: 'plan', workerLabel: 'plan-worker' });
    for (const stage of ['implementation', 'plan'] as const) {
      const task = core.createTask({ title: stage, spec: 's', acceptanceCriteria: 'a', stage });
      core.updateStatus(task.key, 'queued', 'human');
    }
    try {
      const result = textOf(await client.callTool({ name: 'get_next_task', arguments: {} }));
      expect(result).toContain('AF-2');
      expect(core.getTask('AF-1').status).toBe('queued');
      expect(core.getTask('AF-2').claimedBy).toBe('plan-worker');
    } finally { await client.close(); }
  });

  it('reports the host the worker runs on with its claim, so the board shows where it runs', async () => {
    const { core, client } = await makeClient({ workerLabel: 'w1', host: 'agentvm01' });
    const task = core.createTask({ title: 'T', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(task.key, 'queued', 'human');
    try {
      await client.callTool({ name: 'get_next_task', arguments: {} });
      expect(core.listLiveAgents().find((a) => a.key === task.key)?.host).toBe('agentvm01');
    } finally { await client.close(); }
  });

  it('refuses a retried get_next_task after human release when the server is pinned to a supervisor execution', async () => {
    const { openCore } = await import('@agentfactory/core');
    const { buildServer } = await import('../src/server.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const core = openCore(':memory:');
    const task = core.createTask({ title: 'Released', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(task.key, 'queued', 'human');
    const reserved = core.reserveExecution(task.key, {
      operation: 'dispatcher:implementation', maxAttempts: 2, owner: `default#${task.key}`, startImmediately: true,
    })!;
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = buildServer(core, {
      defaultWorkspace: 'default', taskKey: task.key, stage: 'implementation',
      workerLabel: `default#${task.key}-a1`, executionId: reserved.id,
    });
    const pinned = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(serverT), pinned.connect(clientT)]);
    try {
      const first = await pinned.callTool({ name: 'get_next_task', arguments: {} });
      expect(first.isError).toBeFalsy();
      expect(core.getTask(task.key)).toMatchObject({ status: 'in_progress', claimedBy: `default#${task.key}-a1` });

      // Human releases the claim, cancelling the supervisor's execution.
      core.updateStatus(task.key, 'queued', 'human');

      // Retrying get_next_task from the released worker must fail and leave the task queued.
      const retry = await pinned.callTool({ name: 'get_next_task', arguments: {} });
      expect(retry.isError).toBe(true);
      expect(core.getTask(task.key)).toMatchObject({ status: 'queued', claimedBy: null });
    } finally {
      await pinned.close();
      core.close();
    }
  });
});
