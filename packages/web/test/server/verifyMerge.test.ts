import { describe, expect, it } from 'vitest';
import { openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

describe('the merge commit switch of a workspace', () => {
  it('is set by a person only, and is named in the answer only while it is on', async () => {
    const core = openCore(':memory:');
    const patch = (app: ReturnType<typeof buildApp>, body: unknown, token?: string) => app.request('/api/workspaces/default', {
      method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    const open = buildApp(core);
    expect(await (await patch(open, { requiredChecks: ['gate'] })).json()).not.toHaveProperty('verifyMerge');
    const on = await patch(open, { verifyMerge: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ verifyMerge: true });
    expect(await (await patch(open, { verifyMerge: false })).json()).not.toHaveProperty('verifyMerge');
    const token = core.createApiToken({ label: 's', isService: true, isSupervisor: true }).token;
    expect((await patch(buildApp(core, { auth: { mode: 'token' } }), { verifyMerge: true }, token)).status).toBe(403);
    expect((await patch(open, { verifyMerge: 'yes' })).status).toBe(400);
  });
});
