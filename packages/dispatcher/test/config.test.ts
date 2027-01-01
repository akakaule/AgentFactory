import { describe, it, expect } from 'vitest';
import { parseConfig, loadConfig, workerTokenProblem } from '../src/config.js';

describe('config', () => {
  it('applies defaults for everything but db + workspaces', () => {
    const cfg = parseConfig({ db: './af.db', workspaces: ['agentfactory'] });
    expect(cfg).toMatchObject({
      db: './af.db',
      workspaces: ['agentfactory'],
      maxConcurrent: 1,
      pollSeconds: 15,
      permissionMode: 'acceptEdits',
      claudeArgs: [],
      maxSessionMinutes: 60,
      sessionIdleMinutes: 15,
      maxAttempts: 2,
    });
  });

  it('honours explicit overrides', () => {
    const cfg = parseConfig({
      db: ':memory:',
      workspaces: ['a', 'b'],
      maxConcurrent: 3,
      pollSeconds: 5,
      permissionMode: 'bypassPermissions',
      claudeArgs: ['--verbose'],
      maxSessionMinutes: 30,
      maxAttempts: 4,
    });
    expect(cfg.maxConcurrent).toBe(3);
    expect(cfg.permissionMode).toBe('bypassPermissions');
    expect(cfg.claudeArgs).toEqual(['--verbose']);
    expect(cfg.maxAttempts).toBe(4);
  });

  it('defaults stageArgs to undefined (no per-stage overrides)', () => {
    const cfg = parseConfig({ db: 'x', workspaces: ['a'] });
    expect(cfg.stageArgs).toBeUndefined();
  });

  it('accepts per-stage claude args keyed by pipeline stage', () => {
    const cfg = parseConfig({
      db: 'x',
      workspaces: ['a'],
      stageArgs: {
        description: ['--model', 'haiku'],
        plan: ['--model', 'sonnet'],
        implementation: ['--model', 'opus'],
      },
    });
    expect(cfg.stageArgs?.description).toEqual(['--model', 'haiku']);
    expect(cfg.stageArgs?.plan).toEqual(['--model', 'sonnet']);
    expect(cfg.stageArgs?.implementation).toEqual(['--model', 'opus']);
  });

  it('accepts a partial stageArgs map (only the stages you want to tier)', () => {
    const cfg = parseConfig({ db: 'x', workspaces: ['a'], stageArgs: { implementation: ['--model', 'opus'] } });
    expect(cfg.stageArgs?.implementation).toEqual(['--model', 'opus']);
    expect(cfg.stageArgs?.description).toBeUndefined();
  });

  it('rejects an unknown stage key in stageArgs', () => {
    expect(() => parseConfig({ db: 'x', workspaces: ['a'], stageArgs: { review: ['--model', 'opus'] } })).toThrow();
  });

  it('defaults staleClaimMinutes to 120', () => {
    expect(parseConfig({ db: 'x', workspaces: ['a'] }).staleClaimMinutes).toBe(120);
  });

  it('accepts staleClaimMinutes 0 (disabled) and an explicit override', () => {
    expect(parseConfig({ db: 'x', workspaces: ['a'], staleClaimMinutes: 0 }).staleClaimMinutes).toBe(0);
    expect(parseConfig({ db: 'x', workspaces: ['a'], staleClaimMinutes: 240 }).staleClaimMinutes).toBe(240);
  });

  it('rejects a negative staleClaimMinutes', () => {
    expect(() => parseConfig({ db: 'x', workspaces: ['a'], staleClaimMinutes: -1 })).toThrow();
  });

  it('requires at least one workspace WHEN the field is present', () => {
    expect(() => parseConfig({ db: 'x', workspaces: [] })).toThrow();
  });

  it('allows omitting workspaces (opt-out: serve all) and defaults excludeWorkspaces to []', () => {
    const cfg = parseConfig({ db: 'x' });
    expect(cfg.workspaces).toBeUndefined();
    expect(cfg.excludeWorkspaces).toEqual([]);
  });

  it('accepts an excludeWorkspaces opt-out list', () => {
    expect(parseConfig({ db: 'x', excludeWorkspaces: ['agent-demo'] }).excludeWorkspaces).toEqual(['agent-demo']);
  });

  it('rejects an unknown permission mode', () => {
    expect(() => parseConfig({ db: 'x', workspaces: ['a'], permissionMode: 'yolo' })).toThrow();
  });

  it('accepts the auto permission mode (classifier-gated headless sessions)', () => {
    expect(parseConfig({ db: 'x', workspaces: ['a'], permissionMode: 'auto' }).permissionMode).toBe('auto');
  });

  it('rejects a missing db', () => {
    expect(() => parseConfig({ workspaces: ['a'] })).toThrow();
  });

  it('db/board XOR: accepts board-only, rejects both, rejects neither (#46)', () => {
    const cfg = parseConfig({ board: { url: 'http://board:8787', tokenEnv: 'AF_TOKEN' } });
    expect(cfg.board?.url).toBe('http://board:8787');
    expect(cfg.db).toBeUndefined();
    expect(() => parseConfig({ db: 'x', board: { url: 'http://board' } })).toThrow(/exactly one/);
    expect(() => parseConfig({})).toThrow(/exactly one/);
  });

  it('board accepts workerToken/workerTokenEnv and rejects unknown keys', () => {
    const cfg = parseConfig({ board: { url: 'http://b', token: 't', workerTokenEnv: 'AF_WORKER' } });
    expect(cfg.board?.workerTokenEnv).toBe('AF_WORKER');
    expect(() => parseConfig({ board: { url: 'http://b', tokn: 'typo' } })).toThrow();
  });

  it('board mode needs a worker token of its own, without the supervisor capability', () => {
    expect(workerTokenProblem(null)).toMatch(/no board\.workerToken\(Env\) configured/);
    expect(workerTokenProblem({ label: 'dispatcher', supervisor: true })).toMatch(/'dispatcher' has the supervisor capability/);
    expect(workerTokenProblem({ label: 'worker', supervisor: false })).toBeNull();
  });

  it('accepts repoPathOverrides (workspace → local clone path)', () => {
    const cfg = parseConfig({ board: { url: 'http://b' }, repoPathOverrides: { shop: 'C:\\clones\\shop' } });
    expect(cfg.repoPathOverrides).toEqual({ shop: 'C:\\clones\\shop' });
  });

  it('loadConfig reads + parses via the injected reader', () => {
    const cfg = loadConfig('/cfg.json', () => JSON.stringify({ db: './af.db', workspaces: ['ws'], maxConcurrent: 2 }));
    expect(cfg.db).toBe('./af.db');
    expect(cfg.maxConcurrent).toBe(2);
    expect(cfg.permissionMode).toBe('acceptEdits');
  });
});
