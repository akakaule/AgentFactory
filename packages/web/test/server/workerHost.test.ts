import { describe, it, expect, beforeEach } from 'vitest';
import { openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

/** Worker host over REST: people set it on tasks and workspaces; supervisors report their host when they reserve. */

const send = (app: ReturnType<typeof buildApp>, method: 'POST' | 'PATCH', path: string, body: unknown, token?: string) =>
  app.request(path, {
    method, body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });

describe('worker host — human routes', () => {
  let core: ReturnType<typeof openCore>;
  let app: ReturnType<typeof buildApp>;
  beforeEach(() => {
    core = openCore(':memory:');
    app = buildApp(core);
  });

  it('sets a task host at creation and edits and clears it', async () => {
    const created = await send(app, 'POST', '/api/tasks', { title: 'T', spec: 'S', acceptanceCriteria: 'A', targetHost: 'CTX-WS1' });
    expect(created.status).toBe(201);
    const { key } = (await created.json()) as { key: string };
    expect(core.getTask(key)).toMatchObject({ targetHost: 'CTX-WS1', workerHost: 'CTX-WS1' });

    const edited = await send(app, 'PATCH', `/api/tasks/${key}`, { targetHost: 'agentvm01' });
    expect(edited.status).toBe(200);
    expect(((await edited.json()) as { targetHost: string }).targetHost).toBe('agentvm01');

    await send(app, 'PATCH', `/api/tasks/${key}`, { targetHost: null });
    expect(core.getTask(key).targetHost).toBeNull();
  });

  it('sets a workspace default that its tasks inherit', async () => {
    const res = await send(app, 'PATCH', '/api/workspaces/default', { targetHost: 'agentvm01' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { targetHost: string }).targetHost).toBe('agentvm01');
    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    expect(core.getTask(t.key)).toMatchObject({ targetHost: null, workerHost: 'agentvm01' });
  });
});

describe('worker host — agent routes', () => {
  let core: ReturnType<typeof openCore>;
  let app: ReturnType<typeof buildApp>;
  let supervisor: string;
  let service: string;
  beforeEach(() => {
    core = openCore(':memory:');
    app = buildApp(core, { auth: { mode: 'token' } });
    supervisor = core.createApiToken({ label: 'dispatcher-1', isService: true, isSupervisor: true }).token;
    service = core.createApiToken({ label: 'worker-1', isService: true }).token;
  });

  it('checks the reserving supervisor host against the task without spending an attempt', async () => {
    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A', targetHost: 'CTX-WS1' });
    core.updateStatus(t.key, 'queued', 'human');
    const body = { operation: 'dispatcher:implementation', maxAttempts: 2, owner: `default#${t.key}`, startImmediately: true };

    const elsewhere = await send(app, 'POST', `/api/agent/tasks/${t.key}/execution/reserve`, { ...body, host: 'agentvm01' }, supervisor);
    expect(elsewhere.status).toBe(409);
    const noHost = await send(app, 'POST', `/api/agent/tasks/${t.key}/execution/reserve`, body, supervisor);
    expect(noHost.status).toBe(409);
    expect(core.getRetryBudget(t.key, 'dispatcher:implementation')).toBeNull();

    const here = await send(app, 'POST', `/api/agent/tasks/${t.key}/execution/reserve`, { ...body, host: 'ctx-ws1' }, supervisor);
    expect(here.status).toBe(200);
  });

  it('never lets an agent set a worker host on a follow-up task', async () => {
    const res = await send(app, 'POST', '/api/agent/tasks', { title: 'Follow-up', spec: 'S', acceptanceCriteria: 'A', targetHost: 'CTX-WS1' }, service);
    expect(res.status).toBe(201);
    const { key } = (await res.json()) as { key: string };
    expect(core.getTask(key).targetHost).toBeNull();
  });
});
