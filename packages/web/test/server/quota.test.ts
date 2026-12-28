import { describe, it, expect, vi } from 'vitest';
import { createCore, createHttpCore, openCore, openDb, QuotaReader, runMigrations, ValidationError } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { Notifier, type NotifyEvent } from '../../server/notifier.js';

const RESET = '2099-01-01T08:00:00.000Z';
const reading = (usedPercent: number, allowed: boolean | null = null, resetsAt: string | null = RESET) =>
  ({ windows: [{ pool: 'all models', minutes: 10080, usedPercent, resetsAt }], allowed });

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

  it('lets a person save workspace fallbacks, refuses service tokens, and lets supervisors read quota and report waits/profiles', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' } });
    const service = core.createApiToken({ label: 'dispatcher', isService: true, isSupervisor: true }).token;
    const user = core.createUser({ email: 'a@b.test', displayName: 'A' });
    const human = core.createApiToken({ label: 'ui', userId: user.id }).token;
    const delegate = core.createApiToken({ label: 'agent-for-a', userId: user.id, delegate: true }).token;
    const http = createHttpCore('http://board', service, { fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch });

    const putFb = (tok: string, payload: unknown) => app.request('/api/quota/fallbacks', {
      method: 'PUT', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    expect((await putFb(service, { workspace: 'default', fallbacks: [{ engine: 'codex' }] })).status).toBe(403);
    expect((await putFb(delegate, { workspace: 'default', fallbacks: [{ engine: 'codex' }] })).status).toBe(403);
    expect((await putFb(human, { workspace: 'default', fallbacks: [{ engine: 'codex', model: 'bad id' }] })).status).toBe(400);
    expect((await putFb(human, { workspace: 'default', fallbacks: [{ engine: 'codex', model: 'gpt-6.3-astra', effort: 'high' }] })).status).toBe(200);

    const t = core.createTask({ title: 'Task', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    const ticket = (await http.beginQuotaRead('pc1'))!;
    await http.recordQuotaRead({ host: 'pc1', ...ticket, result: reading(100) });
    await http.setQuotaWaits({ host: 'pc1', role: 'worker', workspace: 'default', waits: [{ taskKey: t.key, engine: 'claude', pool: 'all models', resetsAt: RESET }] });

    const view = await http.getQuota();
    expect(view.fallbacks).toEqual({ default: [{ engine: 'codex', model: 'gpt-6.3-astra', effort: 'high' }] });
    expect(view.waits).toMatchObject([{ host: 'pc1', taskKey: t.key, engine: 'claude', role: 'worker' }]);

    const exec = await http.reserveExecution(t.key, {
      operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true,
      profile: { engine: 'codex', model: 'gpt-6.3-astra', switchedFrom: { engine: 'claude', model: 'claude-opus-5-6' }, resetsAt: RESET },
    });
    expect(exec?.profile).toMatchObject({ engine: 'codex', model: 'gpt-6.3-astra' });
    await http.claimNextTask({ taskKey: t.key, claimedBy: 'default#AF-1-a1', executionId: exec!.id });
    expect((await http.getTask(t.key)).authorModels).toMatchObject({ models: [{ engine: 'codex', model: 'gpt-6.3-astra' }], hasUnknown: false });
  });

  it('works across versions in both directions over HTTP (old supervisor -> new board, new supervisor -> old board)', async () => {
    // old supervisor -> new board (omits loginExpiresAt)
    const core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' } });
    const service = core.createApiToken({ label: 'sup', isService: true, isSupervisor: true }).token;
    const http = createHttpCore('http://board', service, { fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch });
    const t1 = (await http.beginQuotaRead('old-sup'))!;
    expect(await http.recordQuotaRead({ host: 'old-sup', ...t1, result: reading(14) })).toBe(true);
    expect(core.getQuota().entries[0]).toMatchObject({ host: 'old-sup', state: 'ok', loginExpiresAt: null });

    // new supervisor -> old board (rejects loginExpiresAt with 400 Unrecognized key)
    const recorded: unknown[] = [];
    const oldFetch: typeof fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/agent/quota/begin') return Response.json({ engine: 'claude', ticket: 1 });
      if (path === '/api/agent/quota/record') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if ('loginExpiresAt' in body) return Response.json({ message: "Unrecognized key(s) in object: 'loginExpiresAt'" }, { status: 400 });
        recorded.push(body);
        return Response.json(true);
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    const oldHttp = createHttpCore('http://old-board', service, { fetchImpl: oldFetch });
    const fakeClaude = () => ({
      command: process.execPath,
      args: ['-e', `if (process.argv[1] === 'auth') console.log(JSON.stringify({ loginExpiresAt: '2027-01-03T08:00:00.000Z' }));
        else console.log(JSON.stringify({ type: 'result', is_error: false, num_turns: 0, result: 'Current week (all models): 12% used' }));`, '--'],
    });
    const r = new QuotaReader({ core: oldHttp, host: 'new-sup', resolve: fakeClaude, env: process.env, warn: () => {} });
    r.tick();
    await vi.waitFor(() => expect(recorded).toHaveLength(1), { timeout: 10_000 });
    expect(recorded[0]).toEqual({
      host: 'new-sup', engine: 'claude', ticket: 1,
      result: { allowed: null, windows: [{ pool: 'all models', minutes: 10080, usedPercent: 12, resetsAt: null }] },
    });
  });
});

describe('quota alerts', () => {
  const setup = () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    core.setEngineSettings({ codex: { enabled: false } });
    const sent: string[] = [];
    const notifier = new Notifier({ webhooks: ['http://hook'], events: new Set<NotifyEvent>(['quota']), pollMs: 1000 },
      { core, fetch: async (_url, init) => { sent.push((JSON.parse(init.body) as { text: string }).text); return { ok: true, status: 200 }; } });
    let ticket = 0;
    const read = async (result: unknown, loginExpiresAt?: string) => {
      // make the next read due, as ten minutes later would
      const doc = JSON.parse(core.getKv('provider_quota') ?? '{}') as Record<string, { engines: Record<string, { checkedAt: string }> }>;
      if (doc['one']) { doc['one'].engines['claude']!.checkedAt = new Date(Date.now() - 11 * 60_000).toISOString(); core.setKv('provider_quota', JSON.stringify(doc)); }
      expect(core.beginQuotaRead('one')).toEqual({ engine: 'claude', ticket: ++ticket });
      core.recordQuotaRead({ host: 'one', engine: 'claude', ticket, result, ...(loginExpiresAt ? { loginExpiresAt } : {}) });
      await notifier.tick();
    };
    const open = () => core.listOpenAttention().occurrences.map((o) => o.stateKey);
    const acknowledge = () => { for (const o of core.listOpenAttention().occurrences) core.resolveAttention(o.id); };
    return { db, core, sent, read, open, notifier, acknowledge };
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

  it('gives refused use an alert of its own and keeps the real percentages', async () => {
    const { sent, read, open } = setup();
    await read(reading(33, false));
    expect(sent).toEqual([expect.stringContaining('*Claude refuses included use* on one')]);
    expect(sent[0]).not.toContain('%');
    await read(reading(85, false));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('85% of the 7-day limit');
    await read(reading(33, null)); // it no longer says
    expect(open()).toEqual(['quota-refused:one:claude']);
    await read(reading(33, true));
    expect(open()).toEqual([]);
  });

  it('starts a new alert for a new window that is already over the limit, but not for a reset time that moves a little', async () => {
    const { sent, read, open } = setup();
    await read(reading(96));
    await read(reading(97, null, '2099-01-01T08:01:00.000Z'));
    await read(reading(97, null, null));
    expect(sent).toHaveLength(1);
    await read(reading(98, null, '2099-01-08T08:00:00.000Z'));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('resets 2099-01-08');
    expect(open()).toEqual(['quota:one:claude:all models:10080:high']);
  });

  it('gives an alert without a reset time the time when it becomes known, without sending it again', async () => {
    const { sent, read } = setup();
    await read(reading(96, null, null));
    await read(reading(96));
    expect(sent).toHaveLength(1);
    await read(reading(97, null, '2099-01-08T08:00:00.000Z'));
    expect(sent).toHaveLength(2);
  });

  it('tells two short windows in a row apart', async () => {
    const { sent, read } = setup();
    const hour = (resetsAt: string) => ({ windows: [{ pool: 'codex', minutes: 60, usedPercent: 96, resetsAt }], allowed: null });
    await read(hour('2099-01-01T08:00:00.000Z'));
    await read(hour('2099-01-01T08:01:00.000Z'));
    expect(sent).toHaveLength(1);
    await read(hour('2099-01-01T08:59:00.000Z'));
    expect(sent).toHaveLength(2);
  });

  it('compares the exact figure with the limit and shows one decimal, rounded down', async () => {
    const { sent, read } = setup();
    await read(reading(79.99999999));
    expect(sent).toEqual([]);
    await read(reading(80.06));
    expect(sent).toEqual([expect.stringContaining(': 80% of')]);
  });

  it('leaves neither the alert nor its remembered state when it is interrupted between the two', async () => {
    const { db, core, sent, read, open } = setup();
    db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON app_kv WHEN NEW.key = 'notify_quota_alerts' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    await read(reading(33, false)).catch(() => {});
    expect(open()).toEqual([]);
    expect(core.getKv('notify_quota_alerts')).toBeNull();
    db.exec('DROP TRIGGER interrupt');
    await read(reading(33, true)); // allowed again before the next try: nothing to say
    expect(sent).toEqual([]);
    await read(reading(33, false));
    expect(sent).toHaveLength(1);
  });

  it('does not take a pool called refused for refused use', async () => {
    const { read, open } = setup();
    const pool = (usedPercent: number) => ({ windows: [{ pool: 'refused', minutes: 10080, usedPercent, resetsAt: RESET }], allowed: null });
    await read(pool(96));
    expect(open()).toHaveLength(1);
    await read(pool(33));
    expect(open()).toEqual([]);
  });

  it('keeps an acknowledged alert quiet while it lasts, and alerts again the next time', async () => {
    const { sent, read, acknowledge } = setup();
    await read(reading(96));
    acknowledge();
    await read(reading(96, null, '2099-01-01T08:01:00.000Z'));
    expect(sent).toHaveLength(1);
    await read(reading(1));
    await read(reading(96));
    expect(sent).toHaveLength(2);
  });

  it('ends an alert when its window was reset, even while the figure is unknown', async () => {
    const { read, open, notifier } = setup();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      await read(reading(96, null, new Date(Date.now() + 60_000).toISOString()));
      expect(open()).toHaveLength(1);
      vi.setSystemTime(Date.now() + 61_000);
      await notifier.tick();
      expect(open()).toEqual([]);
    } finally { vi.useRealTimers(); }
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

  it('does not alert on an expired 5h window while a weekly window still holds', async () => {
    const { sent, read, open, notifier } = setup();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      const soon = new Date(Date.now() + 60_000).toISOString();
      await read({
        allowed: null,
        windows: [
          { pool: 'all models', minutes: 300, usedPercent: 100, resetsAt: soon },
          { pool: 'all models', minutes: 10080, usedPercent: 15, resetsAt: RESET },
        ],
      });
      expect(open()).toHaveLength(1);
      vi.setSystemTime(Date.now() + 61_000);
      await notifier.tick();
      expect(open()).toEqual([]);
      expect(sent).toHaveLength(1); // no new alert after 5h reset
    } finally { vi.useRealTimers(); }
  });

  it('keeps an allowed=false refusal visible and alerting after its windows pass, until a newer reading', async () => {
    const { core, read, open, notifier } = setup();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      const soon = new Date(Date.now() + 60_000).toISOString();
      await read({ allowed: false, windows: [{ pool: 'all models', minutes: 300, usedPercent: 100, resetsAt: soon }] });
      // freshUntil must cover the full 30m read window even before the 1m window passes
      const before = core.getQuota().entries.find((e) => e.engine === 'claude')!;
      expect(Date.parse(before.freshUntil!) - Date.parse(before.readAt!)).toBe(30 * 60_000);
      expect(open()).toContain('quota-refused:one:claude');
      vi.setSystemTime(Date.now() + 61_000);
      await notifier.tick();
      expect(core.getQuota().entries.find((e) => e.engine === 'claude')).toMatchObject({ state: 'ok', allowed: false, windows: [] });
      expect(open()).toEqual(['quota-refused:one:claude']);
    } finally { vi.useRealTimers(); }
  });

  it('alerts once at 7d/2d/end with UTC date (no countdown), closes stale future alerts, survives restart and engine toggle, clears on renewal or post-end quota, skips unseen', async () => {
    const DAY = 24 * 60 * 60_000;
    const base = Date.UTC(2026, 11, 25, 2, 52);
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    try {
      const { core, sent, read, open, notifier } = setup();
      const end1 = '2027-01-04T02:52:00.000Z'; // 10 days ahead
      await read(reading(10), end1);
      expect(sent).toEqual([]); // > 7 days away

      // 6 days left -> 7d alert once, exact UTC date and no countdown
      vi.setSystemTime(base + 4 * DAY);
      await read(reading(10), end1);
      await read(reading(11), end1);
      expect(sent).toEqual(['Claude: the sign-in on one ends on 4 January 2027, 02:52 UTC. Sign in again there before then.']);
      expect(open()).toEqual(['quota-login:one:claude:7d']);

      // board restart (new Notifier on same DB) does not repeat alert
      const restarted = new Notifier({ webhooks: ['http://hook'], events: new Set<NotifyEvent>(['quota']), pollMs: 1000 },
        { core, fetch: async (_url, init) => { sent.push((JSON.parse(init.body) as { text: string }).text); return { ok: true, status: 200 }; } });
      await restarted.tick();
      expect(sent).toHaveLength(1);

      // stale future reading (>30m old, still ahead) closes the alert; returning fresh at same step/date does not repeat
      vi.setSystemTime(base + 4 * DAY + 35 * 60_000);
      await notifier.tick();
      expect(open()).toEqual([]);
      await read(reading(11), end1);
      expect(sent).toHaveLength(1);
      expect(open()).toEqual([]);

      // switching Claude off and on does not repeat an alert for the same step and expiry
      vi.setSystemTime(base + 8 * DAY); // 2 days left -> 2d alert once
      await read(reading(12), end1);
      expect(sent).toHaveLength(2);
      expect(open()).toEqual(['quota-login:one:claude:2d']);
      core.setEngineSettings({ claude: { enabled: false } });
      await notifier.tick();
      expect(open()).toEqual([]);
      core.setEngineSettings({ claude: { enabled: true } });
      await notifier.tick();
      expect(sent).toHaveLength(2);
      expect(open()).toEqual([]);

      // at the end (even when program answers without the date) -> ended alert once
      vi.setSystemTime(base + 10 * DAY + 60_000);
      await read({ error: 'failed' });
      await read({ error: 'failed' });
      expect(sent).toHaveLength(3);
      expect(sent[2]).toBe('Claude: the sign-in on one has ended (4 January 2027, 02:52 UTC). Sign in again there.');
      expect(open()).toEqual(['quota-login:one:claude:ended']);

      // successful quota read after end without a date clears the ended alert
      await read(reading(5));
      expect(open()).toEqual([]);

      // renewed sign-in (later date) alerts cleanly when within 7 days, and unseen >= 7 days closes & skips
      const end2 = '2027-01-12T02:52:00.000Z';
      await read(reading(5), end2);
      expect(sent).toHaveLength(3); // 8 days away
      vi.setSystemTime(base + 12 * DAY); // 6 days left
      await read(reading(5), end2);
      expect(sent).toHaveLength(4);
      vi.setSystemTime(base + 19 * DAY); // exactly 7 days unseen -> forgotten
      await notifier.tick();
      expect(sent).toHaveLength(4);
      expect(open()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});
