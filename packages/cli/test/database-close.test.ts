import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, runMigrations } from '@agentfactory/core';
import { runDoctor } from '../src/commands/doctor.js';
import { runInit } from '../src/commands/init.js';
import { runStatus } from '../src/commands/lifecycle.js';

/** Every core the commands open, with its close counted. `failing` names one op that throws. */
const db = vi.hoisted(() => ({ closes: [] as Array<() => number>, failing: null as string | null }));

vi.mock('@agentfactory/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agentfactory/core')>();
  return {
    ...actual,
    openCore: (...args: Parameters<typeof actual.openCore>) => {
      const core = actual.openCore(...args);
      const close = vi.fn(() => core.close());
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
  });
  // On Windows this fails while a command still holds the database.
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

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
  const doctor = () => runDoctor({ rootDir: dir, env, tools, probePort: false, log: () => {} });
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
});
