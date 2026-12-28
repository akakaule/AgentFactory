import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import { beginQuotaRead, getQuota, recordQuotaRead, setQuotaAlertAt } from '../src/quota.js';
import { setEngineSettings } from '../src/engineSettings.js';
import { getKv, setKv } from '../src/repo/kv.js';

const at = (minutes: number) => () => new Date(Date.UTC(2026, 11, 28, 8) + minutes * 60_000).toISOString();
const reading = (usedPercent: number, resetsAt: string | null = at(6000)()) => ({ windows: [{ pool: 'all models', minutes: 10080, usedPercent, resetsAt }], allowed: null });
const onlyClaude = () => { const db = makeTestDb(); setEngineSettings(db, { codex: { enabled: false } }); return db; };

describe('provider quota', () => {
  it('hands out one read at a time per computer, and none for an engine that is switched off', () => {
    const db = makeTestDb();
    expect(beginQuotaRead(db, 'one', at(0))).toEqual({ engine: 'claude', ticket: 1 });
    expect(beginQuotaRead(db, 'one', at(1))).toBeNull(); // the other supervisor on that computer
    expect(beginQuotaRead(db, 'two', at(1))).toEqual({ engine: 'claude', ticket: 1 });
    expect(recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 1, result: reading(7) }, at(1))).toBe(true);
    expect(beginQuotaRead(db, 'one', at(1))).toEqual({ engine: 'codex', ticket: 2 });
    expect(recordQuotaRead(db, { host: 'one', engine: 'codex', ticket: 2, result: { error: 'timeout' } }, at(1))).toBe(true);
    expect(beginQuotaRead(db, 'one', at(2))).toBeNull(); // both fresh; Antigravity is off
    expect(beginQuotaRead(db, 'one', at(11))).toEqual({ engine: 'claude', ticket: 3 });
  });

  it('frees a computer whose supervisor died during a read, and drops the late answer', () => {
    const db = onlyClaude();
    beginQuotaRead(db, 'one', at(0));
    expect(beginQuotaRead(db, 'one', at(2))).toEqual({ engine: 'claude', ticket: 2 });
    expect(recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 2, result: reading(40) }, at(2))).toBe(true);
    expect(recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 1, result: reading(10) }, at(3))).toBe(false);
    expect(recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 9, result: reading(10) }, at(3))).toBe(false); // never issued
    expect(getQuota(db, at(3)).entries[0]!.windows[0]!.usedPercent).toBe(40);
  });

  it('takes an answer only for the engine that was asked, and only while the read may still run', () => {
    const db = makeTestDb();
    beginQuotaRead(db, 'one', at(0));
    expect(recordQuotaRead(db, { host: 'one', engine: 'codex', ticket: 1, result: reading(1) }, at(0))).toBe(false);
    expect(recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 1, result: reading(1) }, at(60))).toBe(false);
    expect(getQuota(db, at(60)).entries).toEqual([]);
  });

  it('counts the age of a figure from the start of its read, and says until when it holds', () => {
    const db = onlyClaude();
    beginQuotaRead(db, 'one', at(0));
    recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 1, result: reading(1) }, at(1));
    expect(getQuota(db, at(1)).entries[0]).toMatchObject({ readAt: at(0)(), freshUntil: at(30)() });
    beginQuotaRead(db, 'one', at(10));
    recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 2, result: reading(1, at(20)()) }, at(10));
    expect(getQuota(db, at(11)).entries[0]).toMatchObject({ state: 'ok', freshUntil: at(20)() });
  });

  it('takes one computer for one, however its name is written', () => {
    const db = onlyClaude();
    beginQuotaRead(db, 'Desk', at(0));
    expect(beginQuotaRead(db, 'DESK', at(0))).toBeNull();
    expect(recordQuotaRead(db, { host: 'desk', engine: 'claude', ticket: 1, result: reading(1) }, at(0))).toBe(true);
  });

  it('reads unknown after a failure, but keeps the last figure with its time', () => {
    const db = onlyClaude();
    beginQuotaRead(db, 'one', at(0));
    recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 1, result: reading(40) }, at(0));
    expect(getQuota(db, at(1)).entries).toMatchObject([{ host: 'one', state: 'ok', error: null }]);
    beginQuotaRead(db, 'one', at(10));
    recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 2, result: { error: 'unrecognized' } }, at(10));
    expect(getQuota(db, at(10)).entries).toMatchObject([{ state: 'unknown', error: 'unrecognized', readAt: at(0)(), windows: [{ usedPercent: 40 }] }]);
  });

  it('reads unknown when the figure is old, and right after a window was reset, which is read again at once', () => {
    const db = onlyClaude();
    beginQuotaRead(db, 'one', at(0));
    recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 1, result: reading(99, at(5)()) }, at(0));
    expect(getQuota(db, at(4)).entries[0]!.state).toBe('ok');
    expect(getQuota(db, at(5)).entries[0]!.state).toBe('unknown');
    expect(beginQuotaRead(db, 'one', at(4))).toBeNull();
    expect(beginQuotaRead(db, 'one', at(5))).toEqual({ engine: 'claude', ticket: 2 });
    recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 2, result: reading(1) }, at(5));
    expect(getQuota(db, at(34)).entries[0]!.state).toBe('ok');
    expect(getQuota(db, at(35)).entries[0]!.state).toBe('unknown');
  });

  it('refuses everything but checked fields', () => {
    const db = onlyClaude();
    beginQuotaRead(db, 'one', at(0));
    const send = (result: unknown) => () => recordQuotaRead(db, { host: 'one', engine: 'claude', ticket: 1, result }, at(0));
    const [w] = reading(5).windows;
    expect(send({ ...reading(5), raw: 'text' })).toThrow();
    expect(send({ error: 'Could not open C:\\somewhere' })).toThrow();
    expect(send({ windows: [], allowed: null })).toThrow();
    expect(send({ windows: [w, w], allowed: null })).toThrow();
    expect(send({ windows: [{ ...w, usedPercent: 101 }], allowed: null })).toThrow();
    expect(send({ windows: [{ ...w, pool: 'C:\\some\\path' }], allowed: null })).toThrow();
    expect(getQuota(db, at(0)).entries).toEqual([]);
  });

  it('checks the alert limits, and falls back to 80 and 95 on damaged stored state', () => {
    const db = onlyClaude();
    expect(getQuota(db).alertAt).toEqual([80, 95]);
    expect(setQuotaAlertAt(db, { alertAt: [70, 90] })).toEqual([70, 90]);
    expect(() => setQuotaAlertAt(db, { alertAt: [90, 70] })).toThrow();
    expect(() => setQuotaAlertAt(db, { alertAt: [0, 90] })).toThrow();
    expect(getQuota(db).alertAt).toEqual([70, 90]);
    setKv(db, 'quota_settings', '{');
    setKv(db, 'provider_quota', '[');
    expect(getQuota(db)).toMatchObject({ alertAt: [80, 95], entries: [] });
    expect(getKv(db, 'provider_quota')).toBe('[');
  });
});
