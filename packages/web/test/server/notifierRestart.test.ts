import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCore, openDb, runMigrations, type DB } from '@agentfactory/core';
import { Notifier, type NotifyEvent, type NotifyFetch } from '../../server/notifier.js';

describe('notifier review episodes across restarts', () => {
  it.each([
    ['acknowledged', true],
    ['delivered and still open', false],
  ])('alerts a resubmitted review whose previous alert was %s, all while the notifier was down', async (_label, acknowledge) => {
    const directory = mkdtempSync(join(tmpdir(), 'af-notifier-'));
    const posts: string[] = [];
    const fetch: NotifyFetch = async (_url, init) => {
      posts.push((JSON.parse(init.body) as { text: string }).text);
      return { ok: true, status: 200 };
    };
    const config = { webhooks: ['http://127.0.0.1:9/review'], events: new Set<NotifyEvent>(['in_review']),
      pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0, maxAttempts: 3 };
    const quiet = { log() {}, warn() {}, error() {} };
    const open = () => {
      const db = openDb(join(directory, 'board.db')); runMigrations(db);
      return { db, core: createCore(db) };
    };
    let db: DB | undefined;
    try {
      let board = open(); db = board.db;
      await new Notifier(config, { core: board.core, fetch, console: quiet }).tick();
      const task = board.core.createTask({ title: 'Review episode fixture', spec: 'test', acceptanceCriteria: 'test' });
      board.core.updateStatus(task.key, 'queued', 'human'); board.core.claimNextTask();
      board.core.updateStatus(task.key, 'in_review', 'agent');
      board.core.addComment(task.key, { actor: 'agent', body: 'ai-review/v1 — clean\n\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```' });
      await new Notifier(config, { core: board.core, fetch, console: quiet }).tick();
      expect(posts).toHaveLength(1);
      if (acknowledge) board.core.resolveAttention(board.core.listAttentionOccurrences()[0]!.id);
      db.close(); db = undefined;

      // Notifier down: changes requested, reclaimed and resubmitted before it polls again.
      board = open(); db = board.db;
      board.core.updateStatus(task.key, 'queued', 'human'); board.core.claimNextTask();
      board.core.updateStatus(task.key, 'in_review', 'agent');
      board.core.addComment(task.key, { actor: 'agent', body: 'ai-review/v1 — clean\n\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```' });
      db.close(); db = undefined;

      board = open(); db = board.db;
      await new Notifier(config, { core: board.core, fetch, console: quiet }).tick();
      expect(posts).toHaveLength(2);
      expect(posts[1]).toContain(task.key);
      const openAlerts = board.core.listOpenAttention({ taskKey: task.key }).occurrences;
      expect(openAlerts).toHaveLength(1);
      await new Notifier(config, { core: board.core, fetch, console: quiet }).tick();
      expect(posts).toHaveLength(2); // the new episode alerts once, not on every poll
    } finally {
      db?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('alerts a review entered behind more than a page of downtime activity once, keeping its acknowledgement', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'af-notifier-'));
    const posts: string[] = [];
    const fetch: NotifyFetch = async (_url, init) => {
      posts.push((JSON.parse(init.body) as { text: string }).text);
      return { ok: true, status: 200 };
    };
    const config = { webhooks: ['http://127.0.0.1:9/review'], events: new Set<NotifyEvent>(['in_review']), pollMs: 1000 };
    const quiet = { log() {}, warn() {}, error() {} };
    const open = () => {
      const db = openDb(join(directory, 'board.db')); runMigrations(db);
      return { db, core: createCore(db) };
    };
    let db: DB | undefined;
    try {
      let board = open(); db = board.db;
      await new Notifier(config, { core: board.core, fetch, console: quiet }).tick();
      db.close(); db = undefined;

      // Notifier down: more than one activity page accumulates before the task enters review.
      board = open(); db = board.db;
      const filler = board.core.createTask({ title: 'Busy neighbour', spec: 'test', acceptanceCriteria: 'test' });
      for (let i = 0; i < 250; i++) board.core.addComment(filler.key, { actor: 'agent', body: `progress ${i}` });
      const task = board.core.createTask({ title: 'Backlogged review', spec: 'test', acceptanceCriteria: 'test' });
      board.core.updateStatus(task.key, 'queued', 'human'); board.core.claimNextTask();
      board.core.updateStatus(task.key, 'in_review', 'agent');
      board.core.addComment(task.key, { actor: 'agent', body: 'ai-review/v1 — clean\n\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```' });
      db.close(); db = undefined;

      board = open(); db = board.db;
      await new Notifier(config, { core: board.core, fetch, console: quiet }).tick();
      expect(posts).toHaveLength(1);
      board.core.resolveAttention(board.core.listOpenAttention({ taskKey: task.key }).occurrences[0]!.id);
      db.close(); db = undefined;

      board = open(); db = board.db;
      await new Notifier(config, { core: board.core, fetch, console: quiet }).tick();
      expect(posts).toHaveLength(1); // the same episode: not resent, and the acknowledgement holds
      expect(board.core.listOpenAttention({ taskKey: task.key }).occurrences).toHaveLength(0);
    } finally {
      db?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('notifier disk and receiver recovery', () => {
  it('reopens SQLite between two failed POSTs and success, without resending a successful destination', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'af-notifier-'));
    const counts = { good: 0, flaky: 0 };
    const receiver = createServer((req, res) => {
      req.resume();
      const key = req.url === '/good' ? 'good' : 'flaky';
      counts[key]++;
      res.writeHead(key === 'good' || counts.flaky >= 3 ? 200 : 500).end();
    });
    await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
    const address = receiver.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;
    let db: DB | undefined;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        db = openDb(join(directory, 'board.db')); runMigrations(db);
        const core = createCore(db);
        const notifier = new Notifier({ webhooks: [`${base}/good`, `${base}/flaky`],
          events: new Set(['blocked']), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0, maxAttempts: 3,
        }, { core, fetch, console: { log() {}, warn() {}, error() {} } });
        if (attempt === 0) {
          await notifier.tick();
          const task = core.createTask({ title: 'Local recovery fixture', spec: 'test', acceptanceCriteria: 'test' });
          core.updateStatus(task.key, 'queued', 'human'); core.claimNextTask();
          core.updateStatus(task.key, 'blocked', 'agent', 'test blocker');
        }
        await notifier.tick();
        if (attempt === 2) expect(core.listAllNotificationOutbox().map(o => o.state)).toEqual(['succeeded', 'succeeded']);
        db.close(); db = undefined;
      }
      expect(counts).toEqual({ good: 1, flaky: 3 });
    } finally {
      db?.close();
      await new Promise<void>((resolve, reject) => receiver.close(error => error ? reject(error) : resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('notifier removed notification addresses', () => {
  const quiet = { log() {}, warn() {}, error() {} };

  it('stops sending to a removed address after restart, keeps its row intact, and sends it once if configured again', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'af-notifier-'));
    const open = () => {
      const db = openDb(join(directory, 'board.db')); runMigrations(db);
      return { db, core: createCore(db) };
    };
    const a = 'http://a.invalid/hook';
    const b = 'http://b.invalid/hook';
    let db: DB | undefined;
    try {
      const firstRound: string[] = [];
      const failFetch: NotifyFetch = async (url) => { firstRound.push(url); return { ok: false, status: 500 }; };
      let board = open(); db = board.db;
      const baseCfg = { events: new Set<NotifyEvent>(['blocked']), pollMs: 1000, retryBaseMs: 0, retryMaxMs: 0, maxAttempts: 5 };
      const initial = new Notifier({ ...baseCfg, webhooks: [a, b] }, { core: board.core, fetch: failFetch, console: quiet });
      await initial.tick();
      const task = board.core.createTask({ title: 'Removed webhook fixture', spec: 'test', acceptanceCriteria: 'test' });
      board.core.updateStatus(task.key, 'queued', 'human'); board.core.claimNextTask();
      board.core.updateStatus(task.key, 'blocked', 'agent', 'test blocker');
      await initial.tick();
      expect(firstRound).toEqual([a, b]);
      db.close(); db = undefined;

      const afterRemove: string[] = [];
      const okFetch = (log: string[]): NotifyFetch => async (url) => { log.push(url); return { ok: true, status: 200 }; };
      board = open(); db = board.db;
      await new Notifier({ ...baseCfg, webhooks: [a] }, { core: board.core, fetch: okFetch(afterRemove), console: quiet }).tick();
      expect(afterRemove).toEqual([a]);
      const rowsAfterRemove = board.core.listAllNotificationOutbox();
      expect(rowsAfterRemove.find((r) => r.destination === a)).toMatchObject({ state: 'succeeded', attempts: 2 });
      expect(rowsAfterRemove.find((r) => r.destination === b)).toMatchObject({ state: 'failed', attempts: 1 });
      db.close(); db = undefined;

      const afterRestore: string[] = [];
      board = open(); db = board.db;
      const restored = new Notifier({ ...baseCfg, webhooks: [a, b] }, { core: board.core, fetch: okFetch(afterRestore), console: quiet });
      await restored.tick();
      await restored.tick();
      expect(afterRestore).toEqual([b]);
      const rowsAfterRestore = board.core.listAllNotificationOutbox();
      expect(rowsAfterRestore.find((r) => r.destination === a)).toMatchObject({ state: 'succeeded', attempts: 2 });
      expect(rowsAfterRestore.find((r) => r.destination === b)).toMatchObject({ state: 'succeeded', attempts: 2 });
    } finally {
      db?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('sends a configured address in the first round even behind more than 100 due rows of a removed address', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'af-notifier-'));
    const open = () => {
      const db = openDb(join(directory, 'board.db')); runMigrations(db);
      return { db, core: createCore(db) };
    };
    const removed = 'http://removed.invalid/hook';
    const kept = 'http://kept.invalid/hook';
    const past = '2000-01-01T00:00:00.000Z';
    let db: DB | undefined;
    try {
      let board = open(); db = board.db;
      board.core.captureNotifications({
        sourceCursor: 0, destinations: [removed], maxAttempts: 5, now: past,
        occurrences: Array.from({ length: 105 }, (_, i) => ({
          key: `old:${i}`, eventType: 'failed', reason: 'failed', target: 'AF-1', text: `old ${i}`,
        })),
      });
      board.core.captureNotifications({
        sourceCursor: 0, destinations: [kept], maxAttempts: 5, now: past,
        occurrences: [{ key: 'live:1', eventType: 'failed', reason: 'failed', target: 'AF-2', text: 'live' }],
      });
      db.close(); db = undefined;

      const sent: string[] = [];
      const fetch: NotifyFetch = async (url) => { sent.push(url); return { ok: true, status: 200 }; };
      board = open(); db = board.db;
      await new Notifier({ webhooks: [kept], events: new Set<NotifyEvent>(['failed']), pollMs: 1000 }, { core: board.core, fetch, console: quiet }).tick();
      expect(sent).toEqual([kept]);
      const removedRows = board.core.listAllNotificationOutbox().filter((r) => r.destination === removed);
      expect(removedRows).toHaveLength(105);
      expect(removedRows.every((r) => r.state === 'pending' && r.attempts === 0)).toBe(true);
    } finally {
      db?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('treats a one-character or path-case difference as another address on restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'af-notifier-'));
    const open = () => {
      const db = openDb(join(directory, 'board.db')); runMigrations(db);
      return { db, core: createCore(db) };
    };
    const past = '2000-01-01T00:00:00.000Z';
    let db: DB | undefined;
    try {
      let board = open(); db = board.db;
      board.core.captureNotifications({
        sourceCursor: 0, destinations: ['http://a.invalid/Hook', 'http://a.invalid/hook1'], maxAttempts: 5, now: past,
        occurrences: [{ key: 'diff:1', eventType: 'failed', reason: 'failed', target: 'AF-1', text: 'diff' }],
      });
      for (const row of board.core.listAllNotificationOutbox()) {
        board.core.settleNotificationOutbox(row.id, { ok: false, now: past, retryAt: past, error: '500' });
      }
      db.close(); db = undefined;

      const sent: string[] = [];
      const fetch: NotifyFetch = async (url) => { sent.push(url); return { ok: true, status: 200 }; };
      board = open(); db = board.db;
      await new Notifier({ webhooks: ['http://a.invalid/hook'], events: new Set<NotifyEvent>(['failed']), pollMs: 1000 }, { core: board.core, fetch, console: quiet }).tick();
      expect(sent).toEqual([]);
      expect(board.core.listAllNotificationOutbox().map((r) => ({ d: r.destination, s: r.state, a: r.attempts }))).toEqual([
        { d: 'http://a.invalid/Hook', s: 'failed', a: 1 },
        { d: 'http://a.invalid/hook1', s: 'failed', a: 1 },
      ]);
    } finally {
      db?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
