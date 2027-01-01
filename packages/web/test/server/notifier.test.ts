import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALL_NOTIFY_EVENTS, Notifier, notifierConfigFromEnv, type NotifierCore, type NotifyFetch, type NotifyEvent } from '../../server/notifier.js';
import { publishReview } from './helpers/publishReview.js';
import { buildFailureComment, formatBlockNote, formatReviewRevision, needsYou, openDb, runMigrations, createCore, recordSupervisorHeartbeat } from '@agentfactory/core';
import type { ActivityFeedRow, AiReviewSummary, CaptureNotificationsInput, DeliverySummary, FailureSummary, NotificationOutboxEntry, SupervisorView, Task } from '@agentfactory/core';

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
    expect(ff.calls[0]!.text).toBe('AF-2 is ready for review.');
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
    expect(ff.calls[0]!.text).toBe('AF-1: an attempt failed.');
    expect(ff.calls[1]!.text).toBe('AF-1 has no attempts left.');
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
    expect(ff.calls[0]!.text).toBe('AF-1 has no attempts left.');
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
    expect(ff.calls[0]!.text).toBe('A service is down: dispatcher.');

    fc.setSupervisors([{ name: 'dispatcher', kind: 'dispatcher', healthy: true, staleSeconds: 1 }]);
    await n.tick();
    expect(ff.calls).toHaveLength(2);
    expect(ff.calls[1]!.text).toBe('A service recovered: dispatcher.');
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
    expect(ff.calls[0]!.text).toBe('The queue is empty.');
  });
});

describe('Notifier — durable delivery', () => {
  it('bounds oversized activity while preserving deep links and existing retries', async () => {
    const db = openDb(':memory:'); runMigrations(db);
    const core = createCore(db);
    const fc = makeFakeCore();
    const ff = makeFakeFetch();
    const n = new Notifier({ ...cfg(['failed']), appUrl: 'http://board' }, { core: { ...core,
      notificationSnapshot: undefined,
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
    expect(ff.calls[1]!.text).toBe('AF-1: an attempt failed. — <http://board/?task=AF-1|open task>');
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
    expect(ff.calls.map(c => c.text).sort()).toEqual([
      'AF-1 waits for an answer.',
      'AF-2 needs a repair of the set-up.',
      'AF-3 has no attempts left.',
      'AF-4: delivery is stuck.',
    ]);
  });

  it('alerts on document findings immediately and clears attention after stage advancement', async () => {
    const db = openDb(':memory:'); runMigrations(db); const core = createCore(db);
    const fc = makeFakeCore(); const ff = makeFakeFetch();
    const task = { key: 'AF-1', workspace: 'default', title: 'Plan', status: 'in_review' as const,
      stage: 'plan' as const, updatedAt: new Date().toISOString(),
      aiReview: { verdict: 'findings' as const, findings: 1, reviewer: 'test', items: [] } };
    fc.setTasks([task]);
    const n = new Notifier(cfg(['in_review']), { core: { ...core, notificationSnapshot: undefined, listTasks: fc.core.listTasks }, fetch: ff.fetch });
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
      const mixed: NotifierCore = { ...core, notificationSnapshot: undefined, activitySince: fc.core.activitySince, latestActivityId: fc.core.latestActivityId, listTasks: fc.core.listTasks };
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
        notificationSnapshot: (opts) => afterRead(core.notificationSnapshot(opts)),
        activitySince: (since, limit) => afterRead(core.activitySince(since, limit)),
        listTasks: (opts) => afterRead(core.listTasks(opts)),
      };
      const n = new Notifier(cfg(['in_review']), { core: racing, fetch: ff.fetch });
      await n.tick();
      race = () => {
        core.updateStatus(task.key, 'in_review', 'agent');
        publishReview(core, task.key, 'ai-review/v1 — clean\n\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```');
      };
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
        notificationSnapshot: (opts) => afterRead(core.notificationSnapshot(opts)),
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

describe('redirects', () => {
  it('sends no message on to the address a webhook redirects to, and tries again', async () => {
    const moved: string[] = [];
    const other = createServer((req, res) => { moved.push(req.url ?? ''); res.end(); });
    const hook = createServer((_req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/elsewhere` }); res.end(); });
    for (const s of [other, hook]) await new Promise<void>((resolve) => { s.listen(0, '127.0.0.1', resolve); });
    try {
      const fc = makeDurableFakeCore();
      const url = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`;
      const n = new Notifier({ ...cfg(['failed']), webhooks: [url] }, { core: fc.core, fetch: (u, init) => fetch(u, init), console: { log: () => {}, warn: () => {}, error: () => {} } });
      await n.tick();
      fc.push({ type: 'comment', body: fail() });
      await n.tick();
      expect(moved).toEqual([]);
      expect(fc.outbox[0]).toMatchObject({ state: 'failed', lastError: 'webhook returned 307' });
    } finally {
      for (const s of [other, hook]) await new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections(); });
    }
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
    const n = new Notifier(c, { core: { ...core, notificationSnapshot: undefined, activitySince: fc.core.activitySince, latestActivityId: fc.core.latestActivityId }, fetch: ff.fetch });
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
    expect(ff.calls[0]!.text).toBe('AF-12 is ready for review.');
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

describe('Notifier — short texts without names, links, review wait, setup rules and retries', () => {
  const aiReviewComment = (verdict: 'clean' | 'findings', rev?: { submissionId: number; headSha: string | null }) => {
    const body = `ai-review/v1 — ${verdict}\n\n\`\`\`json\n${JSON.stringify({
      reviewer: 'codex',
      verdict,
      findings: verdict === 'findings' ? [{ severity: 'error', title: 'Contoso secret issue', file: 'contoso.ts', line: 1 }] : [],
    })}\n\`\`\``;
    return rev ? `${body}\n\n${formatReviewRevision(rev)}` : body;
  };

  it('keeps customer, workspace, computer, pool and error names out of every event in ALL_NOTIFY_EVENTS (durable and old paths)', async () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    core.createWorkspace({ name: 'contoso', repoPath: '/repos/contoso' });
    const base = Date.UTC(2027, 0, 1, 10, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    try {
      const bodies: string[] = [];
      const seenEvents = new Set<NotifyEvent>();
      const fetch: NotifyFetch = async (_url, init) => {
        bodies.push(init.body);
        return { ok: true, status: 200 };
      };
      const n = new Notifier(
        { webhooks: ['http://127.0.0.1:9/hook'], events: new Set(ALL_NOTIFY_EVENTS), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0 },
        { core, fetch, console: { log() {}, warn() {}, error() {} } },
      );
      await n.tick(); // init cursor

      const mk = (suffix: string) => core.createTask({
        title: `Contoso ${suffix}`, spec: `Spec for Contoso ${suffix}`, acceptanceCriteria: 'Contoso passes', workspace: 'contoso',
      });

      // 1. queue_empty (already no queued tasks on tick above -> recorded below)
      // 2. in_review
      const tReview = mk('review');
      core.updateStatus(tReview.key, 'queued', 'human'); core.claimNextTask({ workspace: 'contoso', taskKey: tReview.key });
      core.updateStatus(tReview.key, 'in_review', 'agent');
      publishReview(core, tReview.key, aiReviewComment('clean'));

      // 3. blocked
      const tBlocked = mk('blocked');
      core.updateStatus(tBlocked.key, 'queued', 'human'); core.claimNextTask({ workspace: 'contoso', taskKey: tBlocked.key });
      core.updateStatus(tBlocked.key, 'blocked', 'agent', null, formatBlockNote('Contoso blocker', {
        question: 'Which Contoso tenant?',
        options: [{ id: 'a', label: 'Contoso A' }, { id: 'b', label: 'Contoso B' }],
        recommended: 'a',
      }));

      // 4. setup_needed
      const tSetup = mk('setup');
      core.updateStatus(tSetup.key, 'queued', 'human');
      core.addComment(tSetup.key, {
        actor: 'agent',
        body: buildFailureComment({ reason: 'crashed', detail: 'could not start codex: ENOENT (Contoso)', source: 'dispatcher', attempt: 2, maxAttempts: 2 }),
      });

      // 5. skip_listed
      const tSkip = mk('skip');
      core.updateStatus(tSkip.key, 'queued', 'human');
      core.addComment(tSkip.key, {
        actor: 'agent',
        body: buildFailureComment({ reason: 'max_attempts', detail: 'Contoso timed out', source: 'dispatcher', attempt: 2, maxAttempts: 2 }),
      });

      // 6. failed (transient)
      const tFail = mk('fail');
      core.updateStatus(tFail.key, 'queued', 'human');
      core.addComment(tFail.key, {
        actor: 'agent',
        body: buildFailureComment({ reason: 'crashed', detail: 'Contoso crashed on attempt 1', source: 'dispatcher', attempt: 1, maxAttempts: 3 }),
      });

      // 7. delivery_wait
      const tDelWait = mk('delivery-wait');
      core.updateStatus(tDelWait.key, 'queued', 'human'); core.claimNextTask({ workspace: 'contoso', taskKey: tDelWait.key });
      core.updateStatus(tDelWait.key, 'in_review', 'agent');
      core.updateStatus(tDelWait.key, 'delivering', 'human');
      core.beginDelivery(tDelWait.key, { provider: 'github', branch: 'feature/contoso-wait' });

      // 8. delivery_stalled
      const tDelStall = mk('delivery-stalled');
      core.updateStatus(tDelStall.key, 'queued', 'human'); core.claimNextTask({ workspace: 'contoso', taskKey: tDelStall.key });
      core.updateStatus(tDelStall.key, 'in_review', 'agent');
      core.updateStatus(tDelStall.key, 'delivering', 'human');
      core.beginDelivery(tDelStall.key, { provider: 'github', branch: 'feature/contoso-stall' });
      core.recordDeliveryCheck(tDelStall.key, { prUrl: 'https://github.com/contoso/repo/pull/1', prId: '1', prState: 'open', checksState: 'failing', failing: [{ name: 'contoso-ci', url: null }] });

      // 9. supervisor_down (known kind + unknown kind, both with contoso in name)
      const stale = new Date(base - 10 * 60_000).toISOString();
      recordSupervisorHeartbeat(db, { name: 'contoso-watcher', kind: 'watcher', workspaces: ['contoso'], inFlight: 0, capacity: 1, pollSeconds: 15 }, () => stale);

      // 10. quota: limit, refusal, sign-in ends, sign-in ended (on contoso-pc, pool contoso)
      core.setEngineSettings({ codex: { enabled: false } });
      const t1 = core.beginQuotaRead('contoso-pc')!;
      core.recordQuotaRead({
        host: 'contoso-pc', engine: t1.engine, ticket: t1.ticket,
        loginExpiresAt: new Date(base + 2 * 24 * 60 * 60_000).toISOString(),
        result: { allowed: false, windows: [{ pool: 'contoso', minutes: 10080, usedPercent: 85, resetsAt: '2027-01-08T08:00:00.000Z' }] },
      });

      await n.tick();

      // Also bring out sign-in ended
      vi.setSystemTime(base + 3 * 24 * 60 * 60_000);
      await n.tick();

      // Also clear queued tasks so queue_empty definitely fires in this round if it hadn't
      for (const q of core.listTasks({ status: 'queued' })) core.updateStatus(q.key, 'cancelled', 'human');
      await n.tick();

      for (const o of core.listAttentionOccurrences()) seenEvents.add(o.eventType);
      expect([...seenEvents].sort()).toEqual([...ALL_NOTIFY_EVENTS].sort());
      // All 3 quota forms (limit, refusal, sign-in ends & ended) must have been sent
      const texts = bodies.map((b) => (JSON.parse(b) as { text: string }).text);
      expect(texts.some((t) => /Claude quota: 85% of the 7-day limit used/.test(t))).toBe(true);
      expect(texts.some((t) => t === 'Claude refuses included use.')).toBe(true);
      expect(texts.some((t) => /Claude: the sign-in ends on /.test(t))).toBe(true);
      expect(texts.some((t) => /Claude: the sign-in has ended \(/.test(t))).toBe(true);
      expect(texts).toContain('A service is down: watcher.');
      expect(texts).toContain('The queue is empty.');

      // Also verify unknown supervisor kind, unknown engine, and bogus resetsAt never leak contoso
      const fake = makeFakeCore();
      const fakeTexts: string[] = [];
      const fakeCore: NotifierCore = {
        ...fake.core,
        getQuota: () => ({
          alertAt: [80, 95], engines: ['claude'], waits: [], fallbacks: {},
          entries: [{
            host: 'contoso-pc', engine: 'contoso-engine' as never, state: 'ok', allowed: false,
            loginExpiresAt: new Date(base + 3 * 24 * 60 * 60_000).toISOString(),
            windows: [{ pool: 'contoso', minutes: 10080, usedPercent: 90, resetsAt: 'contoso-not-a-date' }],
            readAt: new Date(base).toISOString(), freshUntil: new Date(base + 30 * 60_000).toISOString(), error: null,
          }],
        }),
      };
      // durable fake core for unknown kind + unknown engine quota
      const dfc = makeDurableFakeCore();
      dfc.setSupervisors([{ name: 'contoso-sup', kind: 'contoso-kind' as never, healthy: false, staleSeconds: 99 }]);
      await new Notifier(cfg(['supervisor_down', 'quota']), {
        core: { ...dfc.core, getQuota: fakeCore.getQuota },
        fetch: async (_u, init) => { bodies.push(init.body); fakeTexts.push((JSON.parse(init.body) as { text: string }).text); return { ok: true, status: 200 }; },
      }).tick();
      expect(fakeTexts).toContain('A service is down.');
      expect(fakeTexts).toContain('An engine refuses included use.');
      expect(fakeTexts).toContain('Quota: 90% of the 7-day limit used.');
      expect(fakeTexts.some((t) => /^The sign-in (?:ends on|has ended)/.test(t))).toBe(true);

      // Old path (no outbox): processActivity + processState
      const oldFc = makeFakeCore();
      const oldNotifier = new Notifier(cfg(['in_review', 'failed', 'skip_listed', 'supervisor_down', 'queue_empty']), {
        core: oldFc.core,
        fetch: async (_u, init) => { bodies.push(init.body); return { ok: true, status: 200 }; },
      });
      await oldNotifier.tick();
      oldFc.push({ type: 'status_change', toStatus: 'in_review', taskKey: 'AF-99', taskTitle: 'Contoso old', workspace: 'contoso' });
      oldFc.push({ type: 'comment', taskKey: 'AF-99', taskTitle: 'Contoso old', workspace: 'contoso', body: buildFailureComment({ reason: 'crashed', detail: 'Contoso detail', source: 'dispatcher', attempt: 1, maxAttempts: 2 }) });
      oldFc.push({ type: 'comment', taskKey: 'AF-99', taskTitle: 'Contoso old', workspace: 'contoso', body: buildFailureComment({ reason: 'max_attempts', detail: 'Contoso detail', source: 'dispatcher', attempt: 2, maxAttempts: 2 }) });
      oldFc.setSupervisors([
        { name: 'contoso-watcher', kind: 'watcher', healthy: false, staleSeconds: 120 },
        { name: 'contoso-other', kind: 'contoso-kind' as never, healthy: false, staleSeconds: 120 },
      ]);
      oldFc.setTasks([]);
      await oldNotifier.tick();
      oldFc.setSupervisors([
        { name: 'contoso-watcher', kind: 'watcher', healthy: true, staleSeconds: 0 },
        { name: 'contoso-other', kind: 'contoso-kind' as never, healthy: true, staleSeconds: 0 },
      ]);
      await oldNotifier.tick();

      expect(bodies.length).toBeGreaterThan(15);
      for (const body of bodies) {
        expect(body).not.toMatch(/contoso/i);
      }
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('omits task links by default and adds them only when AF_NOTIFY_BOARD_URL or AF_APP_URL is set', async () => {
    const def = notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: 'http://127.0.0.1:9/hook', PORT: '8787' })!;
    expect(def.boardUrl).toBeUndefined();
    expect(def.appUrl).toBeUndefined();

    const run = async (env: Record<string, string>) => {
      const fc = makeFakeCore(); const ff = makeFakeFetch();
      const n = new Notifier(notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: 'http://127.0.0.1:9/hook', AF_NOTIFY_EVENTS: 'in_review', PORT: '8787', ...env })!, { core: fc.core, fetch: ff.fetch });
      await n.tick();
      fc.push({ type: 'status_change', toStatus: 'in_review', taskKey: 'AF-12', taskTitle: 'Contoso' });
      await n.tick();
      return ff.calls[0]!.text;
    };

    expect(await run({})).toBe('AF-12 is ready for review.');
    expect(await run({ AF_NOTIFY_BOARD_URL: 'http://board.local:8787' })).toBe('AF-12 is ready for review. http://board.local:8787/#task=AF-12');
    expect(await run({ AF_APP_URL: 'http://app.local:8787' })).toBe('AF-12 is ready for review. — <http://app.local:8787/?task=AF-12|open task>');
  });

  it('waits for AI review on implementation, handles second round, stale replacement, wait timeout and pr-review', async () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    const base = Date.UTC(2027, 0, 1, 10, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    try {
      const ff = makeFakeFetch();
      const n = new Notifier({ webhooks: ['http://127.0.0.1:9/hook'], events: new Set<NotifyEvent>(['in_review']), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0 }, { core, fetch: ff.fetch });
      await n.tick();

      // Implementation handed in -> nothing
      const task = core.createTask({ title: 'Impl', spec: 's', acceptanceCriteria: 'a' });
      core.updateStatus(task.key, 'queued', 'human');
      const claim1 = core.claimNextTask()!;
      const HEAD_1 = '1'.repeat(40);
      const HEAD_2 = '2'.repeat(40);
      core.submitResult(task.key, { summary: 'round 1', executionId: claim1.executionId, revision: { headSha: HEAD_1, source: 'origin' } });
      await n.tick();
      expect(ff.calls).toHaveLength(0);
      expect(needsYou(core.listTasks(), Date.now())).toEqual([]);

      // AI review arrives -> one message
      const sub1 = core.getTask(task.key).submission!;
      core.addComment(task.key, { actor: 'agent', body: aiReviewComment('clean', { submissionId: sub1.id, headSha: HEAD_1 }) });
      await n.tick();
      expect(ff.calls).toHaveLength(1);
      expect(ff.calls[0]!.text).toBe(`${task.key} is ready for review.`);

      // Review goes stale (branch moved) -> inactive (as needsYou), then replaced (branch matches again / new review) -> alerts again
      core.observeRevision(task.key, { submissionId: sub1.id, headSha: HEAD_2, source: 'git' });
      expect(core.getTask(task.key).aiReview?.binding).toBe('stale');
      expect(needsYou(core.listTasks(), Date.now())).toEqual([]);
      await n.tick();
      expect(ff.calls).toHaveLength(1);
      expect(core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(0);

      // Replacing the stale review (after the submitted head is restored or a fresh submission is reviewed) alerts again as needsYou() does
      core.observeRevision(task.key, { submissionId: sub1.id, headSha: HEAD_1, source: 'git' });
      core.addComment(task.key, { actor: 'agent', body: aiReviewComment('clean', { submissionId: sub1.id, headSha: HEAD_1 }) });
      expect(needsYou(core.listTasks(), Date.now()).map((x) => `${x.task.key}:${x.kind}`)).toEqual([`${task.key}:review`]);
      await n.tick();
      expect(ff.calls).toHaveLength(2);

      // Second round without a new review -> nothing
      core.reviewRequestChanges(task.key, { feedback: 'please adjust' });
      const claim2 = core.claimNextTask()!;
      core.submitResult(task.key, { summary: 'round 2', executionId: claim2.executionId, revision: { headSha: '3'.repeat(40), source: 'origin' } });
      await n.tick();
      expect(ff.calls).toHaveLength(2);

      // Without a review: nothing before waiting time (29m), one after it (30m)
      vi.setSystemTime(Date.now() + 29 * 60_000);
      await n.tick();
      expect(ff.calls).toHaveLength(2);
      vi.setSystemTime(Date.now() + 1 * 60_000);
      await n.tick();
      expect(ff.calls).toHaveLength(3);

      // pr-review task alerts at once
      const pr = core.createTask({
        title: 'PR review', spec: 's', acceptanceCriteria: 'a', kind: 'pr-review',
        links: [{ kind: 'branch', label: 'feature/x', url: 'https://github.com/o/r/tree/feature/x' }],
      });
      core.updateStatus(pr.key, 'in_review', 'human');
      await n.tick();
      expect(ff.calls).toHaveLength(4);
      expect(ff.calls[3]!.text).toBe(`${pr.key} is ready for review.`);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('uses one consistent snapshot across two SQLite connections for same-timestamp resubmits, cancelled retries, and multi-page activity growth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-notifier-snap-'));
    const dbPath = join(dir, 'board.db');
    const db1 = openDb(dbPath);
    runMigrations(db1);
    const db2 = openDb(dbPath);
    const base = Date.UTC(2027, 0, 1, 10, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    try {
      const core1 = createCore(db1);
      const core2 = createCore(db2);
      const quiet = { log() {}, warn() {}, error() {} };

      // (a) Resubmitted on db2 between snapshot and activity read with the EXACT SAME timestamp, without AI review -> no false message, then 1 when review arrives
      let betweenReads: (() => void) | null = null;
      const hooked: NotifierCore = {
        ...core1,
        notificationSnapshot: (opts) => {
          const snap = core1.notificationSnapshot(opts);
          const fn = betweenReads; betweenReads = null; fn?.();
          return snap;
        },
        listTasks: (opts) => {
          const res = core1.listTasks(opts);
          const fn = betweenReads; betweenReads = null; fn?.();
          return res;
        },
      };
      const ff = makeFakeFetch();
      const n = new Notifier(
        { webhooks: ['http://127.0.0.1:9/hook'], events: new Set<NotifyEvent>(['in_review']), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0 },
        { core: hooked, fetch: ff.fetch, console: quiet },
      );
      await n.tick();

      const task = core1.createTask({ title: 'Same-ms resubmit', spec: 's', acceptanceCriteria: 'a' });
      core1.updateStatus(task.key, 'queued', 'human');
      const c1 = core1.claimNextTask()!;
      core1.submitResult(task.key, { summary: 'r1', executionId: c1.executionId, revision: { headSha: 'a'.repeat(40), source: 'origin' } });
      core1.addComment(task.key, { actor: 'agent', body: aiReviewComment('clean', { submissionId: core1.getTask(task.key).submission!.id, headSha: 'a'.repeat(40) }) });
      await n.tick();
      expect(ff.calls).toHaveLength(1);

      // Clock does NOT advance: same-millisecond resubmit on db2 between snapshot and activity read
      betweenReads = () => {
        core2.reviewRequestChanges(task.key, { feedback: 'round 2' });
        const c2 = core2.claimNextTask()!;
        core2.submitResult(task.key, { summary: 'r2', executionId: c2.executionId, revision: { headSha: 'b'.repeat(40), source: 'origin' } });
      };
      await n.tick();
      expect(ff.calls).toHaveLength(1); // snapshot predates db2's writes: no false message
      await n.tick();
      expect(ff.calls).toHaveLength(1); // next round sees the resubmission without AI review and closes old episode
      expect(core1.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(0);

      core2.addComment(task.key, { actor: 'agent', body: aiReviewComment('clean', { submissionId: core2.getTask(task.key).submission!.id, headSha: 'b'.repeat(40) }) });
      await n.tick();
      expect(ff.calls).toHaveLength(2); // one message once the AI review arrives

      // (b) Task is cancelled on db2 while a message waits for its next attempt -> not sent after the next round
      let failDelivery = true;
      const delivered: string[] = [];
      const nCancel = new Notifier(
        { webhooks: ['http://127.0.0.1:9/cancel'], events: new Set<NotifyEvent>(['blocked']), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0 },
        {
          core: hooked, console: quiet,
          fetch: async (_u, init) => {
            if (failDelivery) return { ok: false, status: 500 };
            delivered.push((JSON.parse(init.body) as { text: string }).text);
            return { ok: true, status: 200 };
          },
        },
      );
      const tCancel = core1.createTask({ title: 'Cancel while retrying', spec: 's', acceptanceCriteria: 'a' });
      core1.updateStatus(tCancel.key, 'queued', 'human'); core1.claimNextTask({ taskKey: tCancel.key });
      core1.updateStatus(tCancel.key, 'blocked', 'agent', null, 'need choice');
      await nCancel.tick(); // attempt 1 fails -> waiting for retry
      expect(delivered).toEqual([]);
      expect(core1.listOpenAttention({ taskKey: tCancel.key }).occurrences).toHaveLength(1);

      // Cancel on db2 while message waits for retry, and receiver recovers
      core2.updateStatus(tCancel.key, 'cancelled', 'human');
      failDelivery = false;
      await nCancel.tick();
      expect(delivered).toEqual([]);
      expect(core1.listOpenAttention({ taskKey: tCancel.key }).occurrences).toHaveLength(0);

      // (c) More than 200 rows, plus new rows arriving on db2 while pages are read -> nothing lost, nothing double
      const failedSent: string[] = [];
      let pageHook: (() => void) | null = null;
      const pagedCore: NotifierCore = {
        ...core1,
        activitySince: (since, limit) => {
          const rows = core1.activitySince(since, limit);
          const fn = pageHook; pageHook = null; fn?.();
          return rows;
        },
      };
      const nPages = new Notifier(
        { webhooks: ['http://127.0.0.1:9/pages'], events: new Set<NotifyEvent>(['failed']), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0 },
        {
          core: pagedCore, console: quiet,
          fetch: async (_u, init) => { failedSent.push((JSON.parse(init.body) as { text: string }).text); return { ok: true, status: 200 }; },
        },
      );
      await nPages.tick(); // advance cursor

      const tBusy = core1.createTask({ title: 'Busy task', spec: 's', acceptanceCriteria: 'a' });
      core1.updateStatus(tBusy.key, 'queued', 'human');
      core1.addComment(tBusy.key, { actor: 'agent', body: buildFailureComment({ reason: 'timeout', detail: 'fail 1', source: 'dispatcher', attempt: 1, maxAttempts: 5 }) });
      for (let i = 0; i < 210; i++) core1.addComment(tBusy.key, { actor: 'agent', body: `noise ${i}` });
      core1.addComment(tBusy.key, { actor: 'agent', body: buildFailureComment({ reason: 'timeout', detail: 'fail 2', source: 'dispatcher', attempt: 2, maxAttempts: 5 }) });

      // While page 1 is read, db2 writes more comments + a 3rd failure beyond the snapshot high-water mark
      pageHook = () => {
        for (let i = 0; i < 5; i++) core2.addComment(tBusy.key, { actor: 'agent', body: `late noise ${i}` });
        core2.addComment(tBusy.key, { actor: 'agent', body: buildFailureComment({ reason: 'timeout', detail: 'fail 3', source: 'dispatcher', attempt: 3, maxAttempts: 5 }) });
      };
      await nPages.tick();
      expect(failedSent).toHaveLength(2); // only fail 1 and fail 2 from the snapshot

      await nPages.tick();
      expect(failedSent).toHaveLength(3); // fail 3 arrives cleanly on the next round

      await nPages.tick();
      expect(failedSent).toHaveLength(3); // nothing doubled
    } finally {
      vi.useRealTimers();
      db2.close();
      db1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('judges each failure comment by itself: one ENOENT gives setup only, while timeout after or before ENOENT still gives failed', async () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    try {
      const ff = makeFakeFetch();
      const n = new Notifier(
        { webhooks: ['http://127.0.0.1:9/hook'], events: new Set<NotifyEvent>(['failed', 'setup_needed']), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0 },
        { core, fetch: ff.fetch, console: { log() {}, warn() {}, error() {} } },
      );
      await n.tick();

      const t1 = core.createTask({ title: 'ENOENT then timeout', spec: 's', acceptanceCriteria: 'a' });
      core.updateStatus(t1.key, 'queued', 'human');
      core.addComment(t1.key, { actor: 'agent', body: buildFailureComment({ reason: 'crashed', detail: 'could not start codex: ENOENT', source: 'dispatcher', attempt: 1, maxAttempts: 3 }) });
      await n.tick();
      expect(ff.calls.map((c) => c.text)).toEqual([`${t1.key} needs a repair of the set-up.`]);

      // Timeout after ENOENT gives its failed message
      core.addComment(t1.key, { actor: 'agent', body: buildFailureComment({ reason: 'timeout', detail: 'timed out', source: 'dispatcher', attempt: 2, maxAttempts: 3 }) });
      await n.tick();
      expect(ff.calls.map((c) => c.text)).toEqual([
        `${t1.key} needs a repair of the set-up.`,
        `${t1.key}: an attempt failed.`,
      ]);

      // Timeout followed by ENOENT in the same round: timeout still gives failed, ENOENT gives setup_needed only
      const t2 = core.createTask({ title: 'Timeout then ENOENT', spec: 's', acceptanceCriteria: 'a' });
      core.updateStatus(t2.key, 'queued', 'human');
      core.addComment(t2.key, { actor: 'agent', body: buildFailureComment({ reason: 'timeout', detail: 'timed out', source: 'dispatcher', attempt: 1, maxAttempts: 3 }) });
      core.addComment(t2.key, { actor: 'agent', body: buildFailureComment({ reason: 'crashed', detail: 'could not start codex: ENOENT', source: 'dispatcher', attempt: 2, maxAttempts: 3 }) });
      await n.tick();
      expect(ff.calls.slice(2).map((c) => c.text).sort()).toEqual([
        `${t2.key} needs a repair of the set-up.`,
        `${t2.key}: an attempt failed.`,
      ]);
    } finally {
      db.close();
    }
  });

  it('starts a new setup_needed and skip_listed episode on restart/v1, while a second failure without restart stays quiet', async () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    try {
      const ff = makeFakeFetch();
      const n = new Notifier(
        { webhooks: ['http://127.0.0.1:9/hook'], events: new Set<NotifyEvent>(['setup_needed', 'skip_listed']), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0 },
        { core, fetch: ff.fetch, console: { log() {}, warn() {}, error() {} } },
      );
      await n.tick();

      // setup_needed: ENOENT -> acknowledged -> second ENOENT without restart (quiet) -> restart + ENOENT before next tick (new alert)
      const tSetup = core.createTask({ title: 'Restart setup', spec: 's', acceptanceCriteria: 'a' });
      core.updateStatus(tSetup.key, 'queued', 'human');
      core.addComment(tSetup.key, { actor: 'agent', body: buildFailureComment({ reason: 'crashed', detail: 'could not start codex: ENOENT', source: 'dispatcher', attempt: 1, maxAttempts: 2 }) });
      await n.tick();
      expect(ff.calls.map((c) => c.text)).toEqual([`${tSetup.key} needs a repair of the set-up.`]);

      core.resolveAttention(core.listOpenAttention({ taskKey: tSetup.key }).occurrences[0]!.id);
      core.addComment(tSetup.key, { actor: 'agent', body: buildFailureComment({ reason: 'crashed', detail: 'could not start codex: ENOENT', source: 'dispatcher', attempt: 2, maxAttempts: 2 }) });
      await n.tick();
      expect(ff.calls).toHaveLength(1); // without a restart, acknowledged alert is not repeated

      core.restartTask(tSetup.key);
      core.addComment(tSetup.key, { actor: 'agent', body: buildFailureComment({ reason: 'crashed', detail: 'could not start codex: ENOENT', source: 'dispatcher', attempt: 1, maxAttempts: 2 }) });
      await n.tick();
      expect(ff.calls).toHaveLength(2);
      expect(ff.calls[1]!.text).toBe(`${tSetup.key} needs a repair of the set-up.`);

      // skip_listed: max_attempts -> acknowledged -> restart + max_attempts before next tick -> new alert
      const tSkip = core.createTask({ title: 'Restart skip', spec: 's', acceptanceCriteria: 'a' });
      core.updateStatus(tSkip.key, 'queued', 'human');
      core.addComment(tSkip.key, { actor: 'agent', body: buildFailureComment({ reason: 'max_attempts', detail: 'timed out', source: 'dispatcher', attempt: 2, maxAttempts: 2 }) });
      await n.tick();
      expect(ff.calls).toHaveLength(3);
      expect(ff.calls[2]!.text).toBe(`${tSkip.key} has no attempts left.`);

      core.resolveAttention(core.listOpenAttention({ taskKey: tSkip.key }).occurrences[0]!.id);
      core.restartTask(tSkip.key);
      core.addComment(tSkip.key, { actor: 'agent', body: buildFailureComment({ reason: 'max_attempts', detail: 'timed out', source: 'dispatcher', attempt: 2, maxAttempts: 2 }) });
      await n.tick();
      expect(ff.calls).toHaveLength(4);
      expect(ff.calls[3]!.text).toBe(`${tSkip.key} has no attempts left.`);
    } finally {
      db.close();
    }
  });

  it('agrees with needsYou() across a table of review, blocked, setup, skip_listed, stalled-delivery and inactive tasks', async () => {
    const now = Date.UTC(2030, 0, 1, 12, 0, 0);
    const ago = (min: number) => new Date(now - min * 60_000).toISOString();
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const mkTask = (key: string, over: Partial<Task>): Task => ({
        id: 1, key, title: key, status: 'queued', stage: 'implementation', kind: 'code', spec: 's', acceptanceCriteria: 'a',
        resultSummary: null, seq: 1, workspace: 'default', claimedBy: null, claimedAt: null, archivedAt: null,
        aiReview: null, failure: null, delivery: null, unmetDependencyCount: 0,
        createdAt: ago(600), updatedAt: ago(5), ...over,
      } as Task);
      const rev = (verdict: AiReviewSummary['verdict'], binding: AiReviewSummary['binding'] = 'current'): AiReviewSummary =>
        ({ verdict, findings: verdict === 'findings' ? 1 : 0, reviewer: 'codex', items: [], binding });
      const failSum = (detail: string, over: Partial<FailureSummary> = {}): FailureSummary =>
        ({ reason: 'crashed', detail, source: 'dispatcher', attempt: 3, maxAttempts: 3, skipListed: true, at: ago(10), ...over });
      const del = (over: Partial<DeliverySummary> = {}): DeliverySummary =>
        ({ provider: 'github', branch: 'b', prUrl: 'https://github.com/o/r/pull/1', prId: '1', prState: 'open', checksState: 'pending', failing: [], checkedAt: ago(1), stateChangedAt: ago(5), ...over });

      const table: Task[] = [
        mkTask('AF-1', { status: 'in_review', aiReview: null, updatedAt: ago(5) }),
        mkTask('AF-2', { status: 'in_review', aiReview: rev('clean'), updatedAt: ago(5) }),
        mkTask('AF-3', { status: 'in_review', aiReview: rev('pending', 'stale'), updatedAt: ago(5) }),
        mkTask('AF-4', { status: 'in_review', aiReview: rev('pending', 'unverified'), updatedAt: ago(5) }),
        mkTask('AF-5', { status: 'in_review', aiReview: null, updatedAt: ago(45) }),
        mkTask('AF-6', { status: 'in_review', kind: 'pr-review', aiReview: null, updatedAt: ago(1) }),
        mkTask('AF-7', { status: 'in_review', stage: 'plan', aiReview: rev('clean'), updatedAt: ago(5) }),
        mkTask('AF-8', { status: 'in_review', stage: 'plan', aiReview: rev('findings'), updatedAt: ago(5) }),
        mkTask('AF-9', { status: 'blocked', failure: failSum('could not start codex: ENOENT') }),
        mkTask('AF-10', { status: 'queued', failure: failSum('could not start codex: ENOENT') }),
        mkTask('AF-11', { status: 'queued', failure: failSum('could not start codex: EMFILE') }),
        mkTask('AF-12', { status: 'queued', failure: failSum('tests failed: ENOENT missing file') }),
        mkTask('AF-13', { status: 'delivering', delivery: del({ checksState: 'pending', stateChangedAt: ago(5) }) }),
        mkTask('AF-14', { status: 'delivering', delivery: del({ checksState: 'failing', stateChangedAt: ago(5) }) }),
        mkTask('AF-15', { status: 'delivering', delivery: del({ checksState: 'pending', stateChangedAt: ago(90) }) }),
        mkTask('AF-16', { status: 'done', failure: failSum('could not start codex: ENOENT') }),
        mkTask('AF-17', { status: 'cancelled', failure: failSum('could not start codex: ENOENT') }),
        mkTask('AF-18', { status: 'cancelled', failure: failSum('could not start codex: EMFILE') }),
        mkTask('AF-19', { status: 'backlog', failure: failSum('could not start codex: ENOENT') }),
      ];

      const fc = makeDurableFakeCore();
      fc.setTasks(table);
      await new Notifier(cfg(['in_review', 'blocked', 'setup_needed', 'skip_listed', 'delivery_stalled']), { core: fc.core, fetch: makeFakeFetch().fetch }).tick();

      const mapEvent = (e: NotifyEvent): string =>
        e === 'in_review' ? 'review' : e === 'blocked' ? 'question' : e === 'setup_needed' ? 'setup' : e === 'skip_listed' ? 'attempts' : 'delivery';
      const notified = fc.outbox.map((o) => `${o.taskKey}:${mapEvent(o.eventType)}`).sort();
      const board = needsYou(table, now).map((n) => `${n.task.key}:${n.kind}`).sort();
      expect(notified).toEqual(board);
      expect(notified).toContain('AF-9:question'); // blocked beats older setup failure
      expect(notified).toContain('AF-10:setup');   // could not start codex: ENOENT -> setup
      expect(notified).toContain('AF-11:attempts'); // EMFILE -> attempts, not setup
      expect(notified).toContain('AF-12:attempts'); // tests failed: ENOENT -> attempts, not setup
      expect(notified.some((x) => /^(?:AF-16|AF-17|AF-18|AF-19):/.test(x))).toBe(false); // done/cancelled/backlog ignored
    } finally {
      vi.useRealTimers();
    }
  });

  it('defaults to 12 delivery attempts whose retry pauses add up to 5,445 seconds', async () => {
    const envCfg = notifierConfigFromEnv({ AF_NOTIFY_WEBHOOKS: 'http://127.0.0.1:9/hook' })!;
    expect(envCfg.maxAttempts).toBe(12);

    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    const start = Date.UTC(2027, 0, 1, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      const n = new Notifier(
        { webhooks: ['http://127.0.0.1:9/hook'], events: new Set<NotifyEvent>(['blocked']), pollMs: 1000 },
        { core, fetch: async () => ({ ok: false, status: 500 }), console: { log() {}, warn() {}, error() {} } },
      );
      await n.tick();
      const task = core.createTask({ title: 'Retry budget', spec: 's', acceptanceCriteria: 'a' });
      core.updateStatus(task.key, 'queued', 'human'); core.claimNextTask();
      core.updateStatus(task.key, 'blocked', 'agent', null, 'stuck');

      const pausesSec: number[] = [];
      for (let attempt = 1; attempt <= 12; attempt++) {
        const before = Date.now();
        await n.tick();
        const row = core.listAllNotificationOutbox()[0]!;
        expect(row.maxAttempts).toBe(12);
        expect(row.attempts).toBe(attempt);
        if (attempt < 12) {
          expect(row.state).toBe('failed');
          const nextMs = Date.parse(row.nextAttemptAt);
          pausesSec.push(Math.round((nextMs - before) / 1000));
          vi.setSystemTime(nextMs);
        } else {
          expect(row.state).toBe('permanently_failed');
        }
      }
      expect(pausesSec).toEqual([15, 30, 60, 120, 240, 480, 900, 900, 900, 900, 900]);
      expect(pausesSec.reduce((a, b) => a + b, 0)).toBe(5445);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('does not re-alert a spent task after acknowledge, cancel, round, reopen, round', async () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    try {
      const ff = makeFakeFetch();
      const n = new Notifier(
        { webhooks: ['http://127.0.0.1:9/hook'], events: new Set<NotifyEvent>(['skip_listed']), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0 },
        { core, fetch: ff.fetch, console: { log() {}, warn() {}, error() {} } },
      );
      await n.tick();

      const task = core.createTask({ title: 'Reopened task', spec: 's', acceptanceCriteria: 'a' });
      core.updateStatus(task.key, 'queued', 'human');
      for (let i = 1; i <= 2; i++) {
        const r = core.reserveRetry(task.key, { operation: 'dispatcher:implementation', maxAttempts: 2 })!;
        core.settleRetry(r.id, { state: 'failed', reason: 'crash' });
      }
      core.addComment(task.key, {
        actor: 'agent',
        body: buildFailureComment({ reason: 'max_attempts', detail: 'reached maxAttempts (2)', source: 'dispatcher', attempt: 2, maxAttempts: 2 }),
      });

      await n.tick();
      expect(ff.calls.map((c) => c.text)).toEqual([`${task.key} has no attempts left.`]);

      core.resolveAttention(core.listOpenAttention({ taskKey: task.key }).occurrences[0]!.id);
      core.updateStatus(task.key, 'cancelled', 'human');
      await n.tick();
      core.updateStatus(task.key, 'queued', 'human');
      await n.tick();

      expect(ff.calls).toHaveLength(1);
      expect(needsYou(core.listTasks())).toEqual([]);
      expect(core.getTask(task.key).failure).toBeNull();
    } finally {
      db.close();
    }
  });

  it('closes an open alert without sending when a task is cancelled and archived between rounds, and ignores archived failed activity', async () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    try {
      let failDelivery = true;
      const delivered: string[] = [];
      const n = new Notifier(
        { webhooks: ['http://127.0.0.1:9/hook'], events: new Set<NotifyEvent>(['setup_needed', 'failed']), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0 },
        {
          core,
          console: { log() {}, warn() {}, error() {} },
          fetch: async (_u, init) => {
            if (failDelivery) return { ok: false, status: 500 };
            delivered.push((JSON.parse(init.body) as { text: string }).text);
            return { ok: true, status: 200 };
          },
        },
      );
      await n.tick();

      // Astra's sequence: ENOENT -> delivery fails -> cancel -> archive -> round -> nothing sent, alert closed
      const task = core.createTask({ title: 'Cancelled and archived', spec: 's', acceptanceCriteria: 'a' });
      core.updateStatus(task.key, 'queued', 'human');
      core.addComment(task.key, {
        actor: 'agent',
        body: buildFailureComment({ reason: 'crashed', detail: 'could not start codex: ENOENT', source: 'dispatcher', attempt: 1, maxAttempts: 3 }),
      });
      await n.tick();
      expect(delivered).toEqual([]);
      expect(core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(1);

      // Also record a transient failed comment before cancelling and archiving
      core.addComment(task.key, {
        actor: 'agent',
        body: buildFailureComment({ reason: 'timeout', detail: 'timed out', source: 'dispatcher', attempt: 2, maxAttempts: 3 }),
      });
      core.updateStatus(task.key, 'cancelled', 'human');
      core.archiveTask(task.key);
      failDelivery = false;

      await n.tick();
      expect(delivered).toEqual([]);
      expect(core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(0);
      expect(core.listTasks({ doneSince: new Date(Date.now() - 86_400_000).toISOString() }).some((t) => t.key === task.key)).toBe(false);

      // Another task that had a failed event, then cancelled & archived with no open alert -> still gives nothing
      const task2 = core.createTask({ title: 'Archived with failed only', spec: 's', acceptanceCriteria: 'a' });
      core.updateStatus(task2.key, 'queued', 'human');
      core.addComment(task2.key, {
        actor: 'agent',
        body: buildFailureComment({ reason: 'timeout', detail: 'timed out', source: 'dispatcher', attempt: 1, maxAttempts: 3 }),
      });
      core.updateStatus(task2.key, 'cancelled', 'human');
      core.archiveTask(task2.key);

      await n.tick();
      expect(delivered).toEqual([]);
    } finally {
      db.close();
    }
  });

  describe('restarting with an event type removed from AF_NOTIFY_EVENTS', () => {
    function setupRestart(initialEvents: NotifyEvent[]) {
      const db = openDb(':memory:');
      runMigrations(db);
      const base = Date.UTC(2027, 0, 1, 12, 0, 0);
      vi.useFakeTimers({ toFake: ['Date'], now: base });
      const core = createCore(db);
      let failDelivery = true;
      const delivered: string[] = [];
      const quiet = { log() {}, warn() {}, error() {} };
      const fetch: NotifyFetch = async (_u, init) => {
        if (failDelivery) return { ok: false, status: 500 };
        delivered.push((JSON.parse(init.body) as { text: string }).text);
        return { ok: true, status: 200 };
      };
      const makeNotifier = (events: NotifyEvent[]) => new Notifier(
        { webhooks: ['http://127.0.0.1:9/hook'], events: new Set<NotifyEvent>(events), pollMs: 1000, retryBaseMs: 15_000, retryMaxMs: 60_000 },
        { core: createCore(db), fetch, console: quiet },
      );
      const n1 = makeNotifier(initialEvents);
      const restartOnlyBlocked = () => {
        failDelivery = false;
        vi.setSystemTime(Date.now() + 15_000);
        return makeNotifier(['blocked']);
      };
      return { db, base, core, delivered, n1, makeNotifier, restartOnlyBlocked, cleanup: () => { vi.useRealTimers(); db.close(); } };
    }

    it('closes a waiting skip_listed alert after cancel, reopen and restart with only blocked enabled', async () => {
      const s = setupRestart(['skip_listed', 'blocked']);
      try {
        await s.n1.tick();
        const task = s.core.createTask({ title: 'Spent reopened', spec: 's', acceptanceCriteria: 'a' });
        s.core.updateStatus(task.key, 'queued', 'human');
        for (let i = 1; i <= 2; i++) {
          const r = s.core.reserveRetry(task.key, { operation: 'dispatcher:implementation', maxAttempts: 2 })!;
          s.core.settleRetry(r.id, { state: 'failed', reason: 'crash' });
        }
        s.core.addComment(task.key, {
          actor: 'agent',
          body: buildFailureComment({ reason: 'max_attempts', detail: 'reached maxAttempts (2)', source: 'dispatcher', attempt: 2, maxAttempts: 2 }),
        });
        await s.n1.tick();
        expect(s.delivered).toEqual([]);
        expect(s.core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(1);

        s.core.updateStatus(task.key, 'cancelled', 'human');
        s.core.updateStatus(task.key, 'queued', 'human');
        const n2 = s.restartOnlyBlocked();
        await n2.tick();

        expect(s.delivered).toEqual([]);
        expect(s.core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(0);
      } finally {
        s.cleanup();
      }
    });

    it('closes a waiting setup_needed alert after cancel, archive and restart with only blocked enabled', async () => {
      const s = setupRestart(['setup_needed', 'blocked']);
      try {
        await s.n1.tick();
        const task = s.core.createTask({ title: 'Setup archived', spec: 's', acceptanceCriteria: 'a' });
        s.core.updateStatus(task.key, 'queued', 'human');
        s.core.addComment(task.key, {
          actor: 'agent',
          body: buildFailureComment({ reason: 'crashed', detail: 'could not start codex: ENOENT', source: 'dispatcher', attempt: 1, maxAttempts: 3 }),
        });
        await s.n1.tick();
        expect(s.delivered).toEqual([]);
        expect(s.core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(1);

        s.core.updateStatus(task.key, 'cancelled', 'human');
        s.core.archiveTask(task.key);
        const n2 = s.restartOnlyBlocked();
        await n2.tick();

        expect(s.delivered).toEqual([]);
        expect(s.core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(0);
      } finally {
        s.cleanup();
      }
    });

    it.each<NotifyEvent>(['failed', 'supervisor_down', 'queue_empty', 'quota'])(
      'closes a waiting %s alert when restarted without that event type',
      async (eventType) => {
        const s = setupRestart([eventType, 'blocked']);
        try {
          if (eventType === 'failed') {
            await s.n1.tick();
            const task = s.core.createTask({ title: 'Failed once', spec: 's', acceptanceCriteria: 'a' });
            s.core.updateStatus(task.key, 'queued', 'human');
            s.core.addComment(task.key, {
              actor: 'agent',
              body: buildFailureComment({ reason: 'timeout', detail: 'timed out', source: 'dispatcher', attempt: 1, maxAttempts: 3 }),
            });
          } else if (eventType === 'supervisor_down') {
            const stale = new Date(s.base - 10 * 60_000).toISOString();
            recordSupervisorHeartbeat(s.db, { name: 'disp-1', kind: 'dispatcher', workspaces: ['default'], inFlight: 0, capacity: 1, pollSeconds: 15 }, () => stale);
          } else if (eventType === 'quota') {
            s.core.setEngineSettings({ codex: { enabled: false } });
            const ticket = s.core.beginQuotaRead('host-1')!;
            s.core.recordQuotaRead({
              host: 'host-1', engine: ticket.engine, ticket: ticket.ticket,
              result: { allowed: false, windows: [{ pool: 'default', minutes: 10080, usedPercent: 85, resetsAt: '2027-01-08T08:00:00.000Z' }] },
            });
          }
          await s.n1.tick();
          expect(s.delivered).toEqual([]);
          expect(s.core.listOpenAttention().occurrences.some((o) => o.eventType === eventType)).toBe(true);

          const n2 = s.restartOnlyBlocked();
          await n2.tick();

          expect(s.delivered).toEqual([]);
          expect(s.core.listOpenAttention().occurrences).toHaveLength(0);
        } finally {
          s.cleanup();
        }
      },
    );

    it('closes a waiting skip_listed alert when switched off while spent, and reports once when switched back on', async () => {
      const s = setupRestart(['skip_listed', 'blocked']);
      try {
        await s.n1.tick();
        const task = s.core.createTask({ title: 'Spent unchanged', spec: 's', acceptanceCriteria: 'a' });
        s.core.updateStatus(task.key, 'queued', 'human');
        s.core.addComment(task.key, {
          actor: 'agent',
          body: buildFailureComment({ reason: 'max_attempts', detail: 'reached maxAttempts (2)', source: 'dispatcher', attempt: 2, maxAttempts: 2 }),
        });
        await s.n1.tick();
        expect(s.delivered).toEqual([]);
        expect(s.core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(1);

        const n2 = s.restartOnlyBlocked();
        await n2.tick();

        expect(s.delivered).toEqual([]);
        expect(s.core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(0);

        // Restart with skip_listed enabled again: the state still holds, so it reports once (not lost).
        const n3 = s.makeNotifier(['skip_listed', 'blocked']);
        await n3.tick();
        await n3.tick();
        expect(s.delivered).toEqual([`${task.key} has no attempts left.`]);
      } finally {
        s.cleanup();
      }
    });

    it('still delivers a waiting message once after restart for an event type that remains enabled', async () => {
      const s = setupRestart(['skip_listed', 'blocked']);
      try {
        await s.n1.tick();
        const task = s.core.createTask({ title: 'Still blocked', spec: 's', acceptanceCriteria: 'a' });
        s.core.updateStatus(task.key, 'queued', 'human');
        s.core.claimNextTask({ taskKey: task.key });
        s.core.updateStatus(task.key, 'blocked', 'agent', null, 'need a decision');
        await s.n1.tick();
        expect(s.delivered).toEqual([]);
        expect(s.core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(1);

        const n2 = s.restartOnlyBlocked();
        await n2.tick();
        await n2.tick();

        expect(s.delivered).toEqual([`${task.key} waits for an answer.`]);
      } finally {
        s.cleanup();
      }
    });
  });
});
