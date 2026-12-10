import { describe, it, expect, beforeEach } from 'vitest';
import { openCore, openDb, runMigrations, createCore, formatBlockNote, recordSupervisorHeartbeat, type NeedKind, type Task } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

interface NeedsYouResponse {
  version: string;
  items: Array<{ task: Task; kind: NeedKind; since: string; quickApprove: boolean }>;
  downSupervisors: Array<{ name: string; kind: string }>;
  workspaces: Array<{ name: string; repoPath: string }>;
}

describe('GET /api/needs-you', () => {
  let core: ReturnType<typeof openCore>;
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    core = openCore(':memory:');
    app = buildApp(core);
  });

  it('returns only tasks needing human attention, ordered by urgency, with workspaces', async () => {
    core.createWorkspace({ name: 'other', repoPath: '/repos/other' });

    const queued = core.createTask({ title: 'Still queued', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(queued.key, 'queued', 'human');

    const blocked = core.createTask({ title: 'Blocked question', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(blocked.key, 'queued', 'human');
    core.updateStatus(blocked.key, 'in_progress', 'agent');
    core.updateStatus(blocked.key, 'blocked', 'agent', null, formatBlockNote('Need choice', {
      question: 'Pick one',
      options: [
        { id: 'a', label: 'Option A' },
        { id: 'b', label: 'Option B' },
      ],
      recommended: 'a',
    }));

    const otherBlocked = core.createTask({ title: 'Other ws blocked', spec: 's', acceptanceCriteria: 'a', workspace: 'other' });
    core.updateStatus(otherBlocked.key, 'queued', 'human');
    core.updateStatus(otherBlocked.key, 'in_progress', 'agent');
    core.updateStatus(otherBlocked.key, 'blocked', 'agent', null, 'Need input');

    const res = await app.request('/api/needs-you');
    expect(res.status).toBe(200);
    const body = (await res.json()) as NeedsYouResponse;
    expect(body.version).toBe(core.getVersion());
    expect(body.items.map((i) => `${i.task.key}:${i.kind}`)).toEqual([
      `${blocked.key}:question`,
      `${otherBlocked.key}:question`,
    ]);
    expect(body.items[0]?.quickApprove).toBe(false);
    expect(body.items[0]?.task.block?.decision?.question).toBe('Pick one');
    expect(body.workspaces.map((w) => w.name)).toContain('default');
    expect(body.workspaces.map((w) => w.name)).toContain('other');

    // Workspace filter narrows items while still returning workspace metadata
    const filtered = (await (await app.request('/api/needs-you?workspace=other')).json()) as NeedsYouResponse;
    expect(filtered.items.map((i) => i.task.key)).toEqual([otherBlocked.key]);
    expect(filtered.workspaces.length).toBeGreaterThanOrEqual(2);
  });

  it('reports only supervisor kinds with no healthy instance', async () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const localApp = buildApp(createCore(db));
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    recordSupervisorHeartbeat(db, { name: 'dispatcher-1', kind: 'dispatcher', workspaces: ['default'], inFlight: 0, capacity: 1, pollSeconds: 15 }, () => stale);
    recordSupervisorHeartbeat(db, { name: 'reviewer-old', kind: 'reviewer', workspaces: ['default'], inFlight: 0, capacity: 1, pollSeconds: 15 }, () => stale);
    recordSupervisorHeartbeat(db, { name: 'reviewer-live', kind: 'reviewer', workspaces: ['default'], inFlight: 0, capacity: 1, pollSeconds: 15 });

    const body = (await (await localApp.request('/api/needs-you')).json()) as NeedsYouResponse;
    expect(body.downSupervisors).toEqual([{ name: 'dispatcher-1', kind: 'dispatcher' }]);
  });

  it('refuses service tokens and serves signed-in humans in token mode', async () => {
    const tokenApp = buildApp(core, { auth: { mode: 'token' } });
    const anon = await tokenApp.request('/api/needs-you');
    expect(anon.status).toBe(401);

    const service = core.createApiToken({ label: 'worker', isService: true }).token;
    const denied = await tokenApp.request('/api/needs-you', { headers: { authorization: `Bearer ${service}` } });
    expect(denied.status).toBe(403);

    const userId = core.createUser({ email: 'human@example.com', displayName: 'Human' }).id;
    const human = core.createApiToken({ label: 'herdr', userId }).token;
    const allowed = await tokenApp.request('/api/needs-you', { headers: { authorization: `Bearer ${human}` } });
    expect(allowed.status).toBe(200);
  });
});
