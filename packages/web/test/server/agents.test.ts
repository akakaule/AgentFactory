import { describe, it, expect } from 'vitest';
import { openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

const bearer = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });
const postJson = (body: unknown, t?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) },
  body: JSON.stringify(body),
});

function liveTask(core: ReturnType<typeof openCore>) {
  const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
  core.updateStatus(t.key, 'queued', 'human');
  core.claimNextTask({ claimedBy: 'worker-1' });
  return t;
}

describe('GET /api/agents', () => {
  it('lists currently-running agents joined to their task', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core);
    const t = liveTask(core);
    core.reportProgress(t.key, { message: 'running build', tokensIn: 500 });

    const res = await app.request('/api/agents');
    expect(res.status).toBe(200);
    const live = (await res.json()) as Array<{ key: string; phase: string; label: string; status: string; tokensIn: number }>;
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ key: t.key, phase: 'running build', label: 'worker-1', status: 'in_progress', tokensIn: 500 });
  });

  it('is empty once the agent submits', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core);
    const t = liveTask(core);
    core.submitResult(t.key, { summary: 'done' });
    expect(await (await app.request('/api/agents')).json()).toHaveLength(0);
  });
});

describe('POST /api/agents heartbeat + end', () => {
  it('requires a service token; heartbeat records a milestone and /:key/end clears the session', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' } });
    const svc = core.createApiToken({ label: 'runner', isService: true }).token;
    const u = core.createUser({ email: 'u@example.com', displayName: 'U' });
    const human = core.createApiToken({ label: 'human', userId: u.id }).token;
    const t = liveTask(core);

    // Human user tokens are forbidden from writing agent heartbeats or ending sessions.
    expect((await app.request('/api/agents/heartbeat', postJson({ key: t.key, message: 'spoof' }, human))).status).toBe(403);
    expect((await app.request(`/api/agents/${t.key}/end`, { method: 'POST', ...bearer(human) })).status).toBe(403);

    const hb = await app.request('/api/agents/heartbeat', postJson({ key: t.key, message: 'cloning repo' }, svc));
    expect(hb.status).toBe(204);
    const after = (await (await app.request('/api/agents', bearer(svc))).json()) as Array<{ phase: string }>;
    expect(after[0]!.phase).toBe('cloning repo');

    const end = await app.request(`/api/agents/${t.key}/end`, { method: 'POST', ...bearer(svc) });
    expect(end.status).toBe(204);
    expect(await (await app.request('/api/agents', bearer(svc))).json()).toHaveLength(0);
  });
});

describe('auth (token mode)', () => {
  it('401s without a token, 200 with a (service) token', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' } });
    const token = core.createApiToken({ label: 'runner', isService: true }).token;
    liveTask(core);
    expect((await app.request('/api/agents')).status).toBe(401);
    expect((await app.request('/api/agents', bearer(token))).status).toBe(200);
  });
});

describe('POST /api/tasks/:key/reassign', () => {
  const shownSession = async (app: ReturnType<typeof buildApp>) =>
    ((await (await app.request('/api/agents')).json()) as Array<{ agentSessionId: number }>)[0]!.agentSessionId;
  // ?? 1: the first session's id, so that the request is complete also while the answer lacks it
  const setup = async () => {
    const core = openCore(':memory:');
    const app = buildApp(core);
    const t = liveTask(core);
    const agentSessionId = (await shownSession(app)) ?? 1;
    const reassign = () => app.request(`/api/tasks/${t.key}/reassign`, postJson({ agentSessionId }));
    return { core, app, key: t.key, reassign };
  };

  it('names the session of each agent, and releases the one a reassign names', async () => {
    const { core, app, key, reassign } = await setup();
    expect(await shownSession(app)).toEqual(expect.any(Number));
    expect((await reassign()).status).toBe(200);
    expect(core.getTask(key).status).toBe('queued');
  });

  it('refuses a reassign with 409 when another worker has the task now', async () => {
    const { core, key, reassign } = await setup();
    core.releaseClaim(key);
    core.claimNextTask({ claimedBy: 'worker-2' });
    const res = await reassign();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ message: expect.stringContaining('was not reassigned') });
    expect(core.getTask(key).status).toBe('in_progress');
    expect(core.listLiveAgents().map((a) => a.label)).toEqual(['worker-2']);
  });

  it('refuses a reassign with 409 when the task is in review now', async () => {
    const { core, key, reassign } = await setup();
    core.submitResult(key, { summary: 'done' });
    expect((await reassign()).status).toBe(409);
    expect(core.getTask(key).status).toBe('in_review');
  });

  it('refuses a reassign with 409 when the task has been cancelled, and does not reopen it', async () => {
    const { core, key, reassign } = await setup();
    core.updateStatus(key, 'cancelled', 'human');
    expect((await reassign()).status).toBe(409);
    expect(core.getTask(key).status).toBe('cancelled');
  });

  it('refuses a reassign with 409 for a task that is in the backlog, and does not queue it', async () => {
    const core = openCore(':memory:');
    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    expect((await buildApp(core).request(`/api/tasks/${t.key}/reassign`, postJson({ agentSessionId: 1 }))).status).toBe(409);
    expect(core.getTask(t.key).status).toBe('backlog');
  });

  it('needs a session id: a request without one changes nothing', async () => {
    const { core, app, key } = await setup();
    for (const body of [{}, { agentSessionId: null }, { agentSessionId: 0 }, { status: 'queued' }])
      expect((await app.request(`/api/tasks/${key}/reassign`, postJson(body))).status).toBe(400);
    expect(core.getTask(key).status).toBe('in_progress');
  });

  it('is for people: a service token is refused', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' } });
    const svc = core.createApiToken({ label: 'runner', isService: true }).token;
    const t = liveTask(core);
    expect((await app.request(`/api/tasks/${t.key}/reassign`, postJson({ agentSessionId: 1 }, svc))).status).toBe(403);
    expect(core.getTask(t.key).status).toBe('in_progress');
  });
});
