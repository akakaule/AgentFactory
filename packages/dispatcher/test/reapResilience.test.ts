import { describe, it, expect } from 'vitest';
import { Dispatcher } from '../src/dispatcher.js';
import { parseCliResultText } from '../src/metrics.js';
import { makeCore, seedQueued, makeConfig, makeDeps, makeFakeSpawn, makeFakeConsole } from './helpers.js';

describe('parseCliResultText', () => {
  it('extracts and trims the human-readable result string from a claude JSON envelope', () => {
    const stdout = 'Warning: no stdin\n' + JSON.stringify({
      type: 'result',
      result: '  Code committed in .worktrees/AF-275; verify hit inotify limit 128.  ',
    });
    expect(parseCliResultText(stdout)).toBe('Code committed in .worktrees/AF-275; verify hit inotify limit 128.');
    expect(parseCliResultText('not json')).toBeNull();
  });
});

describe('dispatcher reap resilience and worker summary', () => {
  it('retries a failed reap on the next tick once the board recovers, including the worker result summary', async () => {
    const core = makeCore('ws', '/repo');
    const key = seedQueued(core, 'ws', 'Simple refactor');

    // Simulate a board outage specifically during the worker's exit reap
    let boardDown = false;
    const wrappedCore = new Proxy(core, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver);
        if (typeof val !== 'function') return val;
        return (...args: unknown[]) => {
          if (boardDown && (prop === 'listTasks' || prop === 'getTask' || prop === 'releaseClaim')) {
            throw new Error('fetch failed');
          }
          return (val as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });

    const { spawn, calls } = makeFakeSpawn();
    const fakeConsole = makeFakeConsole();
    const d = new Dispatcher(
      makeConfig({ workspaces: ['ws'], maxAttempts: 2 }),
      makeDeps(wrappedCore, spawn, { console: fakeConsole }),
    );

    // Tick 1: spawns worker
    await d.tick();
    expect(calls).toHaveLength(1);
    const label = calls[0]!.req.env['AGENTFACTORY_WORKER']!;
    core.claimNextTask({ workspace: 'ws', claimedBy: label });
    expect(core.getTask(key).status).toBe('in_progress');

    // Worker finishes coding, emits JSON result explaining board outage, and exits while board is down
    boardDown = true;
    calls[0]!.child.emitStdout(
      JSON.stringify({
        type: 'result',
        result: 'Committed on feature/AF-275, but AgentFactory server returned fetch failed during push.',
      }),
    );
    await calls[0]!.child.exit(0);

    // Task is still in_progress while board is down, and dispatcher logged that reap will retry
    boardDown = false;
    expect(core.getTask(key).status).toBe('in_progress');
    expect(fakeConsole.warnings.some((w) => w.includes('will retry next tick'))).toBe(true);

    // Next tick after board recovers: pending reap drains, releases the claim, and posts the worker summary
    await d.tick();
    const after = core.getTask(key);
    expect(after.activity.some((a) => a.type === 'comment' && a.body.includes('Worker summary:') && a.body.includes('Committed on feature/AF-275'))).toBe(true);
    // Task was released to queued (and re-spawned for attempt 2 on this tick)
    expect(calls).toHaveLength(2);
    expect(after.status).toBe('queued');
  });
});
