import { describe, it, expect } from 'vitest';
import { createCore } from '../src/index.js';
import { authenticateToken } from '../src/ops/auth.js';
import { makeTestDb } from './helpers.js';

describe('token use bookkeeping', () => {
  it('records the last use at most once a minute, and still checks the token on every request', () => {
    const db = makeTestDb();
    const core = createCore(db);
    const { token } = core.createApiToken({ label: 'svc', isService: true });
    const lastUsed = () => (db.prepare('SELECT last_used_at AS at FROM api_token').get() as { at: string | null }).at;

    authenticateToken(db, token, () => '2026-01-01T00:00:00.000Z');
    expect(lastUsed()).toBe('2026-01-01T00:00:00.000Z');
    const stamp = core.getCacheStamp();
    expect(authenticateToken(db, token, () => '2026-01-01T00:00:59.000Z')).toMatchObject({ label: 'svc' });
    expect(lastUsed()).toBe('2026-01-01T00:00:00.000Z');
    expect(core.getCacheStamp()).toBe(stamp); // nothing written, so nothing cached is dropped

    authenticateToken(db, token, () => '2026-01-01T00:01:00.000Z');
    expect(lastUsed()).toBe('2026-01-01T00:01:00.000Z');

    db.exec('DELETE FROM api_token');
    expect(authenticateToken(db, token, () => '2026-01-01T00:01:01.000Z')).toBeNull();
  });

  it('keeps the later time when two processes check the same token at once', () => {
    const db = makeTestDb();
    const core = createCore(db);
    const { token } = core.createApiToken({ label: 'svc', isService: true });
    let stamp = '';
    // the clock is read after the token's row: another process checks the token in between
    const authed = authenticateToken(db, token, () => {
      authenticateToken(db, token, () => '2026-01-01T00:00:05.000Z');
      stamp = core.getCacheStamp();
      return '2026-01-01T00:00:00.000Z';
    });
    expect(authed).toMatchObject({ label: 'svc' });
    expect(db.prepare('SELECT last_used_at AS at FROM api_token').get()).toEqual({ at: '2026-01-01T00:00:05.000Z' });
    expect(core.getCacheStamp()).toBe(stamp);
  });
});
