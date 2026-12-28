import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import { beginQuotaRead, getQuota, getQuotaFallbacks, recordQuotaRead, setQuotaAlertAt, setQuotaFallbacks, setQuotaWaits } from '../src/quota.js';
import { chooseModelForQuota } from '../src/quotaChoice.js';
import { defaultEngineSettings, setEngineSettings } from '../src/engineSettings.js';
import { getKv, setKv } from '../src/repo/kv.js';
import { createCore } from '../src/index.js';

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

  it('stores workspace fallbacks alongside alertAt, validates model ids, and refuses unknown workspaces', () => {
    const db = makeTestDb();
    setQuotaAlertAt(db, { alertAt: [75, 90] });
    expect(setQuotaFallbacks(db, {
      workspace: 'default',
      fallbacks: [{ engine: 'claude', model: 'claude-opus-5-6', effort: 'high' }, { engine: 'codex', model: 'gpt-6.3-astra' }],
    })).toEqual({ default: [{ engine: 'claude', model: 'claude-opus-5-6', effort: 'high' }, { engine: 'codex', model: 'gpt-6.3-astra' }] });
    // alertAt and fallbacks preserve each other on write
    expect(getQuota(db).alertAt).toEqual([75, 90]);
    setQuotaAlertAt(db, { alertAt: [80, 95] });
    expect(getQuotaFallbacks(db)).toEqual({ default: [{ engine: 'claude', model: 'claude-opus-5-6', effort: 'high' }, { engine: 'codex', model: 'gpt-6.3-astra' }] });
    // invalid model id (same rule as Agents > Models) and duplicates refused
    expect(() => setQuotaFallbacks(db, { workspace: 'default', fallbacks: [{ engine: 'claude', model: 'bad model id' }] })).toThrow();
    expect(() => setQuotaFallbacks(db, { workspace: 'default', fallbacks: [{ engine: 'claude', model: 'claude-opus-5-6' }, { engine: 'claude', model: 'claude-opus-5-6' }] })).toThrow();
    expect(() => setQuotaFallbacks(db, { workspace: 'missing', fallbacks: [{ engine: 'claude' }] })).toThrow(/unknown workspace/);
    // clearing removes the workspace key
    expect(setQuotaFallbacks(db, { workspace: 'default', fallbacks: [] })).toEqual({});
  });

  it('stores fallbacks in their own app_kv key so an older board saving alertAt cannot erase them', () => {
    const db = makeTestDb();
    setQuotaFallbacks(db, { workspace: 'default', fallbacks: [{ engine: 'codex', model: 'gpt-6.3-astra' }] });
    // simulate an older board overwriting quota_settings with { alertAt } only
    setKv(db, 'quota_settings', JSON.stringify({ alertAt: [70, 90] }));
    expect(getQuotaFallbacks(db)).toEqual({ default: [{ engine: 'codex', model: 'gpt-6.3-astra' }] });
  });

  it('evaluates each window reset independently and checks waits against their own pool and live executions', () => {
    const db = onlyClaude();
    const core = createCore(db);
    const t = core.createTask({ title: 'Pool wait', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');

    // 5h window resets at +5m while weekly stays 100% until +120m -> entry stays ok at +6m
    beginQuotaRead(db, 'pc1', at(0));
    recordQuotaRead(db, {
      host: 'pc1', engine: 'claude', ticket: 1,
      result: {
        allowed: null,
        windows: [
          { pool: 'all models', minutes: 300, usedPercent: 20, resetsAt: at(5)() },
          { pool: 'Sonnet only', minutes: 10080, usedPercent: 100, resetsAt: at(120)() },
          { pool: 'Opus only', minutes: 10080, usedPercent: 100, resetsAt: at(120)() },
        ],
      },
    }, at(0));
    expect(getQuota(db, at(6)).entries[0]!.state).toBe('ok');

    // wait for Sonnet only disappears when Sonnet drops to 1% even though Opus is still 100%
    setQuotaWaits(db, { host: 'pc1', role: 'worker', workspace: 'default', waits: [{ taskKey: t.key, engine: 'claude', pool: 'Sonnet only', resetsAt: at(120)() }] }, at(6));
    expect(getQuota(db, at(7)).waits).toHaveLength(1);
    beginQuotaRead(db, 'pc1', at(10));
    recordQuotaRead(db, {
      host: 'pc1', engine: 'claude', ticket: 2,
      result: {
        allowed: null,
        windows: [
          { pool: 'Sonnet only', minutes: 10080, usedPercent: 1, resetsAt: at(120)() },
          { pool: 'Opus only', minutes: 10080, usedPercent: 100, resetsAt: at(120)() },
        ],
      },
    }, at(10));
    expect(getQuota(db, at(11)).waits).toEqual([]);

    // a wait is hidden while another host has a live execution on that task
    setQuotaWaits(db, { host: 'pc1', role: 'worker', workspace: 'default', waits: [{ taskKey: t.key, engine: 'claude', pool: 'Opus only', resetsAt: at(120)() }] }, at(11));
    expect(getQuota(db, at(12)).waits).toHaveLength(1);
    core.reserveExecution(t.key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true });
    expect(getQuota(db, at(12)).waits).toEqual([]);
  });

  it('records waits without touching task.updated_at and drops them when their cause ends', () => {
    const db = onlyClaude();
    const core = createCore(db);
    const t = core.createTask({ title: 'Queued work', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    const updatedBefore = core.getTask(t.key).updatedAt;

    beginQuotaRead(db, 'pc1', at(0));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 1, result: reading(100, at(20)()) }, at(0));
    setQuotaWaits(db, {
      host: 'pc1', role: 'worker', workspace: 'default',
      waits: [{ taskKey: t.key, engine: 'claude', pool: 'all models', resetsAt: at(20)() }],
    }, at(1));

    // task.updated_at is untouched
    expect(core.getTask(t.key).updatedAt).toBe(updatedBefore);
    // visible while queued, before reset and within 30 minutes
    expect(getQuota(db, at(5)).waits).toMatchObject([{ host: 'pc1', taskKey: t.key, role: 'worker', engine: 'claude', pool: 'all models', resetsAt: at(20)() }]);
    // gone once reset passes
    expect(getQuota(db, at(20)).waits).toEqual([]);
    // gone once a newer reading is below 100%
    beginQuotaRead(db, 'pc1', at(10));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 2, result: reading(50, at(60)()) }, at(10));
    expect(getQuota(db, at(11)).waits).toEqual([]);
    // re-exhaust and check report age > 30 minutes drops wait
    beginQuotaRead(db, 'pc1', at(25));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 3, result: reading(100, at(200)()) }, at(25));
    setQuotaWaits(db, { host: 'pc1', role: 'worker', workspace: 'default', waits: [{ taskKey: t.key, engine: 'claude', pool: 'all models', resetsAt: at(200)() }] }, at(40));
    expect(getQuota(db, at(54)).waits).toHaveLength(1);
    expect(getQuota(db, at(55)).waits).toEqual([]); // report readAt=25 is 30m old
    // gone once task leaves queued
    beginQuotaRead(db, 'pc1', at(60));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 4, result: reading(100, at(200)()) }, at(60));
    setQuotaWaits(db, { host: 'pc1', role: 'worker', workspace: 'default', waits: [{ taskKey: t.key, engine: 'claude', pool: 'all models', resetsAt: at(200)() }] }, at(61));
    expect(getQuota(db, at(62)).waits).toHaveLength(1);
    core.claimNextTask({ taskKey: t.key, claimedBy: 'w1' });
    expect(getQuota(db, at(62)).waits).toEqual([]);
  });

  it('drops review waits once a review comment lands', () => {
    const db = onlyClaude();
    const core = createCore(db);
    const t = core.createTask({ title: 'Review work', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ taskKey: t.key, claimedBy: 'w1' });
    core.submitResult(t.key, { summary: 'done' });

    beginQuotaRead(db, 'pc1', at(0));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 1, result: reading(100, at(60)()) }, at(0));
    setQuotaWaits(db, {
      host: 'pc1', role: 'review', workspace: 'default',
      waits: [{ taskKey: t.key, engine: 'claude', pool: 'all models', resetsAt: at(60)() }],
    }, at(1));
    expect(getQuota(db, at(2)).waits).toMatchObject([{ taskKey: t.key, role: 'review' }]);
    core.addComment(t.key, { actor: 'agent', body: 'ai-review/v1 - 1 finding (claude)\nsummary\n```json\n{"reviewer":"claude","verdict":"findings","findings":[{"severity":"warning","title":"check"}]}\n```' });
    expect(getQuota(db, at(2)).waits).toEqual([]);
    // after a new submission the old review is superseded and the wait shows again
    core.reviewRequestChanges(t.key, { feedback: 'fix it' });
    core.claimNextTask({ taskKey: t.key, claimedBy: 'w2' });
    core.submitResult(t.key, { summary: 'fixed' });
    expect(getQuota(db, at(2)).waits).toMatchObject([{ taskKey: t.key, role: 'review' }]);
  });

  it('stores author models and active quota switch on task_execution beyond 50 activities, keeping worker switch visible in review', () => {
    const db = makeTestDb();
    const core = createCore(db);
    const t = core.createTask({ title: 'Switched work', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    const exec = core.reserveExecution(t.key, {
      operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true,
      profile: {
        engine: 'claude', model: 'claude-opus-5-6',
        switchedFrom: { engine: 'antigravity', model: 'gemini-4-neon' },
        resetsAt: at(60)(),
      },
    })!;
    core.claimNextTask({ taskKey: t.key, claimedBy: 'default#AF-1-a1', executionId: exec.id });
    for (let i = 0; i < 60; i++) core.addComment(t.key, { actor: 'agent', body: `note ${i}`, executionId: exec.id });
    const detail = core.getTask(t.key);
    expect(detail.authorModels).toMatchObject({ models: [{ engine: 'claude', model: 'claude-opus-5-6' }], hasUnknown: false });
    expect(detail.quotaSwitch).toEqual({
      engine: 'claude', model: 'claude-opus-5-6', fromEngine: 'antigravity', fromModel: 'gemini-4-neon', role: 'worker', resetsAt: at(60)(),
    });
    expect(core.listTasks()[0]!.quotaSwitch).toEqual(detail.quotaSwitch);
    // once submitted to in_review, the approver still sees the worker switch until a switched review overrides it
    core.submitResult(t.key, { summary: 'done', executionId: exec.id });
    expect(core.getTask(t.key).quotaSwitch).toEqual(detail.quotaSwitch);
    expect(core.listTasks()[0]!.quotaSwitch).toEqual(detail.quotaSwitch);

    // a switched review on submission 1 shows while submission 1 is current, then disappears after resubmission (submission 2)
    const rev1 = core.reserveExecution(t.key, {
      operation: 'reviewer:implementation', maxAttempts: 2, owner: 'default#reviewer', startImmediately: true,
      profile: { engine: 'codex', model: 'gpt-6.3-astra', switchedFrom: { engine: 'claude', model: 'claude-sonnet-5-6' }, resetsAt: at(60)() },
    })!;
    expect(core.getTask(t.key).quotaSwitch).toMatchObject({ role: 'review', engine: 'codex' });
    core.settleRetry(rev1.id, { state: 'succeeded' });
    core.reviewRequestChanges(t.key, { feedback: 'revise' });
    // a failed switched worker launch that never claimed is NOT counted as an author or switch chip
    const failExec = core.reserveExecution(t.key, {
      operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true,
      profile: { engine: 'codex', model: 'gpt-6.3-astra', switchedFrom: { engine: 'claude', model: 'claude-opus-5-6' }, resetsAt: at(60)() },
    })!;
    core.settleRetry(failExec.id, { state: 'failed', reason: 'spawn failed' });
    expect(core.getTask(t.key).authorModels?.models.some((m) => m.engine === 'codex')).toBe(false);
    expect(core.getTask(t.key).authorModels?.switched?.some((m) => m.engine === 'codex')).toBe(false);
    // next worker runs normally and submits submission 2 -> neither old review switch nor failed worker switch appears
    const normExec = core.reserveExecution(t.key, {
      operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true,
      profile: { engine: 'antigravity', model: 'gemini-4-neon' },
    })!;
    core.claimNextTask({ taskKey: t.key, claimedBy: 'default#AF-1-a2', executionId: normExec.id });
    core.submitResult(t.key, { summary: 'v2', executionId: normExec.id });
    expect(core.getTask(t.key).quotaSwitch).toBeNull();
  });

  it('keeps the last date with its old reading time on dateless reads, clears on later date or post-end quota, and forgets at 7 days', () => {
    const db = onlyClaude();
    const ahead = at(3 * 24 * 60)(); // 3 days ahead
    beginQuotaRead(db, 'pc1', at(0));
    expect(recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 1, result: reading(9), loginExpiresAt: ahead }, at(0))).toBe(true);
    // dateless read while still ahead keeps the date with its old reading time (0), so it still ages out at +30m
    beginQuotaRead(db, 'pc1', at(10));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 2, result: reading(10) }, at(10));
    expect(getQuota(db, at(29)).entries[0]).toMatchObject({ state: 'ok', loginExpiresAt: ahead, loginFreshUntil: at(30)() });
    expect(getQuota(db, at(30)).entries[0]).toMatchObject({ state: 'ok', loginExpiresAt: null, loginFreshUntil: null });

    // ticket starts 3s before expiry and finishes without a date -> expiry is NOT erased, so ended warning shows
    const endAt = new Date(Date.parse(at(50)()) + 3_000).toISOString();
    beginQuotaRead(db, 'pc1', at(40));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 3, result: reading(9), loginExpiresAt: endAt }, at(40));
    beginQuotaRead(db, 'pc1', at(50));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 4, result: reading(9) }, () => new Date(Date.parse(at(50)()) + 8_000).toISOString());
    expect(getQuota(db, () => new Date(Date.parse(at(50)()) + 8_000).toISOString()).entries[0]).toMatchObject({ loginExpiresAt: endAt });

    // failed read after end keeps ended, even beyond 30m
    beginQuotaRead(db, 'pc1', at(60));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 5, result: { error: 'failed' } }, at(60));
    expect(getQuota(db, at(120)).entries[0]).toMatchObject({ state: 'unknown', loginExpiresAt: endAt });

    // successful quota read after end (without a date) clears ended (sign-in evidently works)
    beginQuotaRead(db, 'pc1', at(130));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 6, result: reading(5) }, at(130));
    expect(getQuota(db, at(131)).entries[0]).toMatchObject({ state: 'ok', loginExpiresAt: null });

    // later date replaces ended too
    const renewed = at(30 * 24 * 60)();
    beginQuotaRead(db, 'pc1', at(140));
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 7, result: reading(5), loginExpiresAt: renewed }, at(140));
    expect(getQuota(db, at(141)).entries[0]).toMatchObject({ state: 'ok', loginExpiresAt: renewed });

    // computer unseen for exactly 7 days is forgotten completely
    expect(getQuota(db, at(140 + 7 * 24 * 60)).entries).toEqual([]);
  });

  it('stays compatible with old stored documents and old supervisors, refuses invalid dates, and never refuses starts', () => {
    const db = onlyClaude();
    // old stored document without loginExpiresAt / loginReadAt
    setKv(db, 'provider_quota', JSON.stringify({
      legacy: { issued: 1, pending: null, engines: { claude: { checkedAt: at(0)(), error: null, readAt: at(0)(), reading: reading(12) } } },
    }));
    expect(getQuota(db, at(1)).entries[0]).toMatchObject({ host: 'legacy', state: 'ok', loginExpiresAt: null });

    // invalid loginExpiresAt or extra fields refused
    beginQuotaRead(db, 'pc1', at(0));
    expect(() => recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 1, result: reading(5), loginExpiresAt: 'not-a-date' }, at(0))).toThrow();
    expect(() => recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 1, result: reading(5), email: 'alex@example.test' }, at(0))).toThrow();

    // ended sign-in never refuses worker/review starts
    recordQuotaRead(db, { host: 'pc1', engine: 'claude', ticket: 1, result: reading(5), loginExpiresAt: at(-60)() }, at(0));
    const choice = chooseModelForQuota({
      role: 'worker', configured: [{ engine: 'claude' }], engines: defaultEngineSettings(),
      entries: getQuota(db, at(1)).entries, host: 'pc1', fallbacks: [{ engine: 'codex' }], exclude: [], now: Date.parse(at(1)()),
    });
    expect(choice).toMatchObject({ kind: 'run', profiles: [{ engine: 'claude' }] });
  });
});
