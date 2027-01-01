import { describe, it, expect } from 'vitest';
import { Dispatcher } from '../src/dispatcher.js';
import { parseConfig } from '../src/config.js';
import { makeCore, makeConfig, makeDeps, makeFakeConsole, makeFakeSpawn, seedQueued, seedQueuedStage } from './helpers.js';

describe('worker start failures', () => {
  it('missing Codex spends attempts (1/2, 2/2 skip-listed), stops retrying, and starts no process', async () => {
    const core = makeCore();
    const key = seedQueuedStage(core, 'ws', 'Plan work', 'plan');
    const fake = makeFakeSpawn();
    const log = makeFakeConsole();
    const cfg = parseConfig({ db: ':memory:', workspaces: ['ws'], maxAttempts: 2, stageEngines: { plan: 'codex' } });
    const deps = {
      ...makeDeps(core, fake.spawn, { console: log }),
      resolveCodex: () => { throw new Error('Codex CLI not found; install it or set AGENTFACTORY_CODEX_BIN'); },
    };
    const d = new Dispatcher(cfg, deps);

    await d.tick();
    expect(core.getTask(key).failure).toMatchObject({
      source: 'dispatcher', reason: 'crashed', attempt: 1, maxAttempts: 2, skipListed: false,
      detail: 'Codex CLI not found; install it or set AGENTFACTORY_CODEX_BIN',
    });
    expect(fake.calls).toHaveLength(0);

    await d.tick();
    expect(core.getTask(key).failure).toMatchObject({ attempt: 2, maxAttempts: 2, skipListed: true });
    expect(d.isSkipListed(key)).toBe(true);
    const notesAfterTwo = core.getTask(key).activity.filter((a) => a.type === 'comment').length;

    await d.tick();
    expect(core.getTask(key).failure).toMatchObject({ attempt: 2, skipListed: true });
    expect(core.getTask(key).activity.filter((a) => a.type === 'comment')).toHaveLength(notesAfterTwo);
    expect(fake.calls).toHaveLength(0);
    d.stop();
  });

  it.each(['claude', 'codex'] as const)('spawn throwing for %s spends attempts, skip-lists, removes temp files, and closes logs', async (engine) => {
    const core = makeCore();
    const key = seedQueuedStage(core, 'ws', 'Throw on spawn', 'implementation');
    const log = makeFakeConsole();
    const written: string[] = [];
    const removed: string[] = [];
    let openedLogs = 0;
    let endedLogs = 0;
    let spawnCalls = 0;
    const cfg = parseConfig({ db: ':memory:', workspaces: ['ws'], maxAttempts: 2, stageEngines: { implementation: engine } });
    const deps = {
      ...makeDeps(core, () => {
        spawnCalls += 1;
        throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });
      }, {
        console: log,
        writeMcp: (p) => void written.push(p),
        removeFile: (p) => void removed.push(p),
      }),
      openLog: () => {
        openedLogs += 1;
        return { write: () => {}, end: () => { endedLogs += 1; } };
      },
    };
    const d = new Dispatcher(cfg, deps);

    await d.tick();
    expect(core.getTask(key).failure).toMatchObject({ attempt: 1, maxAttempts: 2, skipListed: false, detail: `could not start ${engine}: EACCES` });
    expect(removed).toEqual(written);
    expect(endedLogs).toBe(openedLogs);

    await d.tick();
    expect(core.getTask(key).failure).toMatchObject({ attempt: 2, maxAttempts: 2, skipListed: true });
    expect(removed).toEqual(written);
    expect(endedLogs).toBe(openedLogs);

    await d.tick();
    expect(spawnCalls).toBe(2);
    expect(d.runningCount()).toBe(0);
    d.stop();
  });

  it('continues the round to the next task in the same workspace and to the next workspace after a start throw', async () => {
    const core = makeCore('ws1', '/repo/ws1');
    core.createWorkspace({ name: 'ws2', repoPath: '/repo/ws2' });
    const k1 = seedQueuedStage(core, 'ws1', 'Failing codex', 'plan');
    const k2 = seedQueuedStage(core, 'ws1', 'Healthy claude in ws1', 'description');
    const k3 = seedQueuedStage(core, 'ws2', 'Healthy claude in ws2', 'description');
    const fake = makeFakeSpawn();
    const cfg = parseConfig({
      db: ':memory:', workspaces: ['ws1', 'ws2'], maxConcurrent: 2, maxAttempts: 2,
      stageEngines: { plan: 'codex', description: 'claude' },
    });
    const deps = {
      ...makeDeps(core, fake.spawn, { console: makeFakeConsole() }),
      resolveCodex: () => { throw new Error('Codex CLI not found'); },
    };
    const d = new Dispatcher(cfg, deps);

    await d.tick();
    expect(core.getTask(k1).failure).toMatchObject({ attempt: 1, maxAttempts: 2 });
    expect(fake.calls.map((c) => c.req.env['AGENTFACTORY_TASK_KEY'])).toEqual([k2, k3]);
    d.stop();
  });

  it.each(['resolveAgentPrompt', 'resolveGitAuth'] as const)('board error in %s refunds the attempt, posts no note, and starts the next task', async (failingMethod) => {
    const core = makeCore();
    const k1 = seedQueued(core, 'ws', 'First task');
    const k2 = seedQueued(core, 'ws', 'Second task');
    const fake = makeFakeSpawn();
    const log = makeFakeConsole();
    let failedOnce = false;
    const flakyCore = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === failingMethod) {
          return (...args: unknown[]) => {
            if (!failedOnce) {
              failedOnce = true;
              throw new Error(`board 503 during ${failingMethod}`);
            }
            return (target[prop] as (...a: unknown[]) => unknown)(...args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const d = new Dispatcher(makeConfig({ maxConcurrent: 2, maxAttempts: 2 }), makeDeps(flakyCore, fake.spawn, { console: log }));

    await d.tick();
    expect(core.getTask(k1).failure).toBeNull();
    expect(core.getRetryBudget(k1, 'dispatcher:implementation')?.attemptsUsed ?? 0).toBe(0);
    expect(log.warnings.some((w) => w.includes(k1) && w.includes('board 503'))).toBe(true);
    expect(fake.calls.map((c) => c.req.env['AGENTFACTORY_TASK_KEY'])).toEqual([k2]);
    d.stop();
  });

  it('ENOSPC while writing the config file removes the registered temp file, refunds the attempt without a note, and continues the round', async () => {
    const core = makeCore();
    const k1 = seedQueued(core, 'ws', 'Disk full task');
    const k2 = seedQueued(core, 'ws', 'Next task');
    const fake = makeFakeSpawn();
    const log = makeFakeConsole();
    const removed: string[] = [];
    let attemptedPath = '';
    const d = new Dispatcher(makeConfig({ maxConcurrent: 2, maxAttempts: 2 }), makeDeps(core, fake.spawn, {
      console: log,
      writeMcp: (p) => {
        if (!attemptedPath) {
          attemptedPath = p;
          throw Object.assign(new Error('ENOSPC: no space left, token=secret-disk-tok'), { code: 'ENOSPC' });
        }
      },
      removeFile: (p) => void removed.push(p),
    }));

    await d.tick();
    expect(removed).toEqual([attemptedPath]);
    expect(core.getTask(k1).failure).toBeNull();
    expect(core.getRetryBudget(k1, 'dispatcher:implementation')?.attemptsUsed ?? 0).toBe(0);
    expect(log.warnings.some((w) => w.includes(k1) && w.includes('could not start claude: ENOSPC'))).toBe(true);
    expect(log.warnings.join('\n')).not.toContain('secret-disk-tok');
    expect(fake.calls.map((c) => c.req.env['AGENTFACTORY_TASK_KEY'])).toEqual([k2]);
    d.stop();
  });

  it.each(['EMFILE', 'ENFILE', 'ENOMEM', 'EAGAIN'] as const)('host shortage %s refunds the attempt without a note and continues', async (code) => {
    const core = makeCore();
    const k1 = seedQueued(core, 'ws', 'Host shortage');
    const k2 = seedQueued(core, 'ws', 'Next task');
    const fake = makeFakeSpawn();
    const log = makeFakeConsole();
    let failed = false;
    const d = new Dispatcher(makeConfig({ maxConcurrent: 2, maxAttempts: 2 }), makeDeps(core, (req) => {
      if (!failed) {
        failed = true;
        throw Object.assign(new Error(`${code}: secret-env-tok`), { code });
      }
      return fake.spawn(req);
    }, { console: log }));

    await d.tick();
    expect(core.getTask(k1).failure).toBeNull();
    expect(core.getRetryBudget(k1, 'dispatcher:implementation')?.attemptsUsed ?? 0).toBe(0);
    expect(log.warnings.some((w) => w.includes(`could not start claude: ${code}`))).toBe(true);
    expect(log.warnings.join('\n')).not.toContain('secret-env-tok');
    expect(fake.calls.map((c) => c.req.env['AGENTFACTORY_TASK_KEY'])).toEqual([k2]);
    d.stop();
  });

  it('notes an error with a code by code only (keeping tokens out of note and log) and caps codeless messages to first line <= 300 chars', async () => {
    const core = makeCore();
    const kCode = seedQueuedStage(core, 'ws', 'Coded error', 'plan');
    const kPlain = seedQueuedStage(core, 'ws', 'Plain error', 'description');
    const log = makeFakeConsole();
    const secret = 'wk-secret-token-998877';
    const cfg = parseConfig({
      board: { url: 'http://board.test', token: 'sup-secret-112233', workerToken: secret },
      workspaces: ['ws'], maxConcurrent: 2, maxAttempts: 2,
      stageEngines: { plan: 'codex', description: 'claude' },
      repoPathOverrides: { ws: '/local/ws' },
    });
    const d = new Dispatcher(cfg, makeDeps(core, (req) => {
      if (req.env['AGENTFACTORY_TASK_KEY'] === kCode) {
        throw Object.assign(
          new Error(`The argument 'env' is invalid. Received AGENTFACTORY_TOKEN=${req.env['AGENTFACTORY_TOKEN']}`),
          { code: 'ERR_INVALID_ARG_VALUE' },
        );
      }
      throw new Error(`first line ${'x'.repeat(350)}\nsecond-line-should-not-appear`);
    }, { console: log }));

    await d.tick();
    const codedTask = core.getTask(kCode);
    const codedNote = codedTask.activity.find((a) => a.type === 'comment')?.body ?? '';
    expect(codedTask.failure?.detail).toBe('could not start codex: ERR_INVALID_ARG_VALUE');
    expect(codedNote).not.toContain(secret);
    expect(log.warnings.join('\n')).not.toContain(secret);
    expect(log.warnings.some((w) => w.includes('could not start codex: ERR_INVALID_ARG_VALUE'))).toBe(true);

    const plainTask = core.getTask(kPlain);
    const plainNote = plainTask.activity.find((a) => a.type === 'comment')?.body ?? '';
    expect(plainTask.failure?.detail?.length).toBeLessThanOrEqual(300);
    expect(plainTask.failure?.detail).not.toContain('\n');
    expect(plainNote).not.toContain('second-line-should-not-appear');
    expect(log.warnings.join('\n')).not.toContain('second-line-should-not-appear');
    d.stop();
  });

  it('does not refund the attempt when recordLaunchFailure fails to post the note', async () => {
    const core = makeCore();
    const key = seedQueuedStage(core, 'ws', 'Note write fails', 'plan');
    const fake = makeFakeSpawn();
    const settledStates: string[] = [];
    const flakyCore = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'addComment') return () => { throw new Error('board 503 on comment'); };
        if (prop === 'settleRetry') {
          return (id: string, input: { state: string; reason?: string }) => {
            settledStates.push(input.state);
            return target.settleRetry(id, input as Parameters<typeof target.settleRetry>[1]);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const cfg = parseConfig({ db: ':memory:', workspaces: ['ws'], maxAttempts: 2, stageEngines: { plan: 'codex' } });
    const deps = {
      ...makeDeps(flakyCore, fake.spawn, { console: makeFakeConsole() }),
      resolveCodex: () => { throw new Error('Codex CLI not found'); },
    };
    const d = new Dispatcher(cfg, deps);

    await expect(d.tick()).rejects.toThrow('board 503 on comment');
    expect(settledStates).not.toContain('cancelled');
    d.stop();
  });

  it('retries a task after an operator restart clears a launch-failure skip-listing', async () => {
    const core = makeCore();
    const key = seedQueuedStage(core, 'ws', 'Restartable', 'plan');
    const fake = makeFakeSpawn();
    let missing = true;
    const cfg = parseConfig({ db: ':memory:', workspaces: ['ws'], maxAttempts: 2, stageEngines: { plan: 'codex' } });
    const deps = {
      ...makeDeps(core, fake.spawn, { console: makeFakeConsole() }),
      resolveCodex: () => {
        if (missing) throw new Error('Codex CLI not found');
        return { command: 'codex.exe', args: [] };
      },
    };
    const d = new Dispatcher(cfg, deps);

    await d.tick();
    await d.tick();
    expect(core.getTask(key).failure).toMatchObject({ attempt: 2, skipListed: true });
    expect(fake.calls).toHaveLength(0);

    missing = false;
    core.restartTask(key);
    await d.tick();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.req.env['AGENTFACTORY_TASK_KEY']).toBe(key);
    d.stop();
  });

  it('counts only sessions that really started toward maxConcurrent', async () => {
    const core = makeCore();
    const k1 = seedQueued(core, 'ws', 'Throws on spawn');
    const k2 = seedQueued(core, 'ws', 'Starts cleanly');
    const k3 = seedQueued(core, 'ws', 'Waits for free slot');
    const fake = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ maxConcurrent: 1, maxAttempts: 2 }), makeDeps(core, (req) => {
      if (req.env['AGENTFACTORY_TASK_KEY'] === k1) throw new Error('spawn ENOENT');
      return fake.spawn(req);
    }, { console: makeFakeConsole() }));

    await d.tick();
    expect(core.getTask(k1).failure).toMatchObject({ attempt: 1, maxAttempts: 2 });
    expect(fake.calls.map((c) => c.req.env['AGENTFACTORY_TASK_KEY'])).toEqual([k2]);
    expect(d.runningCount('ws')).toBe(1);
    expect(core.getTask(k3).status).toBe('queued');
    expect(core.getTask(k3).failure).toBeNull();
    d.stop();
  });

  it('keeps listeners attached and respects maxConcurrent when settleRetry(running) throws synchronously', async () => {
    const core = makeCore();
    const k1 = seedQueued(core, 'ws', 'First');
    seedQueued(core, 'ws', 'Second');
    const fake = makeFakeSpawn();
    const log = makeFakeConsole();
    const throwingCore = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'settleRetry') {
          return (id: string, input: Parameters<typeof target.settleRetry>[1]) => {
            if (input.state === 'running') throw new Error('SQLITE_BUSY');
            return target.settleRetry(id, input);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const d = new Dispatcher(makeConfig({ maxConcurrent: 1, maxAttempts: 2 }), makeDeps(throwingCore, fake.spawn, { console: log }));

    await d.tick();
    expect(fake.calls.map((c) => c.req.env['AGENTFACTORY_TASK_KEY'])).toEqual([k1]);
    expect(d.runningCount('ws')).toBe(1);
    expect(log.warnings.some((w) => w.includes('could not mark') && w.includes('SQLITE_BUSY'))).toBe(true);

    await fake.calls[0]!.child.exit(1);
    expect(d.runningCount('ws')).toBe(0);
    expect(core.getTask(k1).failure).toMatchObject({ attempt: 1, maxAttempts: 2 });
    d.stop();
  });

  it.each(['claude', 'codex', 'antigravity'] as const)('async EAGAIN error on %s child without a pid refunds the attempt without a note and logs it', async (engine) => {
    const core = makeCore();
    if (engine === 'antigravity') core.setEngineSettings({ antigravity: { enabled: true } });
    const key = seedQueuedStage(core, 'ws', 'Async shortage', 'implementation');
    const fake = makeFakeSpawn();
    const log = makeFakeConsole();
    const cfg = parseConfig({ db: ':memory:', workspaces: ['ws'], maxAttempts: 2, stageEngines: { implementation: engine } });
    const deps = {
      ...makeDeps(core, (req) => {
        const child = fake.spawn(req);
        Object.defineProperty(child, 'pid', { value: undefined });
        return child;
      }, { console: log }),
      resolveAgy: () => 'agy.exe',
      agyRunner: { command: 'node', args: ['/abs/runner.js'] },
    };
    const d = new Dispatcher(cfg, deps);

    await d.tick();
    expect(fake.calls).toHaveLength(1);
    await fake.calls[0]!.child.fail(Object.assign(new Error('spawn EAGAIN secret-tok'), { code: 'EAGAIN' }));
    expect(core.getTask(key).failure).toBeNull();
    expect(core.getRetryBudget(key, 'dispatcher:implementation')?.attemptsUsed ?? 0).toBe(0);
    expect(log.warnings.some((w) => w.includes(key) && w.includes(`could not start ${engine}: EAGAIN`))).toBe(true);
    expect(log.warnings.join('\n')).not.toContain('secret-tok');
    d.stop();
  });

  it.each(['claude', 'codex', 'antigravity'] as const)('async ENOENT error on %s child without a pid still spends the attempt and posts a note with could not start detail', async (engine) => {
    const core = makeCore();
    if (engine === 'antigravity') core.setEngineSettings({ antigravity: { enabled: true } });
    const key = seedQueuedStage(core, 'ws', 'Async ENOENT', 'implementation');
    const fake = makeFakeSpawn();
    const cfg = parseConfig({ db: ':memory:', workspaces: ['ws'], maxAttempts: 2, stageEngines: { implementation: engine } });
    const deps = {
      ...makeDeps(core, (req) => {
        const child = fake.spawn(req);
        Object.defineProperty(child, 'pid', { value: undefined });
        return child;
      }, { console: makeFakeConsole() }),
      resolveAgy: () => 'agy.exe',
      agyRunner: { command: 'node', args: ['/abs/runner.js'] },
    };
    const d = new Dispatcher(cfg, deps);

    await d.tick();
    await fake.calls[0]!.child.fail(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    expect(core.getTask(key).failure).toMatchObject({ attempt: 1, maxAttempts: 2, detail: `could not start ${engine}: ENOENT` });
    expect(core.getRetryBudget(key, 'dispatcher:implementation')?.attemptsUsed).toBe(1);
    d.stop();
  });

  it('spends the attempt even when addComment throws after storing the note, so the next attempt is 2/2', async () => {
    const core = makeCore();
    const key = seedQueuedStage(core, 'ws', 'Lost response', 'plan');
    const fake = makeFakeSpawn();
    let dropFirstResponse = true;
    const flakyCore = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'addComment') {
          return (k: string, input: Parameters<typeof target.addComment>[1]) => {
            const stored = target.addComment(k, input);
            if (dropFirstResponse) {
              dropFirstResponse = false;
              throw new Error('socket hang up after commit');
            }
            return stored;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const cfg = parseConfig({ db: ':memory:', workspaces: ['ws'], maxAttempts: 2, stageEngines: { plan: 'codex' } });
    const deps = {
      ...makeDeps(flakyCore, fake.spawn, { console: makeFakeConsole() }),
      resolveCodex: () => { throw new Error('Codex CLI not found'); },
    };
    const d = new Dispatcher(cfg, deps);

    await expect(d.tick()).rejects.toThrow('socket hang up after commit');
    core.reconcileExecutions(0);
    expect(core.getRetryBudget(key, 'dispatcher:plan')?.attemptsUsed).toBe(1);

    await d.tick();
    expect(core.getTask(key).failure).toMatchObject({ attempt: 2, maxAttempts: 2, skipListed: true });
    d.stop();
  });

  it('does not locally skip-list when posting the final 2/2 failure note fails before storage, so a later round posts the spent-budget note once and Restart works', async () => {
    const core = makeCore();
    const key = seedQueuedStage(core, 'ws', 'Drop final note', 'plan');
    const fake = makeFakeSpawn();
    let missing = true;
    let commentCalls = 0;
    const flakyCore = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'addComment') {
          return (k: string, input: Parameters<typeof target.addComment>[1]) => {
            commentCalls += 1;
            if (commentCalls === 2) throw new Error('board 503 before storing 2/2 note');
            return target.addComment(k, input);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const cfg = parseConfig({ db: ':memory:', workspaces: ['ws'], maxAttempts: 2, stageEngines: { plan: 'codex' } });
    const deps = {
      ...makeDeps(flakyCore, fake.spawn, { console: makeFakeConsole() }),
      resolveCodex: () => {
        if (missing) throw new Error('Codex CLI not found');
        return { command: 'codex.exe', args: [] };
      },
    };
    const d = new Dispatcher(cfg, deps);

    await d.tick(); // attempt 1/2 succeeds posting note
    expect(core.getTask(key).failure).toMatchObject({ attempt: 1, maxAttempts: 2, skipListed: false });

    await expect(d.tick()).rejects.toThrow('board 503 before storing 2/2 note'); // attempt 2/2 spent, note not stored
    expect(core.getTask(key).failure).toMatchObject({ attempt: 1, skipListed: false });

    await d.tick(); // reportSpentBudget posts the missing skip-list note once, no process started
    expect(core.getTask(key).failure).toMatchObject({ reason: 'max_attempts', attempt: 2, maxAttempts: 2, skipListed: true });
    expect(fake.calls).toHaveLength(0);
    const notesAfterRepair = core.getTask(key).activity.filter((a) => a.type === 'comment').length;

    await d.tick(); // already skip-listed; posts no second note and starts no process
    expect(core.getTask(key).activity.filter((a) => a.type === 'comment')).toHaveLength(notesAfterRepair);
    expect(fake.calls).toHaveLength(0);

    missing = false;
    core.restartTask(key);
    await d.tick();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.req.env['AGENTFACTORY_TASK_KEY']).toBe(key);
    d.stop();
  });

  it('posts no quota-switch note while async EAGAIN prevents startup, then posts exactly one when a start succeeds', async () => {
    const core = makeCore();
    const now = Date.now();
    const reset = new Date(now + 60 * 60_000).toISOString();
    core.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } });
    core.setAgentModels({
      global: {
        stages: { implementation: { engine: 'antigravity', model: 'gemini-4-neon' } },
        reviewers: [{ engine: 'claude', model: 'claude-sonnet-5-6' }],
      },
      workspaces: {},
    });
    core.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'codex', model: 'gpt-6.3-astra' }] });
    // exhaust antigravity on host pc1
    const prev = core.getEngineSettings();
    core.setEngineSettings({ claude: { enabled: false }, codex: { enabled: false }, antigravity: { enabled: true } });
    const ticket = core.beginQuotaRead('pc1')!;
    core.recordQuotaRead({ host: 'pc1', ...ticket, result: { windows: [{ pool: 'Gemini Models', minutes: 10080, usedPercent: 100, resetsAt: reset }], allowed: null } });
    core.setEngineSettings(prev);

    const key = seedQueuedStage(core, 'ws', 'Switched work', 'implementation');
    const fake = makeFakeSpawn();
    let failCount = 3;
    const deps = {
      ...makeDeps(core, (req) => {
        const child = fake.spawn(req);
        if (failCount > 0) {
          failCount -= 1;
          Object.defineProperty(child, 'pid', { value: undefined });
        }
        return child;
      }, { now: () => now, console: makeFakeConsole() }),
      host: 'pc1',
      resolveAgy: () => 'agy.exe',
      agyRunner: { command: 'node', args: ['/abs/runner.js'] },
    };
    const d = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'], maxAttempts: 2 }), deps);

    for (let i = 0; i < 3; i++) {
      await d.tick();
      await fake.calls[i]!.child.fail(Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }));
      expect(core.getTask(key).activity.filter((a) => a.type === 'comment' && a.body.includes('Quota switch'))).toHaveLength(0);
      expect(core.getRetryBudget(key, 'dispatcher:implementation')?.attemptsUsed ?? 0).toBe(0);
    }

    await d.tick();
    expect(fake.calls).toHaveLength(4);
    expect(core.getTask(key).activity.filter((a) => a.type === 'comment' && a.body.includes('Quota switch'))).toHaveLength(1);
    d.stop();
  });
});
