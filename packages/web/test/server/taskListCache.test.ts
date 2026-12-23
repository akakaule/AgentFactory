import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCore, openCore, openDb, runMigrations, type Core } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

const newTask = (core: Core, title: string, extra: object = {}) =>
  core.createTask({ title, spec: 'S', acceptanceCriteria: 'A', ...extra });

afterEach(() => { vi.useRealTimers(); });

describe('the cached task list', () => {
  it('answers identical signed-in requests from one read', async () => {
    const core = openCore(':memory:');
    newTask(core, 'One');
    const { token } = core.createApiToken({ label: 'board', userId: core.createUser({ email: 'a@example.com', displayName: 'A' }).id });
    const listTasks = vi.spyOn(core, 'listTasks');
    const app = buildApp(core, { auth: { mode: 'token' } });
    const get = (auth: string) => app.request('/api/tasks', { headers: { authorization: `Bearer ${auth}` } });
    for (let i = 0; i < 3; i++) expect((await get(token)).status).toBe(200);
    expect(listTasks).toHaveBeenCalledTimes(1);
    expect((await get('wrong')).status).toBe(401);
  });

  it('sees a write made over another connection to the same database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-list-'));
    const file = join(dir, 'board.db');
    const dbs = [openDb(file), openDb(file)] as const;
    runMigrations(dbs[0]);
    const [board, other] = [createCore(dbs[0]), createCore(dbs[1])];
    try {
      const app = buildApp(board);
      const titles = async () => ((await (await app.request('/api/tasks')).json()) as Array<{ title: string }>).map((t) => t.title);
      newTask(board, 'From the board');
      expect(await titles()).toEqual(['From the board']);
      newTask(other, 'From a worker');
      expect(await titles()).toEqual(['From the board', 'From a worker']);
    } finally {
      for (const db of dbs) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps each filter and projection apart', async () => {
    const core = openCore(':memory:');
    const long = `${'x'.repeat(400)} end`;
    const a = newTask(core, 'Backlog', { spec: long });
    core.updateStatus(newTask(core, 'Queued').key, 'queued', 'human');
    const app = buildApp(core);
    const get = async (q: string) => (await (await app.request(`/api/tasks${q}`)).json()) as Array<Record<string, unknown>>;
    const full = await get('');
    const summary = await get('?summary=true');
    expect((await get('?status=queued')).map((t) => t['title'])).toEqual(['Queued']);
    expect(full[0]).toMatchObject({ key: a.key, spec: long });
    // the trimmed list differs from the full one in these fields and no others
    const trimmed = new Set(['spec', 'acceptanceCriteria', 'resultSummary', 'aiReview']);
    const rest = (t: Record<string, unknown>) => Object.fromEntries(Object.entries(t).filter(([k]) => !trimmed.has(k)));
    expect(summary.map(rest)).toEqual(full.map(rest));
  });

  it('does not keep reporting a dispatcher ready that expired while the list was built', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
    const core = openCore(':memory:');
    core.updateStatus(newTask(core, 'Bound', { targetHost: 'ws1' }).key, 'queued', 'human');
    core.recordSupervisorHeartbeat({ name: 'd1', kind: 'dispatcher', workspaces: [], inFlight: 0, capacity: 1, pollSeconds: 5, host: 'ws1' });
    const list = core.listTasks;
    let buildTakes = 3_600_000; // long enough for the dispatcher to expire before the list is stored
    core.listTasks = ((opts) => { const r = list(opts); vi.setSystemTime(Date.now() + buildTakes); buildTakes = 0; return r; }) as typeof list;
    const app = buildApp(core);
    const ready = async () => ((await (await app.request('/api/tasks')).json()) as Array<{ hostHold: { ready: boolean } }>)[0]!.hostHold.ready;
    expect(await ready()).toBe(true);
    expect(await ready()).toBe(false);
  });

  it('rebuilds after a few seconds even when nothing was written', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
    const core = openCore(':memory:');
    const listTasks = vi.spyOn(core, 'listTasks');
    const app = buildApp(core);
    await app.request('/api/tasks');
    vi.setSystemTime(new Date('2026-01-01T00:00:04Z'));
    await app.request('/api/tasks');
    expect(listTasks).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-01-01T00:00:06Z'));
    await app.request('/api/tasks');
    expect(listTasks).toHaveBeenCalledTimes(2);
  });
});

describe('what the answers carry', () => {
  it('names the board version the tasks and workspaces were read at, also on a 304', async () => {
    const core = openCore(':memory:');
    newTask(core, 'One');
    const app = buildApp(core);
    const res = await app.request('/api/tasks?summary=true');
    expect(res.headers.get('x-board-version')).toBe(core.getVersion());
    const again = await app.request('/api/tasks?summary=true', { headers: { 'if-none-match': res.headers.get('etag')! } });
    expect(again.status).toBe(304);
    expect(again.headers.get('x-board-version')).toBe(core.getVersion());
    expect((await app.request('/api/workspaces')).headers.get('x-board-version')).toBe(core.getVersion());
  });

  it('compresses only the list it keeps, and says that the encoding varies', async () => {
    const core = openCore(':memory:');
    const { key } = newTask(core, 'Big', { spec: 'word '.repeat(5000) });
    const app = buildApp(core);
    const br = { headers: { 'accept-encoding': 'br' } };
    expect((await app.request('/api/tasks', br)).headers.get('content-encoding')).toBe('br');
    expect((await app.request('/api/tasks')).headers.get('vary')).toBe('Accept-Encoding');
    expect((await app.request(`/api/tasks/${key}`, br)).headers.get('content-encoding')).toBeNull();
  });
});
