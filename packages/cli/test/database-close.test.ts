import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCore, openDb, runMigrations } from '@agentfactory/core';
import { runDoctor } from '../src/commands/doctor.js';
import { runInit } from '../src/commands/init.js';
import { runStatus } from '../src/commands/lifecycle.js';

/**
 * Every core the commands open, with its close counted. `failing` names one op that throws; `old`
 * hands out the core of a build from before cores had a close.
 */
const db = vi.hoisted(() => ({
  closes: [] as Array<() => number>,
  failing: null as string | null,
  old: false,
  leftOpen: [] as Array<() => void>,
}));

vi.mock('@agentfactory/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agentfactory/core')>();
  return {
    ...actual,
    openCore: (...args: Parameters<typeof actual.openCore>) => {
      const { close: closeReal, ...core } = actual.openCore(...args);
      if (db.old) {
        db.leftOpen.push(closeReal);
        return core;
      }
      const close = vi.fn(closeReal);
      db.closes.push(() => close.mock.calls.length);
      const broken = db.failing === null ? {} : { [db.failing]: () => { throw new Error('database is locked'); } };
      return { ...core, ...broken, close };
    },
  };
});

const tools = { git: '/usr/bin/git', claude: '/usr/bin/claude', codex: null, agy: null };

describe('a command closes the database it opens', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'af-cli-close-'));
    env = { AGENTFACTORY_DB: join(dir, 'board.db'), PORT: '1' };
    db.closes = [];
    db.failing = null;
    db.old = false;
  });
  afterEach(() => {
    for (const close of db.leftOpen.splice(0)) close();
    // On Windows this fails while a command still holds the database.
    rmSync(dir, { recursive: true, force: true });
  });

  const seed = () => {
    const board = openDb(join(dir, 'board.db'));
    runMigrations(board);
    board.close();
  };
  const closes = () => db.closes.map((count) => count());
  const init = () => runInit({
    rootDir: dir,
    prompter: {
      ask: async (question, fallback) => (/email/i.test(question) ? 'dev@example.com' : fallback),
      confirm: async () => true,
      close() {},
    },
    tools,
    env: {},
    log: () => {},
  });
  const doctor = () => runDoctor({ rootDir: dir, env, tools, probePort: false, platform: 'linux', log: () => {} });
  const status = () => runStatus({ rootDir: dir, env, log: () => {} });

  it('init, after it minted a login token', async () => {
    expect((await init()).mintedToken).toBeTruthy();
    expect(closes()).toEqual([1]);
  });

  it('init, when minting the token fails', async () => {
    db.failing = 'createApiToken';
    await expect(init()).rejects.toThrow('database is locked');
    expect(closes()).toEqual([1]);
  });

  it('doctor, after it counted the workspaces', async () => {
    seed();
    const report = await doctor();
    expect(report.checks.find((c) => c.id === 'database')).toMatchObject({ status: 'ok' });
    expect(closes()).toEqual([1]);
  });

  it('doctor, when the database cannot be read', async () => {
    seed();
    db.failing = 'listWorkspaces';
    const report = await doctor();
    expect(report.checks.find((c) => c.id === 'database')).toMatchObject({ status: 'fail', detail: expect.stringContaining('database is locked') });
    expect(closes()).toEqual([1]);
  });

  it('status, after it read the heartbeats', async () => {
    seed();
    await status();
    expect(closes()).toEqual([1]);
  });

  it('status, when the heartbeats cannot be read', async () => {
    seed();
    db.failing = 'listSupervisors';
    expect((await status()).length).toBeGreaterThan(0);
    expect(closes()).toEqual([1]);
  });

  // The CLI runs from source against the compiled core: after a pull and before the rebuild, the old one.
  describe('with a compiled core from before cores had a close', () => {
    beforeEach(() => { db.old = true; });

    it('init still hands over the token it minted', async () => {
      expect((await init()).mintedToken).toBeTruthy();
    });

    it('doctor reports the database once, as ok', async () => {
      seed();
      const report = await doctor();
      expect(report.checks.filter((c) => c.id === 'database').map((c) => c.status)).toEqual(['ok']);
    });

    it('status still reads the heartbeats', async () => {
      const board = openDb(join(dir, 'board.db'));
      runMigrations(board);
      createCore(board).recordSupervisorHeartbeat({ name: 'watcher', kind: 'watcher', workspaces: [], inFlight: 0, capacity: 1 });
      board.close();
      expect((await status()).find((r) => r.name === 'watcher')?.detail).toContain('heartbeat');
    });
  });
});
