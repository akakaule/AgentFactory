import { describe, it, expect, vi } from 'vitest';
import { Notifier, notifierConfigFromEnv, type NotifierCore, type NotifyFetch, type NotifyEvent } from '../../server/notifier.js';
import { buildFailureComment, openDb, runMigrations, createCore } from '@agentfactory/core';
import type { ActivityFeedRow, CaptureNotificationsInput, NotificationOutboxEntry, SupervisorView, Task } from '@agentfactory/core';

function makeFakeCore() {
  const activity: ActivityFeedRow[] = [];
  const kv = new Map<string, string>();
  let supervisors: SupervisorView[] = [];
  let tasks: Task[] = [];
  let nextId = 1;
  const core: NotifierCore = {
    activitySince: (since, limit = 200) => activity.filter((a) => a.id > since).slice(0, limit),
    latestActivityId: () => (activity.length ? activity[activity.length - 1]!.id : 0),
    getKv: (k) => kv.get(k) ?? null,
    setKv: (k, v) => { kv.set(k, v); },
    listSupervisors: () => supervisors,
    listTasks: (opts) => (opts?.status ? tasks.filter((t) => t.status === opts.status) : tasks),
  };
  return {
    core, kv,
    push: (row: Partial<ActivityFeedRow>) => {
      activity.push({ id: nextId++, taskKey: 'AF-1', taskTitle: 'T', workspace: 'default', type: 'comment', actor: 'agent', toStatus: null, body: '', createdAt: '', ...row });
    },
    setSupervisors: (s: Partial<SupervisorView>[]) => { supervisors = s as SupervisorView[]; },
    setTasks: (t: Partial<Task>[]) => { tasks = t as Task[]; },
  };
}

function makeFakeFetch() {
  const calls: Array<{ url: string; text: string }> = [];
  const fetch: NotifyFetch = async (url, init) => { calls.push({ url, text: (JSON.parse(init.body) as { text: string }).text }); return { ok: true, status: 200 }; };
  return { fetch, calls };
}

function makeDurableFakeCore() {
  const fc = makeFakeCore();
  const occurrences = new Map<string, { id: number; stateKey?: string; resolved: boolean; text: string }>();
  const outbox: NotificationOutboxEntry[] = [];
  let nextOccurrenceId = 1;
  let nextOutboxId = 1;
  const core: NotifierCore = {
    ...fc.core,
    captureNotifications: (input: CaptureNotificationsInput) => {
      fc.kv.set('notify_cursor', String(input.sourceCursor));
      for (const item of input.occurrences) {
        const existing = [...occurrences.values()].find((o) =>
          !o.resolved && (o.stateKey === item.stateKey || o.stateKey === undefined && item.stateKey === undefined && o.text === item.text));
        if (item.active === false) {
          for (const occurrence of occurrences.values()) if (occurrence.stateKey === item.stateKey) occurrence.resolved = true;
          continue;
        }
        const occurrence = existing ?? (() => {
          const created = { id: nextOccurrenceId++, ...(item.stateKey ? { stateKey: item.stateKey } : {}), resolved: false, text: item.text };
          occurrences.set(`${item.key}:${created.id}`, created);
          return created;
        })();
        for (const destination of input.destinations) {
          if (outbox.some((row) => row.occurrenceId === occurrence.id && row.destination === destination)) continue;
          outbox.push({
            id: nextOutboxId++, occurrenceId: occurrence.id, destination, text: item.text, state: 'pending',
            attempts: 0, maxAttempts: input.maxAttempts, nextAttemptAt: input.now ?? '2026-09-14T18:00:00.000Z',
            lastError: null, sentAt: null, createdAt: input.now ?? '2026-09-14T18:00:00.000Z',
            updatedAt: input.now ?? '2026-09-14T18:00:00.000Z', eventType: item.eventType, reason: item.reason,
            target: item.target, taskKey: item.taskKey ?? null,
          });
        }
      }
    },
    listNotificationOutbox: (now = '9999-12-31T00:00:00.000Z', limit = 100) => outbox
      .filter((row) => (row.state === 'pending' || row.state === 'failed') && row.nextAttemptAt <= now)
      .slice(0, limit),
    settleNotificationOutbox: (id, input) => {
      const row = outbox.find((candidate) => candidate.id === id);
      if (!row || row.state === 'succeeded' || row.state === 'permanently_failed') return false;
      row.attempts += 1;
      row.updatedAt = input.now ?? row.updatedAt;
      if (input.ok) {
        row.state = 'succeeded'; row.sentAt = input.now ?? row.updatedAt; row.lastError = null;
      } else {
        row.state = row.attempts >= row.maxAttempts ? 'permanently_failed' : 'failed';
        row.nextAttemptAt = input.retryAt ?? row.updatedAt; row.lastError = input.error ?? 'failed';
      }
      return true;
    },
  };
  return { ...fc, core, outbox };
}

const cfg = (events: NotifyEvent[], webhooks = ['http://hook']) => ({ webhooks, events: new Set(events), pollMs: 1000 });
const fail = (over: { reason?: string; attempt?: number; maxAttempts?: number } = {}) =>
  buildFailureComment({ reason: over.reason ?? 'crashed', detail: 'd', source: 'dispatcher', attempt: over.attempt ?? 1, maxAttempts: over.maxAttempts ?? 2 });

describe('Notifier — activity events', () => {
  it('skips history on first run, then alerts on a task entering review', async () => {
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    fc.push({ type: 'status_change', toStatus: 'in_review' }); // pre-existing — must NOT alert
    const n = new Notifier(cfg(['in_review']), { core: fc.core, fetch: ff.fetch });

    await n.tick(); // first tick initializes the cursor past history
    expect(ff.calls).toHaveLength(0);
    expect(fc.kv.get('notify_cursor')).toBe('1');

    fc.push({ type: 'status_change', toStatus: 'in_review', taskKey: 'AF-2', taskTitle: 'Ship it' });
    await n.tick();
    expect(ff.calls).toHaveLength(1);
    expect(ff.calls[0]!.text).toContain('AF-2');
    expect(ff.calls[0]!.text).toContain('needs review');
    expect(fc.kv.get('notify_cursor')).toBe('2');
  });

  it('distinguishes a transient failure from a skip-list', async () => {
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const n = new Notifier(cfg(['failed', 'skip_listed']), { core: fc.core, fetch: ff.fetch });
    await n.tick(); // init cursor (no history)

    fc.push({ type: 'comment', body: fail({ reason: 'timeout', attempt: 1, maxAttempts: 2 }) });
    fc.push({ type: 'comment', body: fail({ reason: 'max_attempts', attempt: 2, maxAttempts: 2 }) });
    await n.tick();

    expect(ff.calls).toHaveLength(2);
    expect(ff.calls[0]!.text).toContain('failed: timeout');
    expect(ff.calls[1]!.text).toContain('skip-listed');
    expect(ff.calls[1]!.text).toContain('needs you');
  });

  it('only sends events the config enables', async () => {
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const n = new Notifier(cfg(['skip_listed']), { core: fc.core, fetch: ff.fetch });
    await n.tick();

    fc.push({ type: 'status_change', toStatus: 'in_review' }); // in_review not enabled
    fc.push({ type: 'comment', body: fail({ reason: 'crashed', attempt: 1, maxAttempts: 2 }) }); // failed not enabled
    fc.push({ type: 'comment', body: fail({ reason: 'max_attempts', attempt: 2, maxAttempts: 2 }) }); // skip_listed enabled
    await n.tick();

    expect(ff.calls).toHaveLength(1);
    expect(ff.calls[0]!.text).toContain('skip-listed');
  });

  it('ignores ordinary comments and posts to every configured webhook', async () => {
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const n = new Notifier(cfg(['failed'], ['http://a', 'http://b']), { core: fc.core, fetch: ff.fetch });
    await n.tick();
    fc.push({ type: 'comment', body: 'just a normal comment' });
    fc.push({ type: 'comment', body: fail({ reason: 'crashed' }) });
    await n.tick();
    expect(ff.calls.map((c) => c.url).sort()).toEqual(['http://a', 'http://b']); // one failure → both hooks, normal comment ignored
  });
});

describe('Notifier — state events', () => {
  it('alerts once when a supervisor goes down, and once when it recovers', async () => {
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const n = new Notifier(cfg(['supervisor_down']), { core: fc.core, fetch: ff.fetch });

    fc.setSupervisors([{ name: 'dispatcher', kind: 'dispatcher', healthy: false, staleSeconds: 120 }]);
    await n.tick();
    await n.tick(); // still down — no repeat
    expect(ff.calls).toHaveLength(1);
    expect(ff.calls[0]!.text).toContain('dispatcher');
    expect(ff.calls[0]!.text).toContain('is down');

    fc.setSupervisors([{ name: 'dispatcher', kind: 'dispatcher', healthy: true, staleSeconds: 1 }]);
    await n.tick();
    expect(ff.calls).toHaveLength(2);
    expect(ff.calls[1]!.text).toContain('recovered');
  });

  it('alerts on the queue draining to empty, on the edge only', async () => {
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const n = new Notifier(cfg(['queue_empty']), { core: fc.core, fetch: ff.fetch });

    fc.setTasks([{ status: 'queued' }]);
    await n.tick(); // not empty
    expect(ff.calls).toHaveLength(0);
    fc.setTasks([]);
    await n.tick(); // drained → alert
    await n.tick(); // still empty → no repeat
    expect(ff.calls).toHaveLength(1);
    expect(ff.calls[0]!.text).toContain('queue is empty');
  });
});

describe('Notifier — durable delivery', () => {
  it('bounds oversized activity while preserving deep links and existing retries', async () => {
    const db = openDb(':memory:'); runMigrations(db);
    const core = createCore(db);
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const n = new Notifier({ ...cfg(['failed']), appUrl: 'http://board' }, { core: { ...core,
      activitySince: fc.core.activitySince, latestActivityId: fc.core.latestActivityId }, fetch: ff.fetch });
    await n.tick();
    core.captureNotifications({ sourceCursor: 0, destinations: ['http://hook'], maxAttempts: 3,
      now: '2000-01-01T00:00:00.000Z', occurrences: [
        { key: 'old-failure', eventType: 'failed', reason: 'failed', target: 'AF-0', text: 'existing retry' },
      ] });
    core.settleNotificationOutbox(core.listAllNotificationOutbox()[0]!.id,
      { ok: false, now: '2000-01-01T00:00:00.000Z', retryAt: '2000-01-01T00:00:00.000Z', error: '500' });
    fc.push({ body: buildFailureComment({ reason: 'timeout', detail: 'x'.repeat(20000), source: 'dispatcher', attempt: 1, maxAttempts: 3 }) });
    await n.tick();
    expect(ff.calls).toHaveLength(2);
    expect(ff.calls[0]!.text).toBe('existing retry');
    expect(ff.calls[1]!.text.length).toBeLessThanOrEqual(16384);
    expect(ff.calls[1]!.text).toContain('http://board/?task=AF-1');
    expect(ff.calls[1]!.text).toContain('1/3');
    expect(core.getKv('notify_cursor')).toBe('1');
    db.close();
  });

  it('defers document review until findings or a review wait threshold requires a human', async () => {
    const fc = makeDurableFakeCore(); const ff = makeFakeFetch();
    const task = { key: 'AF-1', workspace: 'default', title: 'Doc', status: 'in_review' as const,
      stage: 'plan' as const, updatedAt: new Date().toISOString(), aiReview: null, failure: null };
    fc.setTasks([task]);
    const n = new Notifier(cfg(['in_review']), { core: fc.core, fetch: ff.fetch });
    await n.tick();
    fc.push({ type: 'status_change', toStatus: 'in_review' });
    await n.tick();
    expect(ff.calls).toHaveLength(0);
    fc.setTasks([{ ...task, updatedAt: '2000-01-01T00:00:00.000Z' }]);
    await n.tick();
    expect(ff.calls).toHaveLength(1);
    expect(fc.outbox[0]!.reason).toBe('review_ready');
    await new Notifier(cfg(['in_review']), { core: fc.core, fetch: ff.fetch }).tick();
    expect(ff.calls).toHaveLength(1);
  });

  it('emits blocked, setup, exhausted and stalled-delivery attention with required actions', async () => {
    const fc = makeDurableFakeCore(); const ff = makeFakeFetch();
    fc.setTasks([
      { key: 'AF-1', title: 'Blocked', status: 'blocked', failure: null },
      { key: 'AF-2', title: 'Credentials', status: 'queued', failure: { reason: 'spawn_failed', detail: 'missing credentials', skipListed: false, attempt: 1, maxAttempts: 2 } as Task['failure'] },
      { key: 'AF-3', title: 'Exhausted', status: 'queued', failure: { reason: 'max_attempts', skipListed: true, attempt: 2, maxAttempts: 2 } as Task['failure'] },
      { key: 'AF-4', title: 'Delivery', status: 'delivering', updatedAt: '2000-01-01T00:00:00Z', delivery: null },
    ]);
    await new Notifier(cfg(['skip_listed', 'blocked', 'setup_needed', 'delivery_stalled']), { core: fc.core, fetch: ff.fetch }).tick();
    expect(fc.outbox.map(o => o.reason).sort()).toEqual(['attempts_exhausted', 'blocked', 'delivery_stalled', 'setup_needed']);
    expect(ff.calls.every(c => /Action:/.test(c.text))).toBe(true);
  });

  it('alerts on document findings immediately and clears attention after stage advancement', async () => {
    const db = openDb(':memory:'); runMigrations(db); const core = createCore(db);
    const fc = makeFakeCore(); const ff = makeFakeFetch();
    const task = { key: 'AF-1', workspace: 'default', title: 'Plan', status: 'in_review' as const,
      stage: 'plan' as const, updatedAt: new Date().toISOString(),
      aiReview: { verdict: 'findings' as const, findings: 1, reviewer: 'test', items: [] } };
    fc.setTasks([task]);
    const n = new Notifier(cfg(['in_review']), { core: { ...core, listTasks: fc.core.listTasks }, fetch: ff.fetch });
    await n.tick();
    expect(ff.calls).toHaveLength(1);
    fc.setTasks([{ ...task, status: 'queued', stage: 'implementation' }]);
    await n.tick();
    expect(core.listAttentionOccurrences()[0]!.resolvedAt).not.toBeNull();
    db.close();
  });
  describe('review episodes', () => {
    const planTask = { key: 'AF-1', workspace: 'default', title: 'Plan', status: 'in_review' as const, stage: 'plan' as const,
      updatedAt: new Date().toISOString(), aiReview: { verdict: 'findings' as const, findings: 1, reviewer: 'test', items: [] } };
    const setup = () => {
      const db = openDb(':memory:'); runMigrations(db); const core = createCore(db);
      const fc = makeFakeCore(); const ff = makeFakeFetch();
      fc.setTasks([planTask]);
      const mixed: NotifierCore = { ...core, activitySince: fc.core.activitySince, latestActivityId: fc.core.latestActivityId, listTasks: fc.core.listTasks };
      const tick = () => new Notifier(cfg(['in_review']), { core: mixed, fetch: ff.fetch }).tick();
      const resubmit = () => ['queued', 'in_progress', 'in_review'].forEach((s) => fc.push({ type: 'status_change', toStatus: s as Task['status'] }));
      return { db, core, fc, ff, tick, resubmit };
    };

    it('alerts a document resubmitted with findings even though the previous alert was acknowledged', async () => {
      const { db, core, ff, tick, resubmit } = setup();
      await tick();
      expect(ff.calls).toHaveLength(1);
      core.resolveAttention(core.listAttentionOccurrences()[0]!.id);
      resubmit(); // left review and came back with findings again, between two polls
      await tick();
      expect(ff.calls).toHaveLength(2);
      db.close();
    });

    it('still defers a resubmitted document while the automated reviewer can advance it', async () => {
      const { db, core, fc, ff, tick, resubmit } = setup();
      await tick();
      resubmit();
      fc.setTasks([{ ...planTask, aiReview: null, updatedAt: new Date().toISOString() }]);
      await tick();
      expect(ff.calls).toHaveLength(1);
      expect(core.listOpenAttention().occurrences).toHaveLength(0); // the previous episode closed
      fc.setTasks([{ ...planTask, aiReview: null, updatedAt: '2000-01-01T00:00:00.000Z' }]);
      await tick();
      expect(ff.calls).toHaveLength(2);
      db.close();
    });

    it('alerts a review committed between the tick\'s task and activity reads exactly once', async () => {
      const db = openDb(':memory:'); runMigrations(db); const core = createCore(db);
      const ff = makeFakeFetch();
      const task = core.createTask({ title: 'Racing review', spec: 'test', acceptanceCriteria: 'test' });
      core.updateStatus(task.key, 'queued', 'human'); core.claimNextTask();
      // Another process commits the transition right after whichever read the tick makes first.
      let race: (() => void) | null = null;
      const afterRead = <T>(value: T): T => { const commit = race; race = null; commit?.(); return value; };
      const racing: NotifierCore = { ...core,
        activitySince: (since, limit) => afterRead(core.activitySince(since, limit)),
        listTasks: (opts) => afterRead(core.listTasks(opts)),
      };
      const n = new Notifier(cfg(['in_review']), { core: racing, fetch: ff.fetch });
      await n.tick();
      race = () => { core.updateStatus(task.key, 'in_review', 'agent'); };
      await n.tick();
      await n.tick();
      await n.tick();
      expect(ff.calls).toHaveLength(1);
      expect(core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(1);
      db.close();
    });

    it('alerts a pr-review task created and moved into review between the tick\'s reads exactly once', async () => {
      const db = openDb(':memory:'); runMigrations(db); const core = createCore(db);
      const ff = makeFakeFetch();
      let race: (() => void) | null = null;
      const afterRead = <T>(value: T): T => { const commit = race; race = null; commit?.(); return value; };
      const racing: NotifierCore = { ...core,
        activitySince: (since, limit) => afterRead(core.activitySince(since, limit)),
        listTasks: (opts) => afterRead(core.listTasks(opts)),
      };
      const n = new Notifier(cfg(['in_review']), { core: racing, fetch: ff.fetch });
      await n.tick();
      race = () => {
        const pr = core.createTask({ title: 'Teammate PR', spec: 'review it', acceptanceCriteria: 'reviewed', kind: 'pr-review',
          links: [{ kind: 'branch', label: 'feature/teammate', url: 'https://github.com/o/r/tree/feature/teammate' }] });
        core.updateStatus(pr.key, 'in_review', 'human'); // the PR-review producer's create-then-review burst
      };
      await n.tick();
      await n.tick();
      await n.tick();
      expect(ff.calls).toHaveLength(1);
      db.close();
    });
  });

  it('recovers a receiver that fails twice across notifier restarts', async () => {
    const fc = makeDurableFakeCore();
    const calls: string[] = [];
    const fetch: NotifyFetch = async (url) => {
      calls.push(url);
      return calls.length < 3 ? { ok: false, status: 500 } : { ok: true, status: 200 };
    };
    const config = { ...cfg(['failed']), retryBaseMs: 0, retryMaxMs: 0, maxAttempts: 3 };
    await new Notifier(config, { core: fc.core, fetch }).tick();
    fc.push({ type: 'comment', body: fail({ reason: 'timeout' }) });
    await new Notifier(config, { core: fc.core, fetch }).tick();
    await new Notifier(config, { core: fc.core, fetch }).tick();
    await new Notifier(config, { core: fc.core, fetch }).tick();

    expect(calls).toEqual(['http://hook', 'http://hook', 'http://hook']);
    expect(fc.outbox[0]!.state).toBe('succeeded');
    expect(fc.outbox[0]!.attempts).toBe(3);
  });

  it('does not resend a destination that succeeded when another destination failed', async () => {
    const fc = makeDurableFakeCore();
    const calls: string[] = [];
    const fetch: NotifyFetch = async (url) => {
      calls.push(url);
      return url === 'http://bad' ? { ok: false, status: 500 } : { ok: true, status: 200 };
    };
    const config = { ...cfg(['failed'], ['http://good', 'http://bad']), retryBaseMs: 0, retryMaxMs: 0 };
    await new Notifier(config, { core: fc.core, fetch }).tick();
    fc.push({ type: 'comment', body: fail() });
    await new Notifier(config, { core: fc.core, fetch }).tick();
    await new Notifier(config, { core: fc.core, fetch }).tick();

    expect(calls).toEqual(['http://good', 'http://bad', 'http://bad']);
  });

  it('records a network timeout as a retryable outbox failure', async () => {
    const fc = makeDurableFakeCore();
    const warnings: string[] = [];
    const fetch: NotifyFetch = async () => new Promise(() => undefined);
    const config = { ...cfg(['failed']), timeoutMs: 1, retryBaseMs: 0, retryMaxMs: 0 };
    const n = new Notifier(config, {
      core: fc.core, fetch,
      console: { log: () => undefined, error: () => undefined, warn: (message) => warnings.push(message) },
    });
    await n.tick();
    fc.push({ type: 'comment', body: fail() });
    await n.tick();

    expect(fc.outbox[0]!.state).toBe('failed');
    expect(fc.outbox[0]!.lastError).toContain('timed out');
    expect(warnings[0]).toContain('retry at');
  });

  it('logs and records failed deliveries without the webhook secret', async () => {
    const fc = makeDurableFakeCore();
    const hook = 'https://hooks.example.test/services/T000/B000/secret-token';
    const warnings: string[] = [];
    let attempt = 0;
    const fetch: NotifyFetch = async (url) => {
      attempt += 1;
      if (attempt === 1) return { ok: false, status: 500 };
      throw new Error(`request to ${url} failed, reason: socket hang up`); // a client that echoes the URL
    };
    const n = new Notifier({ ...cfg(['failed'], [hook]), retryBaseMs: 0, retryMaxMs: 0, maxAttempts: 3 }, {
      core: fc.core, fetch,
      console: { log: () => undefined, error: () => undefined, warn: (message) => warnings.push(message) },
    });
    await n.tick();
    fc.push({ type: 'comment', body: fail() });
    await n.tick();
    await n.tick();

    expect(warnings).toHaveLength(2);
    for (const warning of warnings) {
      expect(warning).not.toContain('secret-token');
      expect(warning).not.toContain('/services/');
      expect(warning).toContain(`outbox #${fc.outbox[0]!.id}`);
      expect(warning).toContain('hooks.example.test');
    }
    expect(fc.outbox[0]!.lastError).toContain('socket hang up');
    expect(fc.outbox[0]!.lastError).not.toContain('secret-token');
  });

  it('serializes overlapping poll ticks', async () => {
    const fc = makeDurableFakeCore();
    let release!: () => void;
    let calls = 0;
    const fetch: NotifyFetch = async () => {
      calls += 1;
      await new Promise<void>((resolve) => { release = resolve; });
      return { ok: true, status: 200 };
    };
    const n = new Notifier({ ...cfg(['failed']), retryBaseMs: 0 }, { core: fc.core, fetch });
    await n.tick();
    fc.push({ type: 'comment', body: fail() });
    const first = n.tick();
    const second = n.tick();
    await vi.waitFor(() => expect(calls).toBe(1));
    expect(calls).toBe(1);
    release();
    await Promise.all([first, second]);
    expect(fc.outbox[0]!.state).toBe('succeeded');
  });
});

describe('notifierConfigFromEnv', () => {
  it('returns null when no webhooks are set', () => {
    expect(notifierConfigFromEnv({})).toBeNull();
    expect(notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: '  ,  ' })).toBeNull();
  });

  it('parses comma-separated webhooks and defaults the event set', () => {
    const c = notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: 'http://a, http://b' })!;
    expect(c.webhooks).toEqual(['http://a', 'http://b']);
    expect([...c.events].sort()).toEqual(['blocked', 'delivery_stalled', 'in_review', 'quota', 'setup_needed', 'skip_listed', 'supervisor_down']);
    expect(c.pollMs).toBe(15000);
  });

  it('honors an explicit event list and poll interval, dropping unknown events', () => {
    const c = notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: 'http://a', AF_NOTIFY_EVENTS: 'failed, bogus, queue_empty', AF_NOTIFY_POLL_SEC: '30' })!;
    expect([...c.events].sort()).toEqual(['failed', 'queue_empty']);
    expect(c.pollMs).toBe(30000);
  });

  it('drops malformed or non-http webhook entries with a warning that does not echo the entry', () => {
    const warn = vi.fn();
    const c = notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: 'hooks.example/secret-token, ftp://files/x, http://127.0.0.1:9/ok' }, { warn })!;
    expect(c.webhooks).toEqual(['http://127.0.0.1:9/ok']);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('secret-token');
  });

  it('returns null when every webhook entry is invalid', () => {
    expect(notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: 'not a url' }, { warn: () => {} })).toBeNull();
  });

  it('keeps delivering to valid webhooks when another configured entry is malformed', async () => {
    const db = openDb(':memory:'); runMigrations(db);
    const core = createCore(db);
    const fc = makeFakeCore(); const ff = makeFakeFetch();
    const c = notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: 'not a url, http://hook', AF_NOTIFY_EVENTS: 'failed' }, { warn: () => {} })!;
    const n = new Notifier(c, { core: { ...core, activitySince: fc.core.activitySince, latestActivityId: fc.core.latestActivityId }, fetch: ff.fetch });
    await n.tick();
    fc.push({ body: fail() });
    await n.tick();
    expect(ff.calls.map((call) => call.url)).toEqual(['http://hook']);
    expect(core.getKv('notify_cursor')).toBe('1');
    db.close();
  });
});

describe('Notifier — board deep links', () => {
  const withBoard = (events: NotifyEvent[], boardUrl: string) => ({ ...cfg(events), boardUrl });

  it('ends the in_review message with the task deep link when the board URL is configured', async () => {
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const n = new Notifier(withBoard(['in_review'], 'http://board:8787'), { core: fc.core, fetch: ff.fetch });
    await n.tick();
    fc.push({ type: 'status_change', toStatus: 'in_review', taskKey: 'AF-12', taskTitle: 'Ship it' });
    await n.tick();
    expect(ff.calls[0]!.text.endsWith('http://board:8787/#task=AF-12')).toBe(true);
  });

  it('links failed and skip_listed messages too, without doubling a trailing slash', async () => {
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const n = new Notifier(withBoard(['failed', 'skip_listed'], 'http://board:8787/'), { core: fc.core, fetch: ff.fetch });
    await n.tick();
    fc.push({ type: 'comment', taskKey: 'AF-12', body: fail({ reason: 'timeout', attempt: 1, maxAttempts: 2 }) });
    fc.push({ type: 'comment', taskKey: 'AF-12', body: fail({ reason: 'max_attempts', attempt: 2, maxAttempts: 2 }) });
    await n.tick();
    expect(ff.calls).toHaveLength(2);
    for (const c of ff.calls) expect(c.text.endsWith('http://board:8787/#task=AF-12')).toBe(true);
  });

  it('leaves the message unchanged without a board URL', async () => {
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const n = new Notifier(cfg(['in_review']), { core: fc.core, fetch: ff.fetch });
    await n.tick();
    fc.push({ type: 'status_change', toStatus: 'in_review', taskKey: 'AF-12', taskTitle: 'Ship it' });
    await n.tick();
    expect(ff.calls[0]!.text).toBe(':eyes: *AF-12* needs review — Ship it _(default)_');
  });

  it('reads AF_NOTIFY_BOARD_URL from env', () => {
    expect(notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: 'http://a', AF_NOTIFY_BOARD_URL: ' http://board:8787 ' })!.boardUrl).toBe('http://board:8787');
    expect(notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: 'http://a' })!.boardUrl).toBeUndefined();
  });

  it('does not append conflicting double links or exceed 16384 chars when AF_NOTIFY_BOARD_URL is set', async () => {
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const envCfg = notifierConfigFromEnv({
      AF_NOTIFY_WEBHOOKS: 'http://hook',
      AF_NOTIFY_EVENTS: 'failed',
      AF_NOTIFY_BOARD_URL: 'http://board:8787',
    })!;
    const n = new Notifier(envCfg, { core: fc.core, fetch: ff.fetch });
    await n.tick();
    fc.push({ type: 'comment', taskKey: 'AF-12', body: fail({ reason: 'timeout', detail: 'x'.repeat(20000), attempt: 1, maxAttempts: 3 }) });
    await n.tick();
    expect(ff.calls).toHaveLength(1);
    const text = ff.calls[0]!.text;
    expect(text.length).toBeLessThanOrEqual(16384);
    expect(text.endsWith('http://board:8787/#task=AF-12')).toBe(true);
    expect(text).not.toContain('?task=AF-12');
  });

  it('cancels/drains response body in deliverOutbox so connections are never leaked', async () => {
    const fc = makeDurableFakeCore();
    let cancelled = 0;
    const fetch: NotifyFetch = async () => ({
      ok: true,
      status: 200,
      body: { cancel: () => { cancelled += 1; return Promise.resolve(); } },
    });
    const n = new Notifier(cfg(['failed']), { core: fc.core, fetch });
    await n.tick();
    fc.push({ body: fail({ reason: 'timeout', attempt: 1, maxAttempts: 3 }) });
    await n.tick();
    expect(cancelled).toBe(1);
  });

  it('does not raise setup_needed or skip_listed for a task parked in backlog', async () => {
    const fc = makeDurableFakeCore();
    const ff = makeFakeFetch();
    fc.setTasks([
      {
        key: 'AF-10', title: 'Parked skip-listed', status: 'backlog', stage: 'implementation',
        failure: { reason: 'timeout', detail: 'timed out', source: 'dispatcher', attempt: 3, maxAttempts: 3, skipListed: true, at: '2026-09-14T17:00:00.000Z' },
        updatedAt: '2026-09-14T17:00:00.000Z',
      },
      {
        key: 'AF-11', title: 'Parked setup', status: 'backlog', stage: 'implementation',
        failure: { reason: 'spawn_failed', detail: 'missing CLI', source: 'dispatcher', attempt: 1, maxAttempts: 3, skipListed: false, at: '2026-09-14T17:00:00.000Z' },
        updatedAt: '2026-09-14T17:00:00.000Z',
      },
    ]);
    const n = new Notifier(cfg(['skip_listed', 'setup_needed']), { core: fc.core, fetch: ff.fetch });
    await n.tick();
    expect(ff.calls).toHaveLength(0);
  });

  it('does not send a failed retry notification for a task already parked in backlog', async () => {
    const fc = makeDurableFakeCore();
    const ff = makeFakeFetch();
    fc.setTasks([{ key: 'AF-10', title: 'Parked after timeout', status: 'backlog', stage: 'implementation', updatedAt: '2026-09-14T17:00:00.000Z' }]);
    const n = new Notifier(cfg(['failed']), { core: fc.core, fetch: ff.fetch });
    await n.tick();
    fc.push({ taskKey: 'AF-10', body: fail({ reason: 'timeout', attempt: 1, maxAttempts: 3 }) });
    await n.tick();
    expect(ff.calls).toHaveLength(0);
  });
});
