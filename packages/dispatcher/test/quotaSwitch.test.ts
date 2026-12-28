import { describe, it, expect } from 'vitest';
import { Dispatcher } from '../src/dispatcher.js';
import { parseConfig } from '../src/config.js';
import { makeCore, makeDeps, makeFakeSpawn, makeFakeConsole, seedQueuedStage } from './helpers.js';

const NOW = Date.now();
const RESET = new Date(NOW + 60 * 60_000).toISOString();

function exhaust(core: ReturnType<typeof makeCore>, host: string, engine: 'claude' | 'codex' | 'antigravity', pool: string, resetsAt: string | null = RESET): void {
  const prev = core.getEngineSettings();
  core.setEngineSettings({ claude: { enabled: engine === 'claude' }, codex: { enabled: engine === 'codex' }, antigravity: { enabled: engine === 'antigravity' } });
  const ticket = core.beginQuotaRead(host)!;
  core.recordQuotaRead({ host, ...ticket, result: { windows: [{ pool, minutes: 10080, usedPercent: 100, resetsAt }], allowed: null } });
  core.setEngineSettings(prev);
}

describe('dispatcher preflight quota switching', () => {
  it('switches to the first usable fallback with its exact engine, model and effort, stores execution profile, and logs one activity line', async () => {
    const core = makeCore();
    core.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } });
    core.setAgentModels({
      global: {
        stages: { implementation: { engine: 'antigravity', model: 'gemini-4-neon', effort: 'high' } },
        reviewers: [{ engine: 'claude', model: 'claude-sonnet-5-6' }],
      },
      workspaces: {},
    });
    const key = seedQueuedStage(core, 'ws', 'Build feature', 'implementation');
    // first fallback matches the configured reviewer across programs and must be skipped
    core.setQuotaFallbacks({
      workspace: 'ws',
      fallbacks: [
        { engine: 'antigravity', model: 'claude-sonnet-5-6-high' },
        { engine: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
      ],
    });
    exhaust(core, 'pc1', 'antigravity', 'Gemini Models');

    const fake = makeFakeSpawn();
    const deps = {
      ...makeDeps(core, fake.spawn, { now: () => NOW }),
      host: 'pc1',
      resolveCodex: () => ({ command: 'codex.exe', args: [] }),
      resolveAgy: () => 'agy.exe',
      agyRunner: { command: 'node', args: ['runner.js'] },
    };
    const d = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'], maxConcurrent: 2 }), deps);
    await d.tick();

    expect(fake.calls).toHaveLength(1);
    const req = fake.calls[0]!.req;
    expect(req.command).toBe('codex.exe');
    expect(req.args).toContain('-m');
    expect(req.args).toContain('gpt-6.3-astra');
    expect(req.args.join(' ')).toContain('model_reasoning_effort="high"');

    const exec = core.getCurrentExecution(key)!;
    core.claimNextTask({ taskKey: key, claimedBy: 'ws#AF-1-a1', executionId: exec.id });
    const detail = core.getTask(key);
    expect(detail.authorModels).toEqual({
      models: [{ engine: 'codex', model: 'gpt-6.3-astra' }],
      switched: [{ engine: 'codex', model: 'gpt-6.3-astra' }],
      hasUnknown: false,
    });
    expect(detail.quotaSwitch).toMatchObject({
      engine: 'codex', model: 'gpt-6.3-astra', fromEngine: 'antigravity', fromModel: 'gemini-4-neon', role: 'worker', resetsAt: RESET,
    });
    const note = detail.activity.find((a) => a.type === 'comment' && a.body.includes('Quota switch'));
    expect(note?.body).toContain('codex/gpt-6.3-astra');
    expect(note?.body).toContain('antigravity/gemini-4-neon');
    expect(note?.body).toContain(RESET);
    d.stop();
  });

  it('leaves a task queued with no attempt spent when no fallback is usable, records the wait, and lets other tasks run', async () => {
    const core = makeCore();
    core.setAgentModels({
      global: {
        stages: {
          implementation: { engine: 'claude', model: 'claude-opus-5-6', effort: 'high' },
          description: { engine: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
        },
      },
      workspaces: {},
    });
    const kImpl = seedQueuedStage(core, 'ws', 'Waiting impl', 'implementation');
    const kSpec = seedQueuedStage(core, 'ws', 'Running spec', 'description');
    exhaust(core, 'pc1', 'claude', 'all models');

    const fake = makeFakeSpawn();
    const deps = { ...makeDeps(core, fake.spawn, { now: () => NOW }), host: 'pc1', resolveCodex: () => ({ command: 'codex.exe', args: [] }) };
    const d = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'], maxConcurrent: 2 }), deps);
    await d.tick();

    // impl stays queued with 0 attempts and wait recorded; spec task runs on codex
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.req.command).toBe('codex.exe');
    expect(core.getTask(kImpl).status).toBe('queued');
    expect(core.getRetryBudget(kImpl, 'dispatcher:implementation')).toBeNull();
    expect(core.getQuota().waits).toMatchObject([{ host: 'pc1', taskKey: kImpl, role: 'worker', engine: 'claude', resetsAt: RESET }]);
    expect(core.getRetryBudget(kSpec, 'dispatcher:description')).not.toBeNull();

    // after reset passes, normal model starts by itself
    const afterReset = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'], maxConcurrent: 2 }), {
      ...deps,
      now: () => Date.parse(RESET) + 60_000,
    });
    await afterReset.tick();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]!.req.command).toBe('claude.exe');
    expect(fake.calls[1]!.req.args).toContain('claude-opus-5-6');
    expect(fake.calls[1]!.req.args).toContain('high');
    d.stop();
    afterReset.stop();
  });

  it('starts exactly as today when quota is unknown or the board refuses getQuota, and skips unavailable supervisor programs', async () => {
    const core = makeCore();
    core.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } });
    core.setAgentModels({
      global: { stages: { implementation: { engine: 'claude', model: 'claude-opus-5-6', effort: 'medium' } } },
      workspaces: {},
    });
    seedQueuedStage(core, 'ws', 'Unknown quota task', 'implementation');
    const fake = makeFakeSpawn();
    const console_ = makeFakeConsole();
    // board refuses getQuota -> never blocks, starts normal model with its exact flags
    const flakyCore = { ...core, getQuota: () => { throw new Error('503 unavailable'); } };
    const d1 = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'] }), makeDeps(flakyCore as never, fake.spawn, { now: () => NOW, console: console_ }));
    await d1.tick();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.req.command).toBe('claude.exe');
    expect(fake.calls[0]!.req.args).toEqual(expect.arrayContaining(['--model', 'claude-opus-5-6', '--effort', 'medium']));
    d1.stop();

    // fallback list puts antigravity first, but this dispatcher has no agy wired -> skips to codex
    const core2 = makeCore();
    core2.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } });
    core2.setAgentModels({
      global: {
        stages: { implementation: { engine: 'claude', model: 'claude-opus-5-6' } },
        reviewers: [{ engine: 'claude', model: 'claude-sonnet-5-6' }],
      },
      workspaces: {},
    });
    seedQueuedStage(core2, 'ws', 'Skip unavailable agy', 'implementation');
    core2.setQuotaFallbacks({
      workspace: 'ws',
      fallbacks: [{ engine: 'antigravity', model: 'gemini-4-neon' }, { engine: 'codex', model: 'gpt-6.2-sol', effort: 'low' }],
    });
    exhaust(core2, 'pc1', 'claude', 'all models');
    const fake2 = makeFakeSpawn();
    const d2 = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'] }), {
      ...makeDeps(core2, fake2.spawn, { now: () => NOW }),
      host: 'pc1',
      resolveCodex: () => ({ command: 'codex.exe', args: [] }),
    });
    await d2.tick();
    expect(fake2.calls).toHaveLength(1);
    expect(fake2.calls[0]!.req.command).toBe('codex.exe');
    expect(fake2.calls[0]!.req.args).toContain('gpt-6.2-sol');
    expect(fake2.calls[0]!.req.args.join(' ')).toContain('model_reasoning_effort="low"');
    d2.stop();
  });

  it('excludes file-reported and default reviewers when no board reviewers are configured', async () => {
    const core = makeCore();
    core.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } });
    core.setAgentModels({ global: { stages: { implementation: { engine: 'antigravity', model: 'gemini-4-neon' } } }, workspaces: {} });
    core.reportAgentModelDefaults({ supervisor: 'rev', kind: 'reviewer', roles: { reviewers: [{ engine: 'codex', model: 'gpt-6.3-astra' }] } });
    seedQueuedStage(core, 'ws', 'Exclude file reviewer', 'implementation');
    core.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'codex', model: 'gpt-6.3-astra' }, { engine: 'claude', model: 'claude-sonnet-5-6' }] });
    exhaust(core, 'pc1', 'antigravity', 'Gemini Models');

    const fake = makeFakeSpawn();
    const d = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'] }), {
      ...makeDeps(core, fake.spawn, { now: () => NOW }),
      host: 'pc1',
      resolveCodex: () => ({ command: 'codex.exe', args: [] }),
    });
    await d.tick();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.req.command).toBe('claude.exe');
    expect(fake.calls[0]!.req.args).toContain('claude-sonnet-5-6');
    d.stop();
  });

  it('skips missing codex/claude executables before reservation, strips global model/effort flags on switch, and checks effective global model on engine-off', async () => {
    // Point 1: missing codex executable in fallback list is skipped without aborting the tick
    const core1 = makeCore();
    core1.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } });
    core1.setAgentModels({ global: { stages: { implementation: { engine: 'antigravity', model: 'gemini-4-neon' } }, reviewers: [{ engine: 'claude', model: 'claude-opus-5-6' }] }, workspaces: {} });
    seedQueuedStage(core1, 'ws', 'Task 1', 'implementation');
    core1.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'codex', model: 'gpt-6.3-astra' }, { engine: 'claude', model: 'claude-sonnet-5-6' }] });
    exhaust(core1, 'pc1', 'antigravity', 'Gemini Models');
    const fake1 = makeFakeSpawn();
    const d1 = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'] }), {
      ...makeDeps(core1, fake1.spawn, { now: () => NOW }),
      host: 'pc1',
      resolveCodex: () => { throw new Error('codex not found'); },
    });
    await d1.tick();
    expect(fake1.calls).toHaveLength(1);
    expect(fake1.calls[0]!.req.command).toBe('claude.exe');
    d1.stop();

    // Point 2: default Claude fallback strips global --model and --effort while preserving other flags
    const core2 = makeCore();
    core2.setEngineSettings({ claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } });
    core2.setAgentModels({ global: { stages: { implementation: { engine: 'claude', model: 'claude-fable-5-2', effort: 'max' } }, reviewers: [{ engine: 'codex' }] }, workspaces: {} });
    seedQueuedStage(core2, 'ws', 'Task 2', 'implementation');
    core2.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'claude' }] });
    exhaust(core2, 'pc1', 'claude', 'Fable');
    const fake2 = makeFakeSpawn();
    const d2 = new Dispatcher(parseConfig({
      db: ':memory:', workspaces: ['ws'],
      claudeArgs: ['--model', 'claude-fable-5-2', '--effort', 'max', '--verbose'],
    }), { ...makeDeps(core2, fake2.spawn, { now: () => NOW }), host: 'pc1' });
    await d2.tick();
    expect(fake2.calls).toHaveLength(1);
    expect(fake2.calls[0]!.req.args).toContain('--verbose');
    expect(fake2.calls[0]!.req.args).not.toContain('claude-fable-5-2');
    expect(fake2.calls[0]!.req.args).not.toContain('max');
    d2.stop();

    // Point 2 (engine-off): codex disabled -> picks claude whose global claudeArgs sets Fable (exhausted!) -> waits/switches
    const core3 = makeCore();
    core3.setEngineSettings({ claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } });
    core3.setAgentModels({ global: { stages: { implementation: { engine: 'codex', model: 'gpt-6.3-astra' } }, reviewers: [{ engine: 'codex' }] }, workspaces: {} });
    seedQueuedStage(core3, 'ws', 'Task 3', 'implementation');
    exhaust(core3, 'pc1', 'claude', 'Fable');
    const fake3 = makeFakeSpawn();
    const d3 = new Dispatcher(parseConfig({
      db: ':memory:', workspaces: ['ws'],
      claudeArgs: ['--model', 'claude-fable-5-2'],
    }), { ...makeDeps(core3, fake3.spawn, { now: () => NOW }), host: 'pc1' });
    await d3.tick();
    expect(fake3.calls).toHaveLength(0); // Fable is 100% out and no fallback -> waits!
    d3.stop();

    // Point 1: bare unresolved command names (codex.cmd / codex) are treated as missing on Windows & Linux
    const coreBare = makeCore();
    coreBare.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } });
    coreBare.setAgentModels({ global: { stages: { implementation: { engine: 'antigravity', model: 'gemini-4-neon' } }, reviewers: [{ engine: 'claude', model: 'claude-opus-5-6' }] }, workspaces: {} });
    seedQueuedStage(coreBare, 'ws', 'Task bare', 'implementation');
    coreBare.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'codex', model: 'gpt-6.3-astra' }, { engine: 'claude', model: 'claude-sonnet-5-6' }] });
    exhaust(coreBare, 'pc1', 'antigravity', 'Gemini Models');
    const fakeBare = makeFakeSpawn();
    const dBare = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'] }), {
      ...makeDeps(coreBare, fakeBare.spawn, { now: () => NOW }),
      host: 'pc1',
      resolveCodex: () => ({ command: 'codex.cmd', args: [] }),
    });
    await dBare.tick();
    expect(fakeBare.calls).toHaveLength(1);
    expect(fakeBare.calls[0]!.req.command).toBe('claude.exe');
    dBare.stop();

    // Point 6: newer 100% reading mid-tick stops task 2 from launching on the exhausted engine
    const core4 = makeCore();
    core4.setAgentModels({ global: { stages: { implementation: { engine: 'claude', model: 'claude-opus-5-6' } }, reviewers: [{ engine: 'codex' }] }, workspaces: {} });
    seedQueuedStage(core4, 'ws', 'First', 'implementation');
    seedQueuedStage(core4, 'ws', 'Second', 'implementation');
    let callsCount = 0;
    const fake4 = makeFakeSpawn();
    const d4 = new Dispatcher(parseConfig({ db: ':memory:', workspaces: ['ws'], maxConcurrent: 2 }), {
      ...makeDeps(core4, (req) => {
        callsCount += 1;
        if (callsCount === 1) exhaust(core4, 'pc1', 'claude', 'all models');
        return fake4.spawn(req);
      }, { now: () => NOW }),
      host: 'pc1',
    });
    await d4.tick();
    expect(fake4.calls).toHaveLength(1);
    d4.stop();
  });
});
