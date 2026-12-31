import { describe, expect, it } from 'vitest';
import { createCore } from '../src/index.js';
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
});
