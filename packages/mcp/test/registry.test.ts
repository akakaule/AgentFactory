import { describe, it, expect } from 'vitest';
import { buildVersion } from '@agentfactory/core';
import { makeClient } from './harness.js';

describe('server identity', () => {
  it('tells an agent host which AgentFactory build it is when the host connects', async () => {
    const { client } = await makeClient({ version: '0.3.0-2-gabc1234' });
    expect(client.getServerVersion()).toMatchObject({ name: 'agentfactory', version: '0.3.0-2-gabc1234' });
  });

  it('reports the build this process loaded when none is given', async () => {
    const { client } = await makeClient();
    expect(client.getServerVersion()?.version).toBe(buildVersion());
  });
});

describe('tool registry', () => {
  it('exposes exactly the agent-facing tools', async () => {
    const { client } = await makeClient();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      ['add_comment', 'cancel_task', 'create_task', 'get_next_task', 'get_task', 'list_tasks', 'report_progress', 'restart_task', 'submit_result', 'update_status', 'update_task'].sort(),
    );
  });

  it('report_progress advertises live, ephemeral milestones (distinct from add_comment)', async () => {
    const { client } = await makeClient();
    const { tools } = await client.listTools();
    const rp = tools.find((t) => t.name === 'report_progress');
    expect(rp?.description).toMatch(/live/i);
    expect(rp?.description).toMatch(/milestone/i);
    expect(rp?.description).toMatch(/add_comment/); // tells the agent it is NOT a durable note
  });

  it('exposes create_task as a backlog-only proposal (it must not auto-queue work)', async () => {
    const { client } = await makeClient();
    const { tools } = await client.listTools();
    const ct = tools.find((t) => t.name === 'create_task');
    expect(ct).toBeTruthy();
    // the safety contract: an agent can propose follow-up work, but never inject auto-running tasks
    expect(ct?.description).toMatch(/backlog/i);
    expect(ct?.description).toMatch(/not.*queued|never auto-spawn|will NOT run/i);
  });

  it('create_task steers agents toward implementable tasks rather than plans', async () => {
    const { client } = await makeClient();
    const { tools } = await client.listTools();
    const ct = tools.find((t) => t.name === 'create_task');
    expect(ct?.description).toMatch(/implement/i);
    expect(ct?.description).toMatch(/not.*plan/i);
  });

  it('get_next_task defers to the protocol payload as the source of truth', async () => {
    const { client } = await makeClient();
    const { tools } = await client.listTools();
    const next = tools.find((t) => t.name === 'get_next_task');
    // the description points at the payload rather than restating a (freezable) convention
    expect(next?.description).toMatch(/`protocol`/);
    expect(next?.description).toMatch(/source of truth/);
    expect(next?.description).toMatch(/protocol\.setup/);
    expect(next?.description).toMatch(/protocol\.finish/);
    // it must NOT hard-code a branch name the server now owns
    expect(next?.description).not.toMatch(/feature\/<task-key>-<kebab-title>/);
    expect(next?.description).not.toMatch(/-b task\//);
  });

  it('get_next_task tells the agent the protocol encodes create-vs-reuse (do not improvise)', async () => {
    const { client } = await makeClient();
    const { tools } = await client.listTools();
    const next = tools.find((t) => t.name === 'get_next_task');
    expect(next?.description).toMatch(/reclaim/);
    expect(next?.description).toMatch(/do not improvise/i);
  });

  it('submit_result advertises that it verifies the finish protocol (push + worktree removal)', async () => {
    const { client } = await makeClient();
    const { tools } = await client.listTools();
    const submit = tools.find((t) => t.name === 'submit_result');
    expect(submit?.description).toMatch(/protocol\.finish/);
    expect(submit?.description).toMatch(/verif/i);   // "VERIFIES"
    expect(submit?.description).toMatch(/origin/);
    expect(submit?.description).toMatch(/worktree/);
  });

  it('tells the agent spec images arrive as image content', async () => {
    const { client } = await makeClient();
    const { tools } = await client.listTools();
    const next = tools.find((t) => t.name === 'get_next_task');
    expect(next?.description).toMatch(/image content/);
  });

  it('invites best-effort usage metrics on submit', async () => {
    const { client } = await makeClient();
    const { tools } = await client.listTools();
    const submit = tools.find((t) => t.name === 'submit_result');
    expect(submit?.description).toMatch(/metrics/);
    expect(submit?.description).toMatch(/best-effort/);
  });

  it('update_task advertises that it works only on backlog tasks and only on the brief', async () => {
    const { client } = await makeClient();
    const { tools } = await client.listTools();
    const ut = tools.find((t) => t.name === 'update_task');
    expect(ut).toBeTruthy();
    expect(ut?.description).toMatch(/backlog/i);
    expect(ut?.description).toMatch(/brief/i);
  });
});
