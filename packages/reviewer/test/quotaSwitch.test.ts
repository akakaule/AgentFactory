import { describe, it, expect } from 'vitest';
import { Reviewer } from '../src/reviewer.js';
import { parseConfig } from '../src/config.js';
import { aiReviewBody, makeCore, makeDeps, makeFakeConsole, makeFakeSpawn, seedInReview } from './helpers.js';

const NOW = Date.now();
const RESET = new Date(NOW + 60 * 60_000).toISOString();

function exhaust(core: ReturnType<typeof makeCore>, host: string, engine: 'claude' | 'codex' | 'antigravity', pool: string, resetsAt: string | null = RESET): void {
  const prev = core.getEngineSettings();
  core.setEngineSettings({ claude: { enabled: engine === 'claude' }, codex: { enabled: engine === 'codex' }, antigravity: { enabled: engine === 'antigravity' } });
  const ticket = core.beginQuotaRead(host)!;
  core.recordQuotaRead({ host, ...ticket, result: { windows: [{ pool, minutes: 10080, usedPercent: 100, resetsAt }], allowed: null } });
  core.setEngineSettings(prev);
}

describe('reviewer preflight quota switching', () => {
  it('solo reviewer out -> skips author model across programs, starts next usable fallback with exact engine/model/effort, logs switch', async () => {
    const core = makeCore();
    core.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } });
    // create task with recorded worker execution model = claude/claude-opus-5-6
    const t = core.createTask({ title: 'Feature', spec: 's', acceptanceCriteria: 'a', workspace: 'ws' });
    core.updateStatus(t.key, 'queued', 'human');
    const exec = core.reserveExecution(t.key, {
      operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'ws#AF-1', startImmediately: true,
      profile: { engine: 'claude', model: 'claude-opus-5-6' },
    })!;
    core.claimNextTask({ taskKey: t.key, claimedBy: 'ws#AF-1-a1', executionId: exec.id });
    core.submitResult(t.key, { summary: 'done', executionId: exec.id, links: [{ kind: 'branch', label: 'feature/af-1', url: 'https://example.test/b' }] });

    // solo reviewer configured on codex, which is out; fallbacks list antigravity/claude-opus-5-6-high (same as author!) then claude/claude-sonnet-5-6
    core.setQuotaFallbacks({
      workspace: 'ws',
      fallbacks: [
        { engine: 'antigravity', model: 'claude-opus-5-6-high' },
        { engine: 'claude', model: 'claude-sonnet-5-6', effort: 'high' },
      ],
    });
    exhaust(core, 'pc1', 'codex', 'codex');

    const { spawn, calls } = makeFakeSpawn();
    const deps = {
      ...makeDeps(core, spawn, { now: () => NOW, console: makeFakeConsole() }),
      host: 'pc1',
      agyRunner: { command: 'node', args: ['runner.js'] },
      writeFile: () => {},
    };
    const r = new Reviewer(parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra' }), deps);
    await r.tick();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.req.command).toBe('claude.exe');
    expect(calls[0]!.req.args).toEqual(expect.arrayContaining(['--model', 'claude-sonnet-5-6', '--effort', 'high']));

    const detail = core.getTask(t.key);
    expect(detail.quotaSwitch).toMatchObject({
      engine: 'claude', model: 'claude-sonnet-5-6', fromEngine: 'codex', fromModel: 'gpt-6.3-astra', role: 'review', resetsAt: RESET,
    });
    expect(detail.activity.some((a) => a.body.includes('Quota switch (review)') && a.body.includes('claude/claude-sonnet-5-6'))).toBe(true);
    r.stop();
  });

  it('one of two reviewers out -> the other reviews alone with an activity note', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Dual', 'implementation');
    exhaust(core, 'pc1', 'codex', 'codex');

    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      parseConfig({
        db: ':memory:', workspaces: ['ws'], visualization: { enabled: false },
        reviewers: [{ engine: 'claude', model: 'claude-sonnet-5-6', reasoningEffort: 'medium' }, { engine: 'codex', model: 'gpt-6.3-astra' }],
      }),
      { ...makeDeps(core, spawn, { now: () => NOW, console: makeFakeConsole() }), host: 'pc1' },
    );
    await r.tick();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.req.command).toBe('claude.exe');
    expect(calls[0]!.req.args).toEqual(expect.arrayContaining(['--model', 'claude-sonnet-5-6', '--effort', 'medium']));
    expect(core.getTask(key).activity.some((a) => a.body.includes('Quota skip (review)') && a.body.includes('codex/gpt-6.3-astra'))).toBe(true);
    calls[0]!.child.emitStdout(aiReviewBody(0, 'claude'));
    await calls[0]!.child.exit(0);
    expect(calls).toHaveLength(1);
    r.stop();
  });

  it('older task without stored execution model excludes configured worker models of EVERY stage, and waits if none usable', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Legacy task', 'implementation'); // claimed without reserveExecution profile -> hasUnknown: true
    core.setAgentModels({
      global: {
        stages: {
          description: { engine: 'claude', model: 'claude-sonnet-5-6' },
          implementation: { engine: 'claude', model: 'claude-opus-5-6' },
        },
      },
      workspaces: {},
    });
    // only fallback is the description stage's model -> excluded because older task has unknown author history -> review waits
    core.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'claude', model: 'claude-sonnet-5-6' }] });
    exhaust(core, 'pc1', 'codex', 'codex');

    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra' }),
      { ...makeDeps(core, spawn, { now: () => NOW, console: makeFakeConsole() }), host: 'pc1' },
    );
    await r.tick();

    expect(calls).toHaveLength(0);
    expect(core.getRetryBudget(key, 'reviewer:implementation')).toBeNull();
    expect(core.getQuota().waits).toMatchObject([{ host: 'pc1', taskKey: key, role: 'review', engine: 'codex', resetsAt: RESET }]);
    r.stop();
  });

  it('unknown quota or board error starts as today, and visualization keeps its configured engine', async () => {
    const core = makeCore();
    seedInReview(core, 'ws', 'Normal', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const flakyCore = { ...core, getQuota: () => { throw new Error('board down'); } };
    const r = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, reviewers: [{ engine: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high' }] }),
      { ...makeDeps(flakyCore as never, spawn, { now: () => NOW, console: makeFakeConsole() }), host: 'pc1' },
    );
    await r.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.req.command).toBe('codex.exe');
    expect(calls[0]!.req.args).toContain('gpt-6.3-astra');
    expect(calls[0]!.req.args.join(' ')).toContain('model_reasoning_effort="high"');
    r.stop();

    // visualization keeps its engine even while codex quota is out
    const core2 = makeCore();
    seedInReview(core2, 'ws', 'Viz stays', 'implementation');
    exhaust(core2, 'pc1', 'codex', 'codex');
    const { spawn: spawn2, calls: calls2 } = makeFakeSpawn();
    const r2 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: true, engine: 'codex' }, engine: 'codex' }),
      { ...makeDeps(core2, spawn2, { now: () => NOW, console: makeFakeConsole() }), host: 'pc1' },
    );
    await r2.tick();
    expect(calls2).toHaveLength(1);
    expect(calls2[0]!.req.command).toBe('codex.exe');
    r2.stop();
  });

  it('excludes file-reported worker defaults on older tasks, and avoids self-reviewing a switched author', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Legacy file default', 'implementation');
    core.reportAgentModelDefaults({
      supervisor: 'disp', kind: 'dispatcher',
      roles: { stages: { description: { engine: 'claude', model: 'claude-sonnet-5-6' }, implementation: { engine: 'claude', model: 'claude-opus-5-6' } } },
    });
    core.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'claude', model: 'claude-sonnet-5-6' }] });
    exhaust(core, 'pc1', 'codex', 'codex');

    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra' }),
      { ...makeDeps(core, spawn, { now: () => NOW, console: makeFakeConsole() }), host: 'pc1' },
    );
    await r.tick();
    expect(calls).toHaveLength(0);
    expect(core.getQuota().waits).toMatchObject([{ taskKey: key, role: 'review' }]);
    r.stop();

    // worker switched into codex/gpt-6.3-astra (the reviewer's configured model) -> reviewer switches instead of reviewing itself
    const core2 = makeCore();
    const t2 = core2.createTask({ title: 'Switched collision', spec: 's', acceptanceCriteria: 'a', workspace: 'ws' });
    core2.updateStatus(t2.key, 'queued', 'human');
    const exec = core2.reserveExecution(t2.key, {
      operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'ws#AF-1', startImmediately: true,
      profile: { engine: 'codex', model: 'gpt-6.3-astra', switchedFrom: { engine: 'claude', model: 'claude-opus-5-6' }, resetsAt: RESET },
    })!;
    core2.claimNextTask({ taskKey: t2.key, claimedBy: 'ws#AF-1-a1', executionId: exec.id });
    core2.submitResult(t2.key, { summary: 'done', executionId: exec.id, links: [{ kind: 'branch', label: 'feature/af-1', url: 'https://example.test/b' }] });
    core2.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'claude', model: 'claude-sonnet-5-6' }] });
    const { spawn: spawn2, calls: calls2 } = makeFakeSpawn();
    const r2 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra' }),
      { ...makeDeps(core2, spawn2, { now: () => NOW, console: makeFakeConsole() }), host: 'pc1' },
    );
    await r2.tick();
    expect(calls2).toHaveLength(1);
    expect(calls2[0]!.req.command).toBe('claude.exe');
    expect(calls2[0]!.req.args).toContain('claude-sonnet-5-6');
    r2.stop();
  });

  it('skips missing executables before reservation, refreshes quota between round members, and names skipped reviewers in the verdict', async () => {
    // Point 1: bare unresolved command name (codex.cmd / codex) is skipped without burning an attempt
    const core1 = makeCore();
    core1.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } });
    const k1 = seedInReview(core1, 'ws', 'Missing exe', 'implementation');
    core1.setAgentModels({
      global: {
        stages: {
          description: { engine: 'antigravity', model: 'gemini-4-neon' },
          implementation: { engine: 'antigravity', model: 'gemini-4-neon' },
        },
      },
      workspaces: {},
    });
    core1.setQuotaFallbacks({ workspace: 'ws', fallbacks: [{ engine: 'codex', model: 'gpt-6.3-astra' }, { engine: 'claude', model: 'claude-sonnet-5-6' }] });
    exhaust(core1, 'pc1', 'antigravity', 'Gemini Models');
    const { spawn: s1, calls: c1 } = makeFakeSpawn();
    const r1 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'antigravity', model: 'gemini-4-neon' }),
      {
        ...makeDeps(core1, s1, { now: () => NOW, console: makeFakeConsole() }),
        host: 'pc1',
        resolveEngine: (e) => (e === 'codex' ? 'codex.cmd' : `${e}.exe`),
      },
    );
    await r1.tick();
    expect(c1).toHaveLength(1);
    expect(c1[0]!.req.command).toBe('claude.exe');
    expect(core1.getRetryBudget(k1, 'reviewer:implementation')?.attemptsUsed).toBe(1);
    r1.stop();

    // Point 1 (choose ONCE before diff prep & reservation -> failed diff prep costs 0 attempts when no reviewer is usable)
    const core0 = makeCore();
    const k0 = seedInReview(core0, 'ws', 'No attempt on wait', 'implementation');
    exhaust(core0, 'pc1', 'codex', 'codex');
    const { spawn: s0, calls: c0 } = makeFakeSpawn();
    let diffCalls = 0;
    const r0 = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra' }),
      {
        ...makeDeps(core0, s0, {
          now: () => NOW,
          console: makeFakeConsole(),
          revisionDiff: async () => { diffCalls += 1; throw new Error('broken diff'); },
        }),
        host: 'pc1',
      },
    );
    await r0.tick();
    expect(c0).toHaveLength(0);
    expect(diffCalls).toBe(0);
    expect(core0.getRetryBudget(k0, 'reviewer:implementation')).toBeNull();
    expect(core0.getQuota().waits).toMatchObject([{ taskKey: k0, role: 'review', engine: 'codex' }]);
    r0.stop();

    // Point 1 (started round finishes without dropping mid-round) + Point 8 (consensus v2 names skipped)
    const core2 = makeCore();
    core2.setEngineSettings({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } });
    const k2 = seedInReview(core2, 'ws', 'Honest round', 'implementation');
    exhaust(core2, 'pc1', 'antigravity', 'Gemini Models');
    const { spawn: s2, calls: c2 } = makeFakeSpawn();
    const r2 = new Reviewer(
      parseConfig({
        db: ':memory:', workspaces: ['ws'], visualization: { enabled: false },
        consensus: { enabled: true },
        reviewers: [
          { engine: 'claude', model: 'claude-sonnet-5-6' },
          { engine: 'codex', model: 'gpt-6.3-astra' },
          { engine: 'antigravity', model: 'gemini-4-neon' },
        ],
      }),
      {
        ...makeDeps(core2, s2, {
          now: () => NOW,
          console: makeFakeConsole(),
          readOutput: () => aiReviewBody(0, 'codex'),
        }),
        host: 'pc1',
      },
    );
    await r2.tick();
    expect(c2).toHaveLength(1);
    expect(c2[0]!.req.command).toBe('claude.exe');
    // codex runs out mid-round -> started round still runs codex through instead of crashing consensus
    exhaust(core2, 'pc1', 'codex', 'codex');
    c2[0]!.child.emitStdout(aiReviewBody(0, 'claude'));
    await c2[0]!.child.exit(0);
    expect(c2).toHaveLength(2);
    expect(c2[1]!.req.command).toBe('codex.exe');
    await c2[1]!.child.exit(0);
    await r2.tick();
    const v2 = core2.getTask(k2).activity.find((a) => a.body.startsWith('ai-review/v2'))?.body ?? '';
    expect(v2).toContain('skipped: antigravity/gemini-4-neon');
    r2.stop();
  });

  it('shows a wait and posts one activity line when the only reviewer wrote the task as a replacement and no other fallback exists', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Only reviewer wrote it', spec: 's', acceptanceCriteria: 'a', workspace: 'ws' });
    core.updateStatus(t.key, 'queued', 'human');
    const exec = core.reserveExecution(t.key, {
      operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'ws#AF-1', startImmediately: true,
      profile: { engine: 'codex', model: 'gpt-6.3-astra', switchedFrom: { engine: 'claude', model: 'claude-opus-5-6' }, resetsAt: RESET },
    })!;
    core.claimNextTask({ taskKey: t.key, claimedBy: 'ws#AF-1-a1', executionId: exec.id });
    core.submitResult(t.key, { summary: 'done', executionId: exec.id, links: [{ kind: 'branch', label: 'feature/af-1', url: 'https://example.test/b' }] });

    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'codex', model: 'gpt-6.3-astra' }),
      { ...makeDeps(core, spawn, { now: () => NOW, console: makeFakeConsole() }), host: 'pc1' },
    );
    await r.tick();
    await r.tick(); // second tick must not duplicate the activity line
    expect(calls).toHaveLength(0);
    expect(core.getQuota().waits).toMatchObject([{ taskKey: t.key, role: 'review', engine: 'codex', pool: 'same_model' }]);
    const notes = core.getTask(t.key).activity.filter((a) => a.body === 'Review waits: no usable reviewer left (codex/gpt-6.3-astra: wrote this itself)');
    expect(notes).toHaveLength(1);
    r.stop();

    // Two reviewers: one wrote this itself, the other's quota is used up -> honest activity line naming both
    const core2 = makeCore();
    const t2 = core2.createTask({ title: 'Two blocked reviewers', spec: 's', acceptanceCriteria: 'a', workspace: 'ws' });
    core2.updateStatus(t2.key, 'queued', 'human');
    const exec2 = core2.reserveExecution(t2.key, {
      operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'ws#AF-1', startImmediately: true,
      profile: { engine: 'codex', model: 'gpt-6.3-astra', switchedFrom: { engine: 'antigravity', model: 'gemini-4-neon' }, resetsAt: RESET },
    })!;
    core2.claimNextTask({ taskKey: t2.key, claimedBy: 'ws#AF-1-a1', executionId: exec2.id });
    core2.submitResult(t2.key, { summary: 'done', executionId: exec2.id, links: [{ kind: 'branch', label: 'feature/af-1', url: 'https://example.test/b' }] });
    exhaust(core2, 'pc1', 'claude', 'all models');
    const { spawn: s2, calls: c2 } = makeFakeSpawn();
    const r2 = new Reviewer(
      parseConfig({
        db: ':memory:', workspaces: ['ws'], visualization: { enabled: false },
        reviewers: [{ engine: 'codex', model: 'gpt-6.3-astra' }, { engine: 'claude', model: 'claude-sonnet-5-6' }],
      }),
      { ...makeDeps(core2, s2, { now: () => NOW, console: makeFakeConsole() }), host: 'pc1' },
    );
    await r2.tick();
    expect(c2).toHaveLength(0);
    expect(core2.getQuota().waits).toMatchObject([{ taskKey: t2.key, role: 'review', engine: 'claude', pool: 'all models' }]);
    expect(core2.getTask(t2.key).activity.some((a) => a.body === 'Review waits: no usable reviewer left (codex/gpt-6.3-astra: wrote this itself; claude/claude-sonnet-5-6: quota used up)')).toBe(true);
    r2.stop();
  });
});
