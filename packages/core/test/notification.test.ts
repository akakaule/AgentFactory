import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCore, openDb, runMigrations } from '../src/index.js';
import { makeTestDb } from './helpers.js';

const NOW = '2026-09-14T18:00:00.000Z';

function makeCore() {
  const db = makeTestDb();
  return { db, core: createCore(db) };
}

describe('recoverable attention notifications', () => {
  it('keeps human resolution across restarts until the source clears and recurs', () => {
    const { core, db } = makeCore();
    const occurrence = { key: 'down', stateKey: 'down', eventType: 'supervisor_down' as const,
      reason: 'supervisor_unavailable' as const, target: 'dispatcher', text: 'down', active: true };
    const input = { sourceCursor: 0, destinations: ['http://a'], maxAttempts: 3, now: NOW, occurrences: [occurrence] };
    core.captureNotifications(input);
    core.resolveAttention(core.listAttentionOccurrences()[0]!.id);
    const reopened = createCore(db);
    reopened.captureNotifications(input);
    expect(reopened.listAttentionOccurrences()).toHaveLength(1);
    expect(reopened.listNotificationOutbox(NOW)).toHaveLength(0);
    reopened.captureNotifications({ ...input, occurrences: [{ ...occurrence, active: false }] });
    reopened.captureNotifications(input);
    expect(reopened.listAttentionOccurrences()).toHaveLength(2);
    expect(reopened.listNotificationOutbox(NOW)).toHaveLength(1);
  });

  it('normalizes snooze dates so delivery resumes at the requested instant', () => {
    const { core } = makeCore();
    core.captureNotifications({ sourceCursor: 0, destinations: ['http://a'], maxAttempts: 3, now: NOW,
      occurrences: [{ key: 'failure', eventType: 'failed', reason: 'failed', target: 'AF-1', text: 'failure' }] });
    core.snoozeAttention(core.listAttentionOccurrences()[0]!.id, 'Mon, 14 Sep 2026 19:00:00 GMT');
    expect(core.listAttentionOccurrences()[0]!.snoozedUntil).toBe('2026-09-14T19:00:00.000Z');
    expect(core.listNotificationOutbox('2026-09-14T18:59:59.999Z')).toHaveLength(0);
    expect(core.listNotificationOutbox('2026-09-14T19:00:00.000Z')).toHaveLength(1);
  });

  it('changes the board version when attention is captured or delivery settles', () => {
    const { core } = makeCore();
    const before = core.getVersion();
    core.captureNotifications({ sourceCursor: 0, destinations: ['http://a'], maxAttempts: 3, now: NOW,
      occurrences: [{ key: 'failure', eventType: 'failed', reason: 'failed', target: 'AF-1', text: 'failure' }] });
    expect(core.getVersion()).not.toBe(before);
    const captured = core.getVersion();
    core.settleNotificationOutbox(core.listNotificationOutbox(NOW)[0]!.id, { ok: false, now: '2026-09-14T19:00:00.000Z' });
    expect(core.getVersion()).not.toBe(captured);
  });

  it('keeps the board version stable while an open alert is only re-observed', () => {
    const { core } = makeCore();
    const occurrence = { key: 'task:AF-1:blocked', stateKey: 'task:AF-1:blocked', eventType: 'blocked' as const,
      reason: 'blocked' as const, target: 'AF-1', taskKey: 'AF-1', text: 'blocked', active: true };
    const input = { sourceCursor: 0, destinations: ['http://a'], maxAttempts: 3, occurrences: [occurrence] };
    core.captureNotifications({ ...input, now: NOW });
    const opened = core.getVersion();
    // every notifier poll re-observes the still-open alert; that alone must not churn the version
    core.captureNotifications({ ...input, now: '2026-09-14T18:00:15.000Z' });
    core.captureNotifications({ ...input, now: '2026-09-14T18:00:30.000Z' });
    expect(core.getVersion()).toBe(opened);
    core.captureNotifications({ ...input, now: '2026-09-14T18:00:45.000Z', occurrences: [{ ...occurrence, active: false }] });
    expect(core.getVersion()).not.toBe(opened);
  });
  it('lists only open attention, optionally for one task, without destinations or payload text', () => {
    const { core } = makeCore();
    const blocked = (taskKey: string) => ({ key: `task:${taskKey}:blocked`, stateKey: `task:${taskKey}:blocked`,
      eventType: 'blocked' as const, reason: 'blocked' as const, target: taskKey, taskKey, text: `${taskKey} blocked`, active: true });
    const input = { sourceCursor: 0, destinations: ['http://a/secret', 'http://b/secret'], maxAttempts: 3, now: NOW };
    core.captureNotifications({ ...input, occurrences: [blocked('AF-1'), blocked('AF-2'),
      { key: 'queue:empty', eventType: 'queue_empty', reason: 'queue_empty', target: 'queue', text: 'empty' }] });
    core.captureNotifications({ ...input, occurrences: [{ ...blocked('AF-2'), active: false }] });

    const open = core.listOpenAttention();
    expect(open.occurrences.map((a) => a.target)).toEqual(['AF-1', 'queue']);
    expect(open.outbox).toHaveLength(4);
    expect(open.outbox.every((o) => !('destination' in o) && !('text' in o))).toBe(true);

    const task = core.listOpenAttention({ taskKey: 'AF-1' });
    expect(task.occurrences.map((a) => a.taskKey)).toEqual(['AF-1']);
    expect(new Set(task.outbox.map((o) => o.occurrenceId))).toEqual(new Set([task.occurrences[0]!.id]));
    expect(core.listOpenAttention({ taskKey: 'AF-2' })).toEqual({ occurrences: [], outbox: [] });
  });

  it('captures an occurrence, per-destination outbox rows, and the source cursor atomically', () => {
    const { core, db } = makeCore();

    core.captureNotifications({
      sourceCursor: 7,
      destinations: ['http://a', 'http://b'],
      maxAttempts: 3,
      now: NOW,
      occurrences: [{
        key: 'activity:7',
        eventType: 'failed',
        reason: 'failed',
        target: 'AF-1',
        taskKey: 'AF-1',
        text: 'failure',
      }],
    });

    expect(core.getKv('notify_cursor')).toBe('7');
    expect(core.listNotificationOutbox(NOW)).toHaveLength(2);
    expect(db.prepare('SELECT COUNT(*) AS count FROM attention_occurrence').get()).toEqual({ count: 1 });
  });

  it('does not resend a successful destination when another destination fails', () => {
    const { core } = makeCore();
    core.captureNotifications({
      sourceCursor: 1,
      destinations: ['http://a', 'http://b'],
      maxAttempts: 3,
      now: NOW,
      occurrences: [{ key: 'activity:1', eventType: 'in_review', reason: 'review_ready', target: 'AF-1', text: 'review' }],
    });
    const rows = core.listNotificationOutbox(NOW);
    const first = rows.find((r) => r.destination === 'http://a')!;
    const second = rows.find((r) => r.destination === 'http://b')!;
    expect(core.settleNotificationOutbox(first.id, { ok: true, now: NOW })).toBe(true);
    expect(core.settleNotificationOutbox(second.id, { ok: false, now: NOW, error: '500', retryAt: NOW })).toBe(true);

    expect(core.listNotificationOutbox(NOW).map((r) => r.destination)).toEqual(['http://b']);
    expect(core.listNotificationOutbox(NOW)[0]!.attempts).toBe(1);
  });

  it('keeps a failed attempt eligible after reopening the board', () => {
    const first = makeCore();
    first.core.captureNotifications({
      sourceCursor: 1,
      destinations: ['http://a'],
      maxAttempts: 3,
      now: NOW,
      occurrences: [{ key: 'activity:1', eventType: 'failed', reason: 'failed', target: 'AF-1', text: 'failure' }],
    });
    const outbox = first.core.listNotificationOutbox(NOW)[0]!;
    first.core.settleNotificationOutbox(outbox.id, { ok: false, now: NOW, error: 'timeout', retryAt: NOW });

    const reopened = createCore(first.db);
    expect(reopened.listNotificationOutbox(NOW)).toHaveLength(1);
    expect(reopened.listNotificationOutbox(NOW)[0]!.attempts).toBe(1);
  });

  it('stops pending delivery when an attention occurrence is resolved', () => {
    const { core } = makeCore();
    core.captureNotifications({
      sourceCursor: 1,
      destinations: ['http://a'],
      maxAttempts: 3,
      now: NOW,
      occurrences: [{ key: 'activity:1', eventType: 'failed', reason: 'failed', target: 'AF-1', text: 'failure' }],
    });

    const occurrence = core.listAttentionOccurrences()[0]!;
    expect(core.resolveAttention(occurrence.id)).toBe(true);
    expect(core.listNotificationOutbox(NOW)).toHaveLength(0);
    expect(core.listAllNotificationOutbox()[0]!.state).toBe('pending');
  });

  it('persists supervisor edge boundaries and creates a new occurrence after resolution', () => {
    const { core } = makeCore();
    const input = {
      sourceCursor: 0,
      destinations: ['http://a'],
      maxAttempts: 3,
      now: NOW,
      occurrences: [{
        key: 'supervisor:dispatcher:down:1',
        stateKey: 'supervisor:dispatcher:down',
        eventType: 'supervisor_down' as const,
        reason: 'supervisor_unavailable' as const,
        target: 'dispatcher',
        text: 'down',
        active: true,
      }],
    };
    core.captureNotifications(input);
    core.captureNotifications({ ...input, occurrences: [{ ...input.occurrences[0], key: 'supervisor:dispatcher:down:1' }] });
    expect(core.listNotificationOutbox(NOW)).toHaveLength(1);

    core.captureNotifications({ ...input, now: '2026-09-14T18:01:00.000Z', occurrences: [{ ...input.occurrences[0], active: false }] });
    core.captureNotifications({ ...input, now: '2026-09-14T18:02:00.000Z', occurrences: [{ ...input.occurrences[0], key: 'supervisor:dispatcher:down:1', active: true }] });
    expect(core.listAllNotificationOutbox()).toHaveLength(2);
    expect(core.listNotificationOutbox('2026-09-14T18:02:00.000Z')).toHaveLength(1);
    expect(core.listAttentionOccurrences().filter((a) => a.stateKey === 'supervisor:dispatcher:down')).toHaveLength(2);
  });

  it('filters ready outbox rows to exact destinations, returns none for an empty list, and leaves calls without a list unchanged', () => {
    const { core } = makeCore();
    const addresses = [
      'http://a.invalid/hook',
      'http://a.invalid/hook1',
      'http://a.invalid/Hook',
      'http://b.invalid/hook',
    ];
    core.captureNotifications({
      sourceCursor: 1,
      destinations: addresses,
      maxAttempts: 5,
      now: NOW,
      occurrences: [{ key: 'activity:1', eventType: 'failed', reason: 'failed', target: 'AF-1', text: 'failure' }],
    });

    expect(core.listNotificationOutbox(NOW, 100, ['http://a.invalid/hook']).map((r) => r.destination))
      .toEqual(['http://a.invalid/hook']);
    expect(core.listNotificationOutbox(NOW, 100, ['http://a.invalid/Hook']).map((r) => r.destination))
      .toEqual(['http://a.invalid/Hook']);
    expect(core.listNotificationOutbox(NOW, 100, [])).toEqual([]);
    expect(core.listNotificationOutbox(NOW).map((r) => r.destination)).toEqual(addresses);
    expect(core.listNotificationOutbox(NOW, 100).map((r) => r.destination)).toEqual(addresses);
  });

  it('filters destinations in SQL before applying the limit', () => {
    const { core } = makeCore();
    core.captureNotifications({
      sourceCursor: 1,
      destinations: ['http://removed.invalid/hook'],
      maxAttempts: 5,
      now: NOW,
      occurrences: Array.from({ length: 105 }, (_, i) => ({
        key: `removed:${i}`,
        eventType: 'failed' as const,
        reason: 'failed' as const,
        target: 'AF-1',
        text: `old ${i}`,
      })),
    });
    core.captureNotifications({
      sourceCursor: 2,
      destinations: ['http://kept.invalid/hook'],
      maxAttempts: 5,
      now: NOW,
      occurrences: [{ key: 'kept:1', eventType: 'failed', reason: 'failed', target: 'AF-2', text: 'kept' }],
    });

    expect(core.listNotificationOutbox(NOW, 100, ['http://kept.invalid/hook']).map((r) => r.destination))
      .toEqual(['http://kept.invalid/hook']);
    const unfiltered = core.listNotificationOutbox(NOW, 100);
    expect(unfiltered).toHaveLength(100);
    expect(unfiltered.every((r) => r.destination === 'http://removed.invalid/hook')).toBe(true);
  });

  it('reads tasks and latestActivityId in one deferred BEGIN transaction without taking a write lock', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-snap-'));
    const dbPath = join(dir, 'board.db');
    const db1 = openDb(dbPath);
    runMigrations(db1);
    const db2 = openDb(dbPath);
    try {
      const core1 = createCore(db1);
      const core2 = createCore(db2);
      const t1 = core1.createTask({ title: 'First', spec: 's', acceptanceCriteria: 'a' });

      // SQL-level check: uses BEGIN (not BEGIN IMMEDIATE) and commits cleanly
      const execSpy = vi.spyOn(db1, 'exec');
      const snap = core1.notificationSnapshot({ doneSince: '2020-01-01T00:00:00.000Z' });
      expect(snap.tasks.map((t) => t.key)).toEqual([t1.key]);
      expect(snap.latestActivityId).toBe(core1.latestActivityId());
      const sqls = execSpy.mock.calls.map((c) => String(c[0]).trim().toUpperCase());
      expect(sqls).toEqual(['BEGIN', 'COMMIT']);
      execSpy.mockRestore();

      // Concurrency check: while db1 holds a BEGIN read snapshot, db2 can write without SQLITE_BUSY,
      // and db1 still sees its consistent snapshot until COMMIT.
      db1.exec('BEGIN');
      try {
        const beforeMax = (db1.prepare('SELECT MAX(id) AS m FROM activity').get() as { m: number | null }).m ?? 0;
        const t2 = core2.createTask({ title: 'Second on writer', spec: 's', acceptanceCriteria: 'a' });
        expect(t2.key).not.toBe(t1.key);
        const insideMax = (db1.prepare('SELECT MAX(id) AS m FROM activity').get() as { m: number | null }).m ?? 0;
        expect(insideMax).toBe(beforeMax);
      } finally {
        db1.exec('COMMIT');
      }
      const after = core1.notificationSnapshot({ doneSince: '2020-01-01T00:00:00.000Z' });
      expect(after.tasks).toHaveLength(2);
      expect(after.latestActivityId).toBe(core2.latestActivityId());

      // Error check: rolls back cleanly on failure inside the read transaction
      const origPrepare = db1.prepare.bind(db1);
      const failOnce = vi.spyOn(db1, 'prepare').mockImplementationOnce(() => { throw new Error('boom'); });
      const execErrSpy = vi.spyOn(db1, 'exec');
      expect(() => core1.notificationSnapshot()).toThrow('boom');
      expect(execErrSpy.mock.calls.map((c) => String(c[0]).trim().toUpperCase())).toEqual(['BEGIN', 'ROLLBACK']);
      failOnce.mockRestore();
      execErrSpy.mockRestore();
      // Connection is usable afterwards (not stuck in a transaction)
      expect(origPrepare('SELECT 1 AS ok').get()).toEqual({ ok: 1 });
    } finally {
      db2.close();
      db1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closes open attention of disabled event types in one transaction and marks state keys inactive', () => {
    const { core } = makeCore();
    core.captureNotifications({
      sourceCursor: 1, destinations: ['http://a'], maxAttempts: 3, now: NOW,
      occurrences: [
        { key: 'task:AF-1:skip_listed', stateKey: 'task:AF-1:skip_listed', eventType: 'skip_listed', reason: 'attempts_exhausted', target: 'AF-1', taskKey: 'AF-1', text: 'skip', active: true },
        { key: 'activity:1', eventType: 'failed', reason: 'failed', target: 'AF-1', taskKey: 'AF-1', text: 'fail' },
        { key: 'task:AF-2:blocked', stateKey: 'task:AF-2:blocked', eventType: 'blocked', reason: 'blocked', target: 'AF-2', taskKey: 'AF-2', text: 'blocked', active: true },
      ],
    });

    expect(core.closeDisabledAttention(['blocked'])).toBe(2);
    expect(core.listOpenAttention().occurrences.map((o) => o.eventType)).toEqual(['blocked']);
    expect(core.getKv('notify_state:task:AF-1:skip_listed')).toBe('inactive');
    expect(core.getKv('notify_state:task:AF-2:blocked')).toBe('active');
    expect(core.listNotificationOutbox(NOW).map((o) => o.eventType)).toEqual(['blocked']);

    // Empty enabled list closes remaining open occurrences too
    expect(core.closeDisabledAttention([])).toBe(1);
    expect(core.listOpenAttention().occurrences).toEqual([]);
    expect(core.getKv('notify_state:task:AF-2:blocked')).toBe('inactive');
  });
});
