import { describe, it, expect } from 'vitest';
import { openCore, createHttpCore, buildVersion, AGENT_CAPABILITIES, AGENT_CAPABILITIES_HEADER } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

const bearer = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });

describe('the board says which build it runs', () => {
  it('GET /api/build answers the version for the page foot', async () => {
    const app = buildApp(openCore(':memory:'), { buildVersion: '0.3.0-2-gabc1234' });
    const res = await app.request('/api/build');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: '0.3.0-2-gabc1234' });
  });

  it('answers the build this server process loaded when none is given', async () => {
    const app = buildApp(openCore(':memory:'));
    expect(await (await app.request('/api/build')).json()).toEqual({ version: buildVersion() });
  });

  it('is behind the same sign-in as the rest of /api in token mode', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' }, buildVersion: '0.3.0' });
    const token = core.createApiToken({ label: 'ui', isService: true }).token;
    expect((await app.request('/api/build')).status).toBe(401);
    expect((await app.request('/api/build', bearer(token))).status).toBe(200);
  });

  it('GET /health names the build beside the change signal, which keeps its own key', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' }, buildVersion: '0.3.0' });
    const body = (await (await app.request('/health')).json()) as { ok: boolean; version: string; buildVersion: string };
    expect(body).toEqual({ ok: true, version: core.getVersion(), buildVersion: '0.3.0' });
  });

  it('the supervisor handshake carries the board build to the supervisor', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' }, buildVersion: '0.3.0' });
    const token = core.createApiToken({ label: 'dispatcher-vm', isService: true, isSupervisor: true }).token;
    const res = await app.request('/api/agent/whoami', {
      headers: { authorization: `Bearer ${token}`, [AGENT_CAPABILITIES_HEADER]: AGENT_CAPABILITIES.join(',') },
    });
    expect(await res.json()).toEqual({ label: 'dispatcher-vm', supervisor: true, capabilities: [...AGENT_CAPABILITIES], buildVersion: '0.3.0' });

    const http = createHttpCore('http://board', token, {
      fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
    });
    expect((await http.whoami()).buildVersion).toBe('0.3.0');
  });

  it('a supervisor heartbeat brings that supervisor build to the board', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' }, buildVersion: '0.3.0' });
    const token = core.createApiToken({ label: 'dispatcher-vm', isService: true, isSupervisor: true }).token;
    const http = createHttpCore('http://board', token, {
      fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
    });
    await http.recordSupervisorHeartbeat({ name: 'dispatcher-vm', kind: 'dispatcher', workspaces: ['default'], inFlight: 0, capacity: 1, pollSeconds: 15, version: '0.2.0-4-gdeadbee' });
    const listed = (await (await app.request('/api/supervisors', bearer(token))).json()) as Array<{ name: string; version: string | null }>;
    expect(listed).toEqual([expect.objectContaining({ name: 'dispatcher-vm', version: '0.2.0-4-gdeadbee' })]);
  });
});
