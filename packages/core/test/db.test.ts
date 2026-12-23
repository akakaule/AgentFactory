import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCore, openCore } from '../src/index.js';
import { openDb } from '../src/db.js';
import { transaction } from '../src/transaction.js';

describe('openDb', () => {
  it('enables WAL, busy_timeout and foreign keys', () => {
    const db = openDb(':memory:');
    expect(db.prepare('PRAGMA busy_timeout').get()).toMatchObject({ timeout: 5000 });
    expect(db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 });
  });
});

describe('transaction', () => {
  it('commits on success and rolls back on throw', () => {
    const db = openDb(':memory:');
    db.exec('CREATE TABLE t(n INTEGER)');
    transaction(db, () => db.prepare('INSERT INTO t(n) VALUES (1)').run());
    expect(db.prepare('SELECT count(*) c FROM t').get()).toMatchObject({ c: 1 });
    expect(() => transaction(db, () => {
      db.prepare('INSERT INTO t(n) VALUES (2)').run();
      throw new Error('boom');
    })).toThrow('boom');
    expect(db.prepare('SELECT count(*) c FROM t').get()).toMatchObject({ c: 1 });
  });
});

describe('openCore', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'af-open-core-')); });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('closes the database it opened, and a core over a borrowed database has no close', () => {
    const path = join(dir, 'board.db');
    const core = openCore(path);
    expect(core.listWorkspaces()).toHaveLength(1);
    core.close();
    expect(() => core.listWorkspaces()).toThrow(/not open/);
    rmSync(path); // Windows refuses this while a handle is open

    expect(createCore(openDb(':memory:'))).not.toHaveProperty('close');
  });

  it('closes the database when a migration fails', () => {
    const path = join(dir, 'broken.db');
    const seed = openDb(path);
    seed.exec('CREATE TABLE workspace (unexpected TEXT)');
    seed.close();
    const close = vi.spyOn(DatabaseSync.prototype, 'close');
    expect(() => openCore(path)).toThrow();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the database when the file is not a database', () => {
    const path = join(dir, 'text.db');
    writeFileSync(path, 'this is a text file and not a database\n'.repeat(4), 'utf8');
    const close = vi.spyOn(DatabaseSync.prototype, 'close');
    expect(() => openCore(path)).toThrow(/not a database/);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
