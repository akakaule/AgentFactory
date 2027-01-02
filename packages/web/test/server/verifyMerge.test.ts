import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectedRevisionOf, openCore } from '@agentfactory/core';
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

describe('a record whose six hours are over', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('is settled by the board itself, and an open page is told', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-03-01T12:00:00.000Z');
    vi.setSystemTime(start);
    const core = openCore(':memory:', { resolveOrigin: () => 'https://github.com/acme/widgets.git' });
    core.updateWorkspace('default', { requiredChecks: ['gate'], verifyMerge: true });
    const { key } = core.createTask({ title: 'Ship it', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(key, { summary: 'done', revision: { headSha: 'a'.repeat(40), source: 'origin' } });
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    core.recordDeliveryCheck(key, { prUrl: 'https://github.com/acme/widgets/pull/42', prId: '#42', prState: 'merged', checksState: 'unknown', headSha: 'a'.repeat(40), mergedAt: new Date(start).toISOString(), mergeCommitSha: 'b'.repeat(40) });
    const app = buildApp(core, { sseIntervalMs: 10 });
    const page = new AbortController();
    const reader = (await app.request('/events', { signal: page.signal })).body!.getReader();
    const next = async () => { for (;;) { const text = new TextDecoder().decode((await reader.read()).value); if (text.includes('event: version')) return text; } };
    try {
      const first = await next();
      vi.setSystemTime(start + 6 * 3_600_000 - 1);
      await new Promise((r) => setTimeout(r, 50));
      expect(core.getTask(key).delivery!.postMerge).toMatchObject({ state: 'watching', settledAt: null });
      vi.setSystemTime(start + 6 * 3_600_000 + 60_000);
      expect(await next()).not.toBe(first);
      const task = await (await app.request(`/api/tasks/${key}`)).json() as { delivery: { postMerge: unknown } };
      expect(task.delivery.postMerge).toMatchObject({ state: 'unknown', reason: 'not_read_in_time', settledAt: new Date(start + 6 * 3_600_000 + 60_000).toISOString() });
    } finally { page.abort(); await reader.cancel(); }
  });
});
