import { describe, expect, it } from 'vitest';
import { Reviewer } from '../src/reviewer.js';
import { parseConfig } from '../src/config.js';
import { aiReviewBody, makeCore, makeDeps, makeFakeConsole, makeFakeSpawn, seedInReview } from './helpers.js';

const line = (e: unknown): string => JSON.stringify(e) + '\n';
const RESULT = { type: 'result', stopReason: 'end_turn', model: 'gemini-4-neon', effort: 'high',
  usage: { inputTokens: 900, outputTokens: 30, cachedReadTokens: 100, cachedWriteTokens: 0 } };

function setup(configInput: Record<string, unknown>, readOutput: (path: string) => string = () => '') {
  const core = makeCore();
  core.setEngineSettings({ antigravity: { enabled: true } });
  const key = seedInReview(core, 'ws', 'Review me', 'implementation');
  const { spawn, calls } = makeFakeSpawn();
  const written = new Map<string, string>();
  const deps = {
    ...makeDeps(core, spawn, { readOutput, console: makeFakeConsole() }),
    agyRunner: { command: 'node', args: ['/abs/runner.js'] },
    writeFile: (path: string, contents: string) => void written.set(path, contents),
  };
  const r = new Reviewer(parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, ...configInput }), deps);
  const runnerConfig = (i = 0): Record<string, unknown> => {
    const args = calls[i]!.req.args;
    return JSON.parse(written.get(args[args.indexOf('--config') + 1]!)!) as Record<string, unknown>;
  };
  return { core, key, calls, r, runnerConfig };
}

describe('Antigravity review engine', () => {
  it('accepts antigravity as the engine and as a reviewer member', () => {
    expect(parseConfig({ db: 'x', engine: 'antigravity' }).engine).toBe('antigravity');
    expect(parseConfig({ db: 'x', reviewers: [{ engine: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' }] }).reviewers)
      .toEqual([{ engine: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' }]);
  });

  it('reviews read-only through the ACP runner and posts the verdict it wrote to the output file', async () => {
    const { core, key, calls, r, runnerConfig } = setup(
      { reviewers: [{ engine: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' }] },
      () => aiReviewBody(0, 'antigravity'),
    );
    await r.tick();
    expect(calls).toHaveLength(1);
    const req = calls[0]!.req;
    expect(req.command).toBe('node');
    expect(req.args.slice(0, 2)).toEqual(['/abs/runner.js', '--config']);
    expect(req.stdin).toContain(key);
    const config = runnerConfig();
    expect(config).toMatchObject({ command: 'antigravity.exe', readOnly: true, model: 'gemini-4-neon', effort: 'high', mcpServers: [] });
    expect(String(config['outputFile'])).toMatch(/\.out$/);
    calls[0]!.child.emitStdout(line(RESULT));
    await calls[0]!.child.exit(0);
    expect(core.getTask(key).aiReview).toMatchObject({ verdict: 'clean', reviewer: 'antigravity' });
    r.stop();
  });

  it('records the review session usage against the task', async () => {
    const { core, key, calls, r } = setup({ engine: 'antigravity' }, () => aiReviewBody(1, 'antigravity'));
    await r.tick();
    calls[0]!.child.emitStdout(line(RESULT));
    await calls[0]!.child.exit(0);
    expect(core.getTask(key).metrics.tokenBreakdown).toEqual([
      expect.objectContaining({ role: 'review', agent: 'antigravity', model: 'gemini-4-neon', tokensIn: 1000, tokensOut: 30 }),
    ]);
    r.stop();
  });

  it('records usage from a result line that arrives after exit', async () => {
    const { core, key, calls, r } = setup({ engine: 'antigravity' }, () => aiReviewBody(0, 'antigravity'));
    await r.tick();
    await calls[0]!.child.exitBeforeOutput(0);
    calls[0]!.child.emitStdout(line(RESULT));
    await calls[0]!.child.close(0);
    expect(core.getTask(key).metrics.tokenBreakdown).toEqual([expect.objectContaining({ agent: 'antigravity', tokensIn: 1000 })]);
    r.stop();
  });

  it('burns an attempt with the runner error when agy fails', async () => {
    const { core, key, calls, r } = setup({ engine: 'antigravity' });
    await r.tick();
    calls[0]!.child.emitStdout(line({ type: 'error', message: 'You are not logged into Antigravity.' }));
    await calls[0]!.child.exit(1);
    expect(core.getTask(key).failure).toMatchObject({ detail: expect.stringContaining('not logged into Antigravity') });
    r.stop();
  });

  it('stays off until enabled: a single-engine config falls back to another engine', async () => {
    const core = makeCore();
    seedInReview(core, 'ws', 'Fallback', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(parseConfig({ db: ':memory:', workspaces: ['ws'], visualization: { enabled: false }, engine: 'antigravity' }),
      makeDeps(core, spawn, { console: makeFakeConsole() }));
    await r.tick();
    expect(calls[0]!.req.command).toBe('claude.exe');
    r.stop();
  });
});
