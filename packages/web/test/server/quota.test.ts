import { describe, it, expect } from 'vitest';
import { createHttpCore, openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { Notifier, type NotifyEvent } from '../../server/notifier.js';

const reading = (usedPercent: number, allowed: boolean | null = null) =>
  ({ windows: [{ pool: 'all models', minutes: 10080, usedPercent, resetsAt: '2099-01-01T08:00:00.000Z' }], allowed });

describe('quota routes', () => {
  it('takes a reading from a supervisor over HTTP and shows it on the board', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' } });
    const service = core.createApiToken({ label: 'reviewer', isService: true }).token;
    const http = createHttpCore('http://board', service, { fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch });

    const ticket = (await http.beginQuotaRead('one'))!;
    expect(ticket).toEqual({ engine: 'claude', ticket: 1 });
    expect(await http.beginQuotaRead('one')).toBeNull();
    expect(await http.recordQuotaRead({ host: 'one', ...ticket, result: reading(7) })).toBe(true);
    await expect(http.recordQuotaRead({ host: 'one', ...ticket, result: { raw: 'text' } })).rejects.toThrow();
    expect(core.getQuota().entries).toMatchObject([{ host: 'one', engine: 'claude', state: 'ok', windows: [{ usedPercent: 7 }] }]);

    const refused = await app.request('/api/quota/alerts', { method: 'PUT', headers: { authorization: `Bearer ${service}`, 'content-type': 'application/json' }, body: '{"alertAt":[1,2]}' });
    expect(refused.status).toBe(403);
  });

  it('lets a person set the limits, and refuses limits in the wrong order', async () => {
    const app = buildApp(openCore(':memory:'));
    const put = (alertAt: number[]) => app.request('/api/quota/alerts', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ alertAt }) });
    expect((await put([60, 90])).status).toBe(200);
    expect((await put([90, 60])).status).toBe(400);
    expect(await (await app.request('/api/quota')).json()).toMatchObject({ alertAt: [60, 90], engines: ['claude', 'codex'], entries: [] });
  });
});

describe('quota alerts', () => {
  const setup = () => {
    const core = openCore(':memory:');
    core.setEngineSettings({ codex: { enabled: false } });
    const sent: string[] = [];
    const notifier = new Notifier({ webhooks: ['http://hook'], events: new Set<NotifyEvent>(['quota']), pollMs: 1000 },
      { core, fetch: async (_url, init) => { sent.push((JSON.parse(init.body) as { text: string }).text); return { ok: true, status: 200 }; } });
    let ticket = 0;
    const read = async (result: unknown) => {
      // make the next read due, as ten minutes later would
      const doc = JSON.parse(core.getKv('provider_quota') ?? '{}') as Record<string, { engines: Record<string, { checkedAt: string }> }>;
      if (doc['one']) { doc['one'].engines['claude']!.checkedAt = new Date(Date.now() - 11 * 60_000).toISOString(); core.setKv('provider_quota', JSON.stringify(doc)); }
      expect(core.beginQuotaRead('one')).toEqual({ engine: 'claude', ticket: ++ticket });
      core.recordQuotaRead({ host: 'one', engine: 'claude', ticket, result });
      await notifier.tick();
    };
    const open = () => core.listOpenAttention().occurrences.map((o) => o.stateKey);
    return { core, sent, read, open, notifier };
  };

  it('sends one alert per limit, and starts again after a reset', async () => {
    const { sent, read, open } = setup();
    await read(reading(79));
    expect(sent).toEqual([]);
    await read(reading(80));
    await read(reading(85));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('*claude* quota on one: 80% of the 7-day limit used (all models), resets 2099-01-01T08:00:00.000Z.');
    await read(reading(96));
    expect(sent).toHaveLength(2);
    expect(open()).toEqual(['quota:one:claude:all models:10080:high']);
    await read(reading(1));
    expect(open()).toEqual([]);
    await read(reading(81));
    expect(sent).toHaveLength(3);
  });

  it('neither starts nor ends an alert on an unknown figure', async () => {
    const { sent, read, open } = setup();
    await read(reading(96));
    await read({ error: 'timeout' });
    expect(sent).toHaveLength(1);
    expect(open()).toHaveLength(1);
  });

  it('alerts when the provider says that included use is over, whatever the percentage', async () => {
    const { sent, read } = setup();
    await read(reading(40, false));
    expect(sent).toEqual([expect.stringContaining('100%')]);
  });

  it('ends the alert of a window that is gone and of an engine that was switched off', async () => {
    const { core, read, open, notifier } = setup();
    await read(reading(96));
    await read({ windows: [{ pool: 'Fable', minutes: 10080, usedPercent: 97, resetsAt: null }], allowed: null });
    expect(open()).toEqual(['quota:one:claude:Fable:10080:high']);
    core.setEngineSettings({ claude: { enabled: false } });
    await notifier.tick();
    expect(open()).toEqual([]);
  });
});
