import { describe, it, expect, afterEach, vi } from 'vitest';
import { InvalidTransitionError, openCore, createHttpCore, buildVersion, type Core } from '@agentfactory/core';
import { buildApp } from '../../web/server/app.js';
import { Dispatcher, sanitizeWorkerBaseEnv } from '../src/dispatcher.js';
import {
  makeCore,
  seedQueued,
  seedQueuedStage,
  makeConfig,
  makeDeps,
  makeFakeSpawn,
  makeFakeConsole,
} from './helpers.js';

/** The merged claudeArgs tail of a spawn argv — everything after the --allowedTools value. */
const argsTail = (args: string[]): string[] => args.slice(args.indexOf('mcp__agentfactory') + 1);

const workerLabel = (env: NodeJS.ProcessEnv): string => {
  const l = env['AGENTFACTORY_WORKER'];
  if (!l) throw new Error('spawn was missing AGENTFACTORY_WORKER');
  return l;
};

/** A foreign worker only wins a task the dispatcher reserved once that reservation outlived
 *  core's 5-minute execution lease — i.e. the dispatcher stopped touching it. Freezes the clock
 *  past the lease (restored after each test). */
const stallPastReservationLease = (): void => { vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60_000 }); };
afterEach(() => { vi.useRealTimers(); });

// ---------------------------------------------------------------------------
// spawn gating
// ---------------------------------------------------------------------------
describe('spawn gating', () => {
  it('spawns nothing when the queue is empty', async () => {
    const core = makeCore();
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));
    await d.tick();
    expect(calls.length).toBe(0);
  });

  it('spawns at most maxConcurrent, one per queued task, with distinct labels and the repo cwd', async () => {
    const core = makeCore('ws', '/repo/ws');
    const k1 = seedQueued(core, 'ws', 'One');
    const k2 = seedQueued(core, 'ws', 'Two');
    seedQueued(core, 'ws', 'Three');
    const { spawn, calls } = makeFakeSpawn();
    const mcpFiles = new Map<string, string>();
    const d = new Dispatcher(
      makeConfig({ maxConcurrent: 2 }),
      makeDeps(core, spawn, { console: makeFakeConsole(), writeMcp: (p, c) => void mcpFiles.set(p, c) }),
    );

    await d.tick();
    expect(calls.length).toBe(2); // capped at maxConcurrent, not the 3 queued

    const labels = calls.map((c) => workerLabel(c.req.env));
    expect(new Set(labels).size).toBe(2); // distinct sessions
    expect(labels[0]).toContain(k1); // oldest-first
    expect(labels[1]).toContain(k2);
    expect(calls[0]!.req.cwd).toBe('/repo/ws'); // cwd = workspace repoPath
    expect(calls[0]!.req.env['AGENTFACTORY_WORKSPACE']).toBe('ws');
    expect(calls[0]!.req.command).toBe('claude.exe');

    // --mcp-config points at a written file under logDir, carrying the worker label + db
    const args = calls[0]!.req.args;
    const mcpPath = args[args.indexOf('--mcp-config') + 1]!;
    expect(mcpPath).toContain('/logs/');
    expect(mcpPath.endsWith('.mcp.json')).toBe(true);
    const written = JSON.parse(mcpFiles.get(mcpPath)!);
    expect(written.mcpServers.agentfactory.env.AGENTFACTORY_WORKER).toBe(labels[0]);
    expect(written.mcpServers.agentfactory.env.AGENTFACTORY_DB).toBe(':memory:');

    // a second tick while both are still running adds nothing — slots are full
    await d.tick();
    expect(calls.length).toBe(2);
  });

  it('board mode: workers get BOARD_URL + the worker token, blank DB, and the local clone (#46)', async () => {
    const core = makeCore('ws', '/board-machine/ws');
    seedQueued(core, 'ws', 'Remote work');
    const { spawn, calls } = makeFakeSpawn();
    const mcpFiles = new Map<string, string>();
    const local = process.platform === 'win32' ? 'C:\\clones\\ws' : '/clones/ws';
    const d = new Dispatcher(
      makeConfig({
        db: undefined,
        board: { url: 'http://board:8787', token: 'supervisor-secret', workerToken: 'worker-plain' },
        repoPathOverrides: { ws: local },
      }),
      makeDeps(core, spawn, { console: makeFakeConsole(), writeMcp: (p, c) => void mcpFiles.set(p, c) }),
    );

    await d.tick();
    expect(calls.length).toBe(1);
    // spawn cwd is the machine-local clone, not the board's path
    expect(calls[0]!.req.cwd).toBe(local);

    const args = calls[0]!.req.args;
    const written = JSON.parse(mcpFiles.get(args[args.indexOf('--mcp-config') + 1]!)!);
    const env = written.mcpServers.agentfactory.env;
    expect(env.AGENTFACTORY_BOARD_URL).toBe('http://board:8787');
    expect(env.AGENTFACTORY_TOKEN).toBe('worker-plain'); // NOT the supervisor token
    expect(env.AGENTFACTORY_DB).toBe(''); // blank = unset for the MCP entry
    expect(env.AGENTFACTORY_REPO_PATH).toBe(local);
  });

  it('reports the version of its own build on the heartbeat', async () => {
    const core = makeCore();
    const { spawn } = makeFakeSpawn();
    const stamped = new Dispatcher(makeConfig({ name: 'dispatcher-vm' }), { ...makeDeps(core, spawn, { console: makeFakeConsole() }), version: '0.3.0-2-gabc1234' });
    await stamped.tick();
    expect(core.listSupervisors().find((s) => s.name === 'dispatcher-vm')?.version).toBe('0.3.0-2-gabc1234');

    // without one given it reports the build this process loaded
    const own = new Dispatcher(makeConfig({ name: 'dispatcher-own' }), makeDeps(core, spawn, { console: makeFakeConsole() }));
    await own.tick();
    expect(core.listSupervisors().find((s) => s.name === 'dispatcher-own')?.version).toBe(buildVersion());
  });

  it('reports its host on the heartbeat and hands the same host to its workers', async () => {
    const core = makeCore();
    seedQueued(core, 'ws', 'Work');
    const { spawn, calls } = makeFakeSpawn();
    const mcpFiles = new Map<string, string>();
    const d = new Dispatcher(
      makeConfig({ name: 'dispatcher-vm' }),
      { ...makeDeps(core, spawn, { console: makeFakeConsole(), writeMcp: (p, c) => void mcpFiles.set(p, c) }), host: 'agentvm01' },
    );

    await d.tick();
    expect(core.listSupervisors().find((s) => s.name === 'dispatcher-vm')?.host).toBe('agentvm01');
    const args = calls[0]!.req.args;
    const env = JSON.parse(mcpFiles.get(args[args.indexOf('--mcp-config') + 1]!)!).mcpServers.agentfactory.env;
    expect(env.AGENTFACTORY_HOST).toBe('agentvm01');
  });

  it('leaves a task bound to another host alone and runs it on its own host', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Workstation only');
    core.updateTask(key, { targetHost: 'CTX-WS1' });

    const elsewhere = makeFakeSpawn();
    const log = makeFakeConsole();
    const vm = new Dispatcher(makeConfig({ name: 'dispatcher-vm' }), { ...makeDeps(core, elsewhere.spawn, { console: log }), host: 'agentvm01' });
    await vm.tick();
    await vm.tick();
    expect(elsewhere.calls).toHaveLength(0);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toBeNull(); // no attempt spent
    expect(log.logs.filter((l) => l.includes(`${key}: runs on host CTX-WS1`))).toHaveLength(1);

    const here = makeFakeSpawn();
    const ws1 = new Dispatcher(makeConfig({ name: 'dispatcher-ws1' }), { ...makeDeps(core, here.spawn, { console: makeFakeConsole() }), host: 'ctx-ws1' });
    await ws1.tick();
    expect(here.calls).toHaveLength(1);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1 });
  });

  it('board mode without an override warns once and falls back to the board path', async () => {
    const core = makeCore('ws', '/board-machine/ws');
    seedQueued(core, 'ws', 'One');
    seedQueued(core, 'ws', 'Two');
    const { spawn, calls } = makeFakeSpawn();
    const fake = makeFakeConsole();
    const d = new Dispatcher(
      makeConfig({ db: undefined, board: { url: 'http://b', token: 't' }, maxConcurrent: 2 }),
      makeDeps(core, spawn, { console: fake }),
    );

    await d.tick();
    expect(calls[0]!.req.cwd).toBe('/board-machine/ws');
    expect(fake.warnings.filter((w) => w.includes('no repoPathOverride'))).toHaveLength(1); // once, not per session
  });

  it('db mode: backend keys are written blank so inherited env cannot flip the worker (#46)', async () => {
    const core = makeCore();
    seedQueued(core, 'ws', 'Local work');
    const { spawn, calls } = makeFakeSpawn();
    const mcpFiles = new Map<string, string>();
    const d = new Dispatcher(
      makeConfig(),
      makeDeps(core, spawn, { console: makeFakeConsole(), writeMcp: (p, c) => void mcpFiles.set(p, c) }),
    );

    await d.tick();
    const args = calls[0]!.req.args;
    const env = JSON.parse(mcpFiles.get(args[args.indexOf('--mcp-config') + 1]!)!).mcpServers.agentfactory.env;
    expect(env.AGENTFACTORY_DB).toBe(':memory:');
    expect(env.AGENTFACTORY_BOARD_URL).toBe('');
    expect(env.AGENTFACTORY_TOKEN).toBe('');
    expect(env.AGENTFACTORY_REPO_PATH).toBeUndefined();
  });

  it('does not re-spawn a task whose session is still running (no double claim)', async () => {
    const core = makeCore();
    seedQueued(core, 'ws', 'One');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ maxConcurrent: 1 }), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await d.tick();
    await d.tick(); // task still queued (session hasn't claimed yet), but already being served
    expect(calls.length).toBe(1);
  });

  it('does not spawn a worker for a queued task with unmet dependencies', async () => {
    const core = makeCore();
    const prerequisite = core.createTask({
      title: 'Prerequisite', spec: 'spec', acceptanceCriteria: 'criteria', workspace: 'ws',
    });
    const waiting = seedQueued(core, 'ws', 'Waiting');
    core.addTaskDependency(waiting, prerequisite.key);
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await d.tick();

    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// loop hardening (#45 review findings: re-entrancy, slot holding, release retry)
// ---------------------------------------------------------------------------
describe('loop hardening', () => {
  it('a tick overlapping a slow board call does not double-spawn (re-entrancy guard)', async () => {
    const core = makeCore();
    seedQueued(core, 'ws', 'Slow board');
    const { spawn, calls } = makeFakeSpawn();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    // listTasks slower than the poll interval — the second safeTick fires mid-tick
    const slow = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'listTasks') {
          return async (o: never) => { await gate; return core.listTasks(o); };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as unknown as Core;
    const d = new Dispatcher(makeConfig({ maxConcurrent: 1 }), makeDeps(slow, spawn, { console: makeFakeConsole() }));

    const first = d.safeTick();
    const second = d.safeTick(); // must be a no-op, not a second spawn for the same slot
    release();
    await Promise.all([first, second]);

    expect(calls.length).toBe(1);
  });

  it('a reaping session holds its slot until the release completes (no same-attempt duplicate)', async () => {
    const core = makeCore();
    seedQueued(core, 'ws', 'Crashy');
    const { spawn, calls } = makeFakeSpawn();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slowRelease = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'releaseClaim') {
          return async (key: string) => { await gate; return core.releaseClaim(key); };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as unknown as Core;
    const d = new Dispatcher(makeConfig(), makeDeps(slowRelease, spawn, { console: makeFakeConsole() }));

    await d.tick();
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(calls[0]!.req.env) });
    const drain = calls[0]!.child.exit(1); // reap starts, blocks on the gated release

    await new Promise((r) => setImmediate(r));
    expect(d.runningCount()).toBe(1); // the slot is NOT free while the reap is in flight

    release();
    await drain;
    // the reap resumes once the release unblocks; give the microtask chain a few turns
    for (let i = 0; i < 20 && d.runningCount() > 0; i++) await new Promise((r) => setImmediate(r));
    expect(d.runningCount()).toBe(0); // slot freed only after the reap fully settled
    expect(core.getTask(seedKey(core)).status).toBe('queued');
  });

  it('a transient release failure is retried next tick instead of stranding the claim', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Flaky board');
    const { spawn, calls } = makeFakeSpawn();
    let failures = 1; // fail the first release with a non-transition error (e.g. board 503)
    const flaky = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'releaseClaim') {
          return (k: string) => {
            if (failures-- > 0) throw new Error('board unreachable (503)');
            return core.releaseClaim(k);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as unknown as Core;
    const log = makeFakeConsole();
    // staleClaimMinutes 0: the stale reaper is OFF — the retry queue must do the recovery
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 0 }), makeDeps(flaky, spawn, { now: () => Date.now(), console: log }));

    await d.tick();
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(calls[0]!.req.env) });
    await calls[0]!.child.exit(1); // crash → release fails once → queued for retry
    expect(core.getTask(key).status).toBe('in_progress'); // still stranded after the failure

    await d.tick(); // drainPendingReleases retries and succeeds
    expect(core.getTask(key).status).toBe('queued');
    expect(log.warnings.some((w) => w.includes('will retry'))).toBe(true);
  });
});

/** The single seeded task's key (these tests seed exactly one). */
function seedKey(core: Core): string {
  return core.listTasks({})[0]!.key;
}

// ---------------------------------------------------------------------------
// workspace selection (opt-out model)
// ---------------------------------------------------------------------------
describe('workspace selection', () => {
  const spawnedWorkspaces = (calls: { req: { env: NodeJS.ProcessEnv } }[]): Set<string> =>
    new Set(calls.map((c) => c.req.env['AGENTFACTORY_WORKSPACE']!));

  it('serves every DB workspace when config.workspaces is omitted', async () => {
    const core = makeCore('ws', '/repo/ws');
    core.createWorkspace({ name: 'other', repoPath: '/repo/other' });
    seedQueued(core, 'ws', 'A');
    seedQueued(core, 'other', 'B');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ workspaces: undefined, maxConcurrent: 5 }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );
    await d.tick();
    expect(spawnedWorkspaces(calls)).toEqual(new Set(['ws', 'other']));
  });

  it('picks up a workspace created AFTER startup — no restart (re-read each tick)', async () => {
    const core = makeCore('ws', '/repo/ws');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ workspaces: undefined, maxConcurrent: 5 }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );
    await d.tick();
    expect(calls.length).toBe(0);
    core.createWorkspace({ name: 'late', repoPath: '/repo/late' }); // added while running
    seedQueued(core, 'late', 'L');
    await d.tick();
    expect(spawnedWorkspaces(calls)).toEqual(new Set(['late']));
  });

  it('excludeWorkspaces drops a workspace from the served-all set', async () => {
    const core = makeCore('ws', '/repo/ws');
    core.createWorkspace({ name: 'demo', repoPath: '/repo/demo' });
    seedQueued(core, 'ws', 'A');
    seedQueued(core, 'demo', 'B');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ workspaces: undefined, excludeWorkspaces: ['demo'], maxConcurrent: 5 }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );
    await d.tick();
    expect(spawnedWorkspaces(calls)).toEqual(new Set(['ws']));
  });

  it('still honours an explicit workspaces allowlist (opt-in back-compat)', async () => {
    const core = makeCore('ws', '/repo/ws');
    core.createWorkspace({ name: 'other', repoPath: '/repo/other' });
    seedQueued(core, 'ws', 'A');
    seedQueued(core, 'other', 'B');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ workspaces: ['ws'], maxConcurrent: 5 }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );
    await d.tick();
    expect(spawnedWorkspaces(calls)).toEqual(new Set(['ws']));
  });
});

// ---------------------------------------------------------------------------
// per-stage model / args selection
// ---------------------------------------------------------------------------
describe('per-stage claude args', () => {
  const stageArgs = {
    description: ['--model', 'haiku'],
    plan: ['--model', 'sonnet'],
    implementation: ['--model', 'opus'],
  };

  it('appends the matching stage args after the global claudeArgs', async () => {
    const core = makeCore();
    seedQueuedStage(core, 'ws', 'Build it', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ claudeArgs: ['--global'], stageArgs }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );

    await d.tick();
    // global first, then the implementation-stage override (so --model opus wins)
    expect(argsTail(calls[0]!.req.args)).toEqual(['--global', '--model', 'opus']);
  });

  it('picks the doc-stage args for a description-stage task', async () => {
    const core = makeCore();
    seedQueuedStage(core, 'ws', 'Describe it', 'description');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ claudeArgs: ['--global'], stageArgs }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );

    await d.tick();
    expect(argsTail(calls[0]!.req.args)).toEqual(['--global', '--model', 'haiku']);
  });

  it('falls back to just the global args for a stage with no override', async () => {
    const core = makeCore();
    seedQueuedStage(core, 'ws', 'Plan it', 'plan');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ claudeArgs: ['--global'], stageArgs: { implementation: ['--model', 'opus'] } }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );

    await d.tick();
    expect(argsTail(calls[0]!.req.args)).toEqual(['--global']);
  });
});

// ---------------------------------------------------------------------------
// success path → measured metrics
// ---------------------------------------------------------------------------
describe('success path', () => {
  it('records measured metrics from the CLI result once the session submits', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Ship it');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: log }));

    await d.tick();
    const label = workerLabel(calls[0]!.req.env);

    // simulate the spawned session: it claims via get_next_task (claimedBy = its label)…
    core.claimNextTask({ workspace: 'ws', claimedBy: label });
    // …works and submits…
    core.submitResult(key, { summary: 'done' });
    // …prints the JSON result envelope to stdout, then exits 0.
    calls[0]!.child.emitStdout(
      JSON.stringify({
        type: 'result',
        total_cost_usd: 0.5,
        usage: { input_tokens: 1200, output_tokens: 300 },
        modelUsage: { 'claude-opus-4-8': {} },
      }),
    );
    await calls[0]!.child.exit(0);

    const t = core.getTask(key);
    expect(t.status).toBe('in_review');
    expect(t.metrics.costUsd).toBe(0.5);
    expect(t.metrics.tokensIn).toBe(1200);
    expect(t.metrics.tokensOut).toBe(300);
    expect(t.metrics.model).toBe('claude-opus-4-8');
    expect(d.runningCount('ws')).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// live agent session (the Live view's data)
// ---------------------------------------------------------------------------
describe('live agent session', () => {
  it('a claim starts a live session and a crash ends it (no lingering "running")', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Live then crash');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await d.tick();
    const label = workerLabel(calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label });
    expect(core.listLiveAgents().map((a) => a.key)).toContain(key); // live while working

    await calls[0]!.child.exit(1); // crash without submitting → release + retry
    expect(core.getTask(key).status).toBe('queued');
    expect(core.listLiveAgents()).toHaveLength(0); // ended by the reap safety-net
  });

  it('a clean submit + exit leaves no live session', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Live then submit');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await d.tick();
    const label = workerLabel(calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label });
    core.submitResult(key, { summary: 'done' }); // submit ends it
    expect(core.listLiveAgents()).toHaveLength(0);
    await calls[0]!.child.exit(0);
    expect(core.listLiveAgents()).toHaveLength(0); // reap end is idempotent
  });

  it('terminates a repair worker when the watcher completes its merged delivery', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Merged while repairing', spec: 'spec', acceptanceCriteria: 'criteria', workspace: 'ws' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ workspace: 'ws', claimedBy: 'seed-worker' });
    core.submitResult(t.key, { summary: 'initial result' });
    core.updateStatus(t.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(t.key).submission!.id });
    const approved = core.getTask(t.key);
    core.beginDelivery(t.key, { provider: 'github', branch: approved.branch!, prUrl: 'https://github.com/acme/widgets/pull/1' });
    core.recordDeliveryCheck(t.key, { prState: 'open', checksState: 'failing', failing: [{ name: 'build', url: null }] });
    core.failDelivery(t.key, { reason: 'ci_failed', detail: 'build failed' });

    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));
    await d.tick();
    const label = workerLabel(calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label });

    core.recordDeliveryCheck(t.key, { prState: 'merged', checksState: 'failing', failing: [{ name: 'build', url: null }] });
    await d.tick();

    expect(calls[0]!.child.killed).toBe(true);
    expect(core.getTask(t.key).status).toBe('done');
    expect(calls).toHaveLength(1);
  });

  it('terminates a worker whose task a human cancels, without a failure note or a spent attempt', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Cancelled mid-run');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));
    await d.tick();
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(calls[0]!.req.env) });
    await d.tick(); // observes the claim
    expect(calls[0]!.child.killed).toBe(false);

    core.updateStatus(key, 'cancelled', 'human');
    await d.tick();
    expect(calls[0]!.child.killed).toBe(true);
    await d.tick(); // settles the reap

    const detail = core.getTask(key);
    expect(detail.status).toBe('cancelled');
    expect(detail.activity.filter((a) => a.type === 'comment' && a.body.startsWith('failure/v1'))).toHaveLength(0);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 0 });
    expect(calls).toHaveLength(1);
  });

  it('still terminates the worker when its task is cancelled and reopened between two ticks', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Cancelled then reopened');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: log }));
    await d.tick();
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(calls[0]!.req.env) });
    await d.tick();

    core.updateStatus(key, 'cancelled', 'human');
    core.updateStatus(key, 'queued', 'human');
    await d.tick();

    expect(calls[0]!.child.killed).toBe(true);
    expect(core.getTask(key).activity.filter((a) => a.type === 'comment' && a.body.startsWith('failure/v1'))).toHaveLength(0);
    expect(log.errors).toEqual([]);
  });

  it('a worker that exits on its own after a cancel is not a failure, and the reopened task runs again', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Exits after cancel');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));
    await d.tick();
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(calls[0]!.req.env) });
    await d.tick();

    core.updateStatus(key, 'cancelled', 'human');
    calls[0]!.child.emitStdout(JSON.stringify({ type: 'result', total_cost_usd: 0.25, usage: { input_tokens: 100, output_tokens: 10 } }));
    await calls[0]!.child.exit(0); // told to stop by update_status, before the dispatcher noticed

    const detail = core.getTask(key);
    expect(detail.activity.filter((a) => a.type === 'comment' && a.body.startsWith('failure/v1'))).toHaveLength(0);
    expect(detail.metrics.costUsd).toBe(0.25); // tokens spent on a cancelled run are still counted
    expect(d.isSkipListed(key)).toBe(false);

    core.updateStatus(key, 'queued', 'human');
    await d.tick();
    expect(calls).toHaveLength(2);
  });

  it('terminates a spawned worker whose queued task is cancelled before it claims', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Cancelled before claim');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));
    await d.tick();

    core.updateStatus(key, 'cancelled', 'human');
    await d.tick();
    expect(calls[0]!.child.killed).toBe(true);
    await d.tick();

    expect(core.getTask(key).status).toBe('cancelled');
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 0 });
    expect(calls).toHaveLength(1);
  });

  it('terminates a worker whose actual claim completed before the dispatcher observed it', async () => {
    const core = makeCore();
    const predictedKey = seedQueued(core, 'ws', 'Predicted');
    const actual = core.createTask({ title: 'Actual repair', spec: 'spec', acceptanceCriteria: 'criteria', workspace: 'ws' });

    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));
    await d.tick();
    const label = workerLabel(calls[0]!.req.env);
    stallPastReservationLease();
    core.claimNextTask({ workspace: 'ws', claimedBy: 'other-worker' });
    core.updateStatus(actual.key, 'queued', 'human');
    core.claimNextTask({ workspace: 'ws', claimedBy: label });
    core.submitResult(actual.key, { summary: 'initial result' });
    core.updateStatus(actual.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(actual.key).submission!.id });
    const approved = core.getTask(actual.key);
    core.beginDelivery(actual.key, { provider: 'github', branch: approved.branch!, prUrl: 'https://github.com/acme/widgets/pull/2' });
    core.recordDeliveryCheck(actual.key, { prState: 'merged', checksState: 'failing', failing: [{ name: 'build', url: null }] });

    expect(core.getTask(predictedKey).status).toBe('in_progress');
    expect(core.getTask(actual.key).status).toBe('done');
    expect(calls[0]!.child.killed).toBe(false);

    await d.tick();

    expect(calls[0]!.child.killed).toBe(true);
    expect(core.getTask(actual.key).status).toBe('done');
    expect(calls).toHaveLength(1);
  });

  it('does not cancel an unrelated actual claim when the predicted task completes', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Predicted repair');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));
    await d.tick();
    stallPastReservationLease();
    core.claimNextTask({ workspace: 'ws', claimedBy: 'other-worker' });
    const actualKey = seedQueued(core, 'ws', 'Actual work');
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(calls[0]!.req.env) });
    core.submitResult(key, { summary: 'done' });
    core.updateStatus(key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(key).submission!.id });
    core.beginDelivery(key, { provider: 'github', branch: core.getTask(key).branch!, prUrl: 'https://github.com/acme/widgets/pull/4' });
    core.recordDeliveryCheck(key, { prState: 'merged', checksState: 'passing' });
    await d.tick();
    expect(calls[0]!.child.killed).toBe(false);
    expect(core.getTask(actualKey).status).toBe('in_progress');
  });

  it('cancels a completed repair even if the task is reopened before the next poll', async () => {
    const core = makeCore();
    const t = core.createTask({ title: 'Reopened repair', spec: 'spec', acceptanceCriteria: 'criteria', workspace: 'ws' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ workspace: 'ws', claimedBy: 'seed-worker' });
    core.submitResult(t.key, { summary: 'initial result' });
    core.updateStatus(t.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(t.key).submission!.id });
    const approved = core.getTask(t.key);
    core.beginDelivery(t.key, { provider: 'github', branch: approved.branch!, prUrl: 'https://github.com/acme/widgets/pull/3' });
    core.recordDeliveryCheck(t.key, { prState: 'open', checksState: 'failing', failing: [{ name: 'build', url: null }] });
    core.failDelivery(t.key, { reason: 'ci_failed', detail: 'build failed' });

    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));
    await d.tick();
    const oldLabel = workerLabel(calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: oldLabel });
    core.recordDeliveryCheck(t.key, { prState: 'merged', checksState: 'failing', failing: [{ name: 'build', url: null }] });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ workspace: 'ws', claimedBy: 'new-worker' });

    await d.tick();

    expect(calls[0]!.child.killed).toBe(true);
    expect(core.getTask(t.key)).toMatchObject({ status: 'in_progress', claimedBy: 'new-worker' });
  });
});

// ---------------------------------------------------------------------------
// OTel token capture (when configured, OTel owns metrics)
// ---------------------------------------------------------------------------
describe('otel token capture', () => {
  it('sets OTEL_* env (incl task.key + bearer) on the spawned session', async () => {
    const core = makeCore();
    seedQueued(core, 'ws', 'Otel');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ otel: { endpoint: 'http://localhost:8787', token: 'svc' } }), makeDeps(core, spawn));

    await d.tick();
    const env = calls[0]!.req.env;
    expect(env['CLAUDE_CODE_ENABLE_TELEMETRY']).toBe('1');
    expect(env['OTEL_EXPORTER_OTLP_ENDPOINT']).toBe('http://localhost:8787');
    expect(env['OTEL_EXPORTER_OTLP_HEADERS']).toContain('Bearer svc');
    expect(env['OTEL_RESOURCE_ATTRIBUTES']).toContain('task.key=');
    expect(env['OTEL_RESOURCE_ATTRIBUTES']).toContain('af.role=worker');
  });

  it('codex worker: the exporter override carries task, worker and workspace like the reviewer', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Otel codex');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ stageEngines: { implementation: 'codex' }, otel: { endpoint: 'http://localhost:8787', token: 'svc' } }),
      makeDeps(core, spawn),
    );

    await d.tick();
    const { args, env } = calls[0]!.req;
    const override = args.find((a) => a.startsWith('otel.exporter='));
    expect(override).toContain(`X-Task-Key="${key}"`);
    expect(override).toContain(`X-AF-Worker="${workerLabel(env)}"`);
    expect(override).toContain('X-AF-Workspace="ws"');
    expect(override).toContain('X-AF-Role="worker"');
    expect(override).toContain('Authorization="Bearer svc"');
    expect(env['OTEL_RESOURCE_ATTRIBUTES']).toBeUndefined(); // codex gets -c config, not the OTLP env
  });

  it('with otel configured, a session exit does NOT write task_metric (OTel owns it)', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Otel');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ otel: { endpoint: 'http://localhost:8787' } }), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await d.tick();
    const label = workerLabel(calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label });
    core.submitResult(key, { summary: 'done' });
    calls[0]!.child.emitStdout(JSON.stringify({ type: 'result', total_cost_usd: 0.5, usage: { input_tokens: 1200, output_tokens: 300 } }));
    await calls[0]!.child.exit(0);

    expect(core.getTask(key).metrics.tokensIn).toBeNull(); // dispatcher skipped the stdout parse
  });
});

// ---------------------------------------------------------------------------
// worker git auth injection (per-workspace PAT → GIT_CONFIG_*)
// ---------------------------------------------------------------------------
describe('worker git auth', () => {
  it('injects the extraheader + a url.insteadOf rewrite when the origin embeds a credential', async () => {
    // a core whose origin resolves to a recognizable https host WITH an embedded credential
    const core = openCore(':memory:', { resolveOrigin: () => 'https://oldpat@github.com/acme/repo' });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    core.updateWorkspace('ws', { pat: 'ghp_secret' });
    seedQueued(core, 'ws', 'Auth');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn));

    await d.tick();
    const env = calls[0]!.req.env;
    expect(env['GIT_CONFIG_COUNT']).toBe('2');
    expect(env['GIT_CONFIG_KEY_0']).toBe('http.https://github.com/acme/repo.extraheader');
    expect(env['GIT_CONFIG_VALUE_0']).toMatch(/^Authorization: Basic /);
    // insteadOf strips the stale embedded credential (remote.origin.url can't be overridden via env)
    expect(env['GIT_CONFIG_KEY_1']).toBe('url.https://github.com/acme/repo.insteadOf');
    expect(env['GIT_CONFIG_VALUE_1']).toBe('https://oldpat@github.com/acme/repo');
    // gh uses GH_TOKEN, independently of Git's HTTP header. Neither goes into argv.
    expect(env['GH_TOKEN']).toBe('ghp_secret');
    expect(JSON.stringify(calls[0]!.req.args)).not.toContain('ghp_secret');
  });

  it('with a bare origin (no embedded credential), injects only the extraheader (no insteadOf)', async () => {
    const core = openCore(':memory:', { resolveOrigin: () => 'https://github.com/acme/repo' });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    core.updateWorkspace('ws', { pat: 'ghp_secret' });
    seedQueued(core, 'ws', 'Auth');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn));

    await d.tick();
    const env = calls[0]!.req.env;
    expect(env['GIT_CONFIG_COUNT']).toBe('1'); // extraheader only — nothing to rewrite
    expect(env['GIT_CONFIG_KEY_0']).toBe('http.https://github.com/acme/repo.extraheader');
  });

  it('injects nothing when no git auth resolves (worker uses ambient git credentials)', async () => {
    // no resolvable origin → resolveGitAuth is null even with a stored PAT → no GIT_CONFIG_*
    const core = openCore(':memory:', { resolveOrigin: () => null });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    core.updateWorkspace('ws', { pat: 'ghp_secret' });
    seedQueued(core, 'ws', 'NoOrigin');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn));

    await d.tick();
    expect(calls[0]!.req.env['GIT_CONFIG_COUNT']).toBeUndefined();
  });

  it('forwards the selected workspace PAT into Codex shells instead of an ambient GitHub identity', async () => {
    const core = openCore(':memory:', { resolveOrigin: () => 'https://github.com/acme/repo' });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    core.updateWorkspace('ws', { pat: 'workspace-secret' });
    seedQueued(core, 'ws', 'Codex auth');
    const { spawn, calls } = makeFakeSpawn();
    const deps = makeDeps(core, spawn);
    deps.baseEnv = { GH_TOKEN: 'unrelated-token', AZURE_CLIENT_SECRET: 'unrelated-secret' };
    const d = new Dispatcher(makeConfig({ stageEngines: { implementation: 'codex' } }), deps);
    await d.tick();
    const { env, args } = calls[0]!.req;
    expect(env['GH_TOKEN']).toBe('workspace-secret');
    const include = args.find(a => a.startsWith('shell_environment_policy.include_only='));
    expect(include).toContain('GIT_CONFIG_VALUE_0');
    expect(include).toContain('GH_TOKEN');
    expect(include).not.toContain('AZURE_CLIENT_SECRET');
    expect(args.join(' ')).not.toContain('workspace-secret');
  });

  it('does not use an Azure DevOps PAT as a GitHub CLI credential', async () => {
    const core = openCore(':memory:', { resolveOrigin: () => 'https://dev.azure.com/acme/project/_git/repo' });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    core.updateWorkspace('ws', { pat: 'ado-secret' });
    seedQueued(core, 'ws', 'ADO auth');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn));
    await d.tick();
    expect(calls[0]!.req.env['GH_TOKEN']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// worker system prompt (configurable per stage/workspace)
// ---------------------------------------------------------------------------
describe('worker system prompt', () => {
  it('passes --append-system-prompt with the resolved worker prompt for the stage', async () => {
    const core = makeCore();
    core.setGlobalPrompts({ 'worker.implementation': 'Always write tests first.' });
    seedQueued(core, 'ws', 'Prompted');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn));

    await d.tick();
    const args = calls[0]!.req.args;
    const i = args.indexOf('--append-system-prompt');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe('Always write tests first.');
  });

  it('omits --append-system-prompt when no worker prompt is configured', async () => {
    const core = makeCore();
    seedQueued(core, 'ws', 'Unprompted');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn));

    await d.tick();
    expect(calls[0]!.req.args).not.toContain('--append-system-prompt');
  });
});

// ---------------------------------------------------------------------------
// crash path → release, retry, skip-list
// ---------------------------------------------------------------------------
describe('crash path', () => {
  it('reconciles a reservation when the worker claims a different task than predicted', async () => {
    const core = makeCore();
    const predicted = seedQueued(core, 'ws', 'Predicted');
    const actual = seedQueued(core, 'ws', 'Actually claimed');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn));

    await d.tick();
    const label = workerLabel(calls[0]!.req.env);
    // the predicted task stopped being claimable before its worker claimed (a new prerequisite)
    const prerequisite = core.createTask({ title: 'Prerequisite', spec: 'spec', acceptanceCriteria: 'criteria', workspace: 'ws' });
    core.addTaskDependency(predicted, prerequisite.key);
    expect(core.claimNextTask({ workspace: 'ws', claimedBy: label })?.key).toBe(actual);
    await calls[0]!.child.exit(1);

    expect(core.getRetryBudget(predicted, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 0 });
    expect(core.getRetryBudget(actual, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1 });
    // Without an execution fence for the reconciled task, exit cleanup leaves release to the stale scan.
    expect(core.getTask(actual).status).toBe('in_progress');
    expect(core.listLiveAgents().map((a) => a.key)).toEqual([actual]);
  });

  it('does not restore a spent retry allowance when the supervisor is reconstructed', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Restart resistant');

    const first = makeFakeSpawn();
    const d1 = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, first.spawn));
    await d1.tick();
    const label1 = workerLabel(first.calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label1 });
    await first.calls[0]!.child.exit(1);

    const second = makeFakeSpawn();
    const d2 = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, second.spawn));
    await d2.tick();
    expect(second.calls).toHaveLength(1);
    const label2 = workerLabel(second.calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label2 });
    await second.calls[0]!.child.exit(1);

    const third = makeFakeSpawn();
    const d3 = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, third.spawn));
    await d3.tick();
    expect(third.calls).toHaveLength(0);
    expect(core.getTask(key).failure?.skipListed).toBe(true);
  });

  it('releases a stranded claim with a log-tail comment, retries, then skip-lists at maxAttempts', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Crashy');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, spawn, { console: log }));

    // attempt 1 — claim then die without submitting
    await d.tick();
    const label1 = workerLabel(calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label1 });
    calls[0]!.child.emitStdout('TypeError: boom\n  at worker.ts:42\n');
    await calls[0]!.child.exit(1);

    let t = core.getTask(key);
    expect(t.status).toBe('queued'); // released within the reap
    const comment = t.activity.find((a) => a.type === 'comment' && a.body.includes('Log tail'));
    expect(comment).toBeTruthy();
    expect(comment!.body).toContain('boom'); // the tail is quoted
    expect(comment!.body).toContain('attempt 1/2');
    expect(d.isSkipListed(key)).toBe(false);

    // attempt 2 — a fresh session, labelled a2
    await d.tick();
    expect(calls.length).toBe(2);
    const label2 = workerLabel(calls[1]!.req.env);
    expect(label2).toContain('-a2');
    core.claimNextTask({ workspace: 'ws', claimedBy: label2 });
    await calls[1]!.child.exit(1);

    t = core.getTask(key);
    expect(t.status).toBe('queued');
    expect(d.isSkipListed(key)).toBe(true); // burned both attempts
    expect(log.warnings.some((w) => w.includes('maxAttempts'))).toBe(true);

    // attempt 3 must NOT spawn — the task is skip-listed
    await d.tick();
    expect(calls.length).toBe(2);
  });

  it('posts a skip-list note when the budget ran out without one, so the board can restart the task', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Pulled back');
    const first = makeFakeSpawn();
    const d1 = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, first.spawn, { console: makeFakeConsole() }));

    // attempt 1 crashes and leaves the usual note (attempt 1/2)
    await d1.tick();
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(first.calls[0]!.req.env) });
    await first.calls[0]!.child.exit(1);
    // attempt 2 is claimed, then a human moves the task back to the queue and the dispatcher
    // restarts before it sees that session end: the attempt is spent, but no note says so
    await d1.tick();
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(first.calls[1]!.req.env) });
    core.updateStatus(key, 'queued', 'human');
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 2 });
    expect(core.getTask(key).failure).toMatchObject({ attempt: 1, skipListed: false });

    const second = makeFakeSpawn();
    const d2 = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, second.spawn, { console: makeFakeConsole() }));
    await d2.tick();
    expect(second.calls).toHaveLength(0);
    expect(core.getTask(key).failure).toMatchObject({ source: 'dispatcher', reason: 'max_attempts', skipListed: true });

    // one note, not one per tick
    await d2.tick();
    const notes = core.getTask(key).activity.filter((a) => a.body.includes('"reason":"max_attempts"'));
    expect(notes).toHaveLength(1);

    // the board's Restart now accepts it, and the dispatcher retries with a fresh budget
    core.restartTask(key);
    await d2.tick();
    expect(second.calls).toHaveLength(1);
  });

  it('retries a skip-listed task after an operator restart clears its failure', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Stuck');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, spawn, { console: log }));

    // burn both attempts → skip-listed
    await d.tick();
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(calls[0]!.req.env) });
    await calls[0]!.child.exit(1);
    await d.tick();
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(calls[1]!.req.env) });
    await calls[1]!.child.exit(1);
    expect(d.isSkipListed(key)).toBe(true);
    expect(core.getTask(key).failure).toMatchObject({ skipListed: true });

    // no respawn while skip-listed
    await d.tick();
    expect(calls.length).toBe(2);

    // operator restarts from the board → failure cleared → dispatcher forgets the burned budget
    core.restartTask(key);
    await d.tick();
    expect(core.getTask(key).failure).toBeNull();
    expect(d.isSkipListed(key)).toBe(false);
    expect(calls.length).toBe(3);
    expect(workerLabel(calls[2]!.req.env)).toContain('-a1'); // a FRESH attempt budget, not -a3
    expect(log.logs.some((l) => l.includes('was restarted from the board'))).toBe(true);
  });

  it('only releases the task carrying its OWN worker label (lost race exits clean)', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Contested');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: log }));

    await d.tick();
    // the session lost the race — a different worker holds the task.
    stallPastReservationLease();
    core.claimNextTask({ workspace: 'ws', claimedBy: 'someone-else' });
    await calls[0]!.child.exit(0);

    const t = core.getTask(key);
    expect(t.status).toBe('in_progress'); // untouched
    expect(t.claimedBy).toBe('someone-else'); // the dispatcher did NOT release another claim
    expect(d.runningCount('ws')).toBe(0);
    expect(log.errors).toEqual([]); // clean exit, no error
  });
});

// ---------------------------------------------------------------------------
// permission-denied path → warn, count the attempt, skip-list
// ---------------------------------------------------------------------------
describe('permission-denied path', () => {
  const denialEnvelope = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    permission_denials: [{ tool_name: 'mcp__agentfactory__get_next_task', tool_use_id: 'toolu_01x', tool_input: {} }],
  });

  it('treats a clean unclaimed exit with denials as a failed attempt and skip-lists at maxAttempts', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Denied');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, spawn, { console: log }));

    // attempt 1 — the session never claims: its MCP tool call is permission-denied
    await d.tick();
    calls[0]!.child.emitStdout(denialEnvelope);
    await calls[0]!.child.exit(0);

    expect(log.warnings.some((w) => w.includes('permission denied') && w.includes('mcp__agentfactory__get_next_task'))).toBe(true);
    expect(d.isSkipListed(key)).toBe(false);
    let t = core.getTask(key);
    expect(t.status).toBe('queued'); // never claimed, nothing to release
    expect(t.activity.some((a) => a.type === 'comment' && a.body.includes('permission denied'))).toBe(true);

    // attempt 2 — same denial burns the last attempt
    await d.tick();
    expect(calls.length).toBe(2);
    calls[1]!.child.emitStdout(denialEnvelope);
    await calls[1]!.child.exit(0);

    expect(d.isSkipListed(key)).toBe(true);
    expect(log.warnings.some((w) => w.includes('maxAttempts'))).toBe(true);

    // no further spawns — the misconfiguration no longer burns sessions forever
    await d.tick();
    expect(calls.length).toBe(2);
  });

  it('keeps the plain clean-exit message when an unclaimed session reports no denials', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Raced');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: log }));

    await d.tick();
    stallPastReservationLease();
    core.claimNextTask({ workspace: 'ws', claimedBy: 'someone-else' }); // lost race
    calls[0]!.child.emitStdout(JSON.stringify({ type: 'result', subtype: 'success', permission_denials: [] }));
    await calls[0]!.child.exit(0);

    expect(log.logs.some((l) => l.includes('claimed nothing'))).toBe(true);
    expect(log.warnings).toEqual([]);
    expect(d.isSkipListed(key)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// two supervisors racing for one queued task
// ---------------------------------------------------------------------------
describe('execution reservation race', () => {
  it('a second dispatcher racing for the same queued task spawns nothing and does not skip-list it', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Contended');
    const first = makeFakeSpawn();
    const second = makeFakeSpawn();
    const secondLog = makeFakeConsole();
    const d1 = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, first.spawn, { console: makeFakeConsole() }));
    const d2 = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, second.spawn, { console: secondLog }));

    await d1.tick();
    await d2.tick(); // budget remains, but d1's live execution owns the task

    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
    expect(d2.isSkipListed(key)).toBe(false);
    expect(secondLog.errors).toEqual([]);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1 });

    const claim = core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(first.calls[0]!.req.env), executionId: first.calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID'] });
    expect(claim?.key).toBe(key);
    expect(core.claimNextTask({ workspace: 'ws', claimedBy: 'ws#other-a1' })).toBeNull();
  });

  it("a second dispatcher polling between the first one's ticks keeps its live pre-claim execution", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const T0 = Date.parse('2026-10-22T12:00:00.000Z');
      vi.setSystemTime(T0);
      const core = makeCore();
      const key = seedQueued(core, 'ws', 'Slow to claim');
      const first = makeFakeSpawn();
      const second = makeFakeSpawn();
      // the first dispatcher touches its execution once a minute; the second polls four times as often
      const d1 = new Dispatcher(makeConfig({ pollSeconds: 60 }), makeDeps(core, first.spawn, { now: () => Date.now(), console: makeFakeConsole() }));
      const d2 = new Dispatcher(makeConfig({ pollSeconds: 15 }), makeDeps(core, second.spawn, { now: () => Date.now(), console: makeFakeConsole() }));

      await d1.tick(); // reserves + spawns at T0; its worker has not claimed yet
      const reserved = first.calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID'];
      vi.setSystemTime(T0 + 45_000); // between d1's ticks
      await d2.tick();

      expect(core.getCurrentExecution(key)?.id).toBe(reserved);
      expect(second.calls).toHaveLength(0);
      expect(core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(first.calls[0]!.req.env), executionId: reserved })?.executionId).toBe(reserved);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// restart recovery of an execution its supervisor abandoned before the worker claimed
// ---------------------------------------------------------------------------
describe('restart recovery of an abandoned pre-claim execution', () => {
  const T0 = Date.parse('2026-10-22T12:00:00.000Z');
  afterEach(() => { vi.useRealTimers(); });

  for (const transport of ['local', 'http'] as const) {
    for (const crash of ['reserved', 'running'] as const) {
      it(`${transport}: a supervisor killed with its execution ${crash} is resumed once — one new execution, one failure/v1 note`, async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(T0);
        // autoFence:false = the board process: it never made the abandoned reservation's claim
        const core = openCore(':memory:', { autoFence: false });
        core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
        const key = seedQueued(core, 'ws', 'Killed before claim');
        // the killed supervisor's reservation: never spawned (reserved), or spawned and marked
        // running but its worker tree was killed before claiming
        const abandoned = core.reserveExecution(key, {
          operation: 'dispatcher:implementation', maxAttempts: 2, owner: `ws#${key}`, startImmediately: crash === 'running',
        })!;
        const { spawn, calls } = makeFakeSpawn();
        const deps = makeDeps(core, spawn, { now: () => Date.now(), console: makeFakeConsole() });
        let config = makeConfig({ maxAttempts: 2 });
        if (transport === 'http') {
          const app = buildApp(core, { auth: { mode: 'token' } });
          const fetchImpl = ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch;
          const supervisorToken = core.createApiToken({ label: 'dispatcher-2', isService: true, isSupervisor: true }).token;
          const workerToken = core.createApiToken({ label: 'worker', isService: true }).token;
          config = makeConfig({ db: undefined, board: { url: 'http://board', token: supervisorToken, workerToken }, maxAttempts: 2 });
          deps.core = createHttpCore('http://board', supervisorToken, { fetchImpl }) as unknown as typeof deps.core;
        }
        const restarted = new Dispatcher(config, deps);

        vi.setSystemTime(T0 + 6 * 60_000); // the restart comes after the 5-minute execution lease
        await restarted.tick();
        await restarted.tick(); // a second poll neither respawns nor notes the abandonment again

        expect(calls).toHaveLength(1);
        const fresh = calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID'];
        expect(fresh).toBeTruthy();
        expect(fresh).not.toBe(abandoned.id);
        expect(core.getCurrentExecution(key)?.id).toBe(fresh);
        const notes = core.getTask(key).activity.filter((a) => a.type === 'comment' && a.body.startsWith('failure/v1'));
        expect(notes).toHaveLength(1);
        expect(notes[0]!.body).toContain(abandoned.id);
      });
    }
  }
});

describe('human cancel over the board transport', () => {
  it('http: terminates a claimed worker whose task a human cancels, without a failure note', async () => {
    const core = openCore(':memory:', { autoFence: false });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    const key = seedQueued(core, 'ws', 'Cancelled over HTTP');
    const app = buildApp(core, { auth: { mode: 'token' } });
    const fetchImpl = ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch;
    const supervisorToken = core.createApiToken({ label: 'dispatcher', isService: true, isSupervisor: true }).token;
    const workerToken = core.createApiToken({ label: 'worker', isService: true }).token;
    const { spawn, calls } = makeFakeSpawn();
    const deps = makeDeps(core, spawn, { console: makeFakeConsole() });
    deps.core = createHttpCore('http://board', supervisorToken, { fetchImpl }) as unknown as typeof deps.core;
    const d = new Dispatcher(makeConfig({ db: undefined, board: { url: 'http://board', token: supervisorToken, workerToken } }), deps);

    await d.tick();
    const executionId = calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID'];
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(calls[0]!.req.env), ...(executionId ? { executionId } : {}) });
    await d.tick();
    core.updateStatus(key, 'cancelled', 'human');
    await d.tick();
    expect(calls[0]!.child.killed).toBe(true);
    await d.tick();

    const detail = core.getTask(key);
    expect(detail.status).toBe('cancelled');
    expect(detail.activity.filter((a) => a.type === 'comment' && a.body.startsWith('failure/v1'))).toHaveLength(0);
    expect(calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// session timeout
// ---------------------------------------------------------------------------
describe('session timeout', () => {
  it('kills a session past maxSessionMinutes, releases its claim, and retries', async () => {
    let nowMs = 0;
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Slow');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig({ maxSessionMinutes: 10 }), makeDeps(core, spawn, { now: () => nowMs, console: log }));

    await d.tick(); // spawn at t=0
    const label = workerLabel(calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label });

    nowMs = 11 * 60_000; // past the 10-minute cap
    await d.tick(); // enforceTimeouts → kill → reap → release → retry

    expect(calls[0]!.child.killed).toBe(true);
    const t = core.getTask(key);
    expect(t.status).toBe('queued');
    const comment = t.activity.find((a) => a.type === 'comment' && a.body.includes('timed out'));
    expect(comment).toBeTruthy();
    // released, then re-served in the same cycle as attempt 2
    expect(calls.length).toBe(2);
    expect(workerLabel(calls[1]!.req.env)).toContain('-a2');
  });

  it('kills through the process-TREE hook — a bare child.kill would orphan the worker behind a cmd shim', async () => {
    let nowMs = 0;
    const core = makeCore();
    seedQueued(core, 'ws', 'Slow');
    const { spawn, calls } = makeFakeSpawn();
    const treeKills: Array<{ pid: number | undefined; signal: NodeJS.Signals }> = [];
    const d = new Dispatcher(
      makeConfig({ maxSessionMinutes: 10 }),
      makeDeps(core, spawn, {
        now: () => nowMs,
        console: makeFakeConsole(),
        terminateProcessTree: (child, signal) => { treeKills.push({ pid: child.pid, signal }); child.kill(signal); },
      }),
    );

    await d.tick();
    core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(calls[0]!.req.env) });
    nowMs = 11 * 60_000;
    await d.tick();

    expect(treeKills).toEqual([{ pid: calls[0]!.child.pid, signal: 'SIGKILL' }]);
  });
});

// ---------------------------------------------------------------------------
// session timeout vs. worker heartbeats (clock-controlled: the board and the dispatcher share
// one faked Date, so heartbeat age and session age are measured on the same clock)
// ---------------------------------------------------------------------------
describe('session timeout respects fresh worker heartbeats', () => {
  const MIN = 60_000;
  const T0 = Date.parse('2026-10-22T12:00:00.000Z');
  afterEach(() => { vi.useRealTimers(); });

  it('keeps a slow local worker with a fresh board heartbeat past maxSessionMinutes, and kills it once silent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Slow but alive');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ maxSessionMinutes: 10, sessionIdleMinutes: 5 }),
      makeDeps(core, spawn, { now: () => Date.now(), console: makeFakeConsole() }),
    );

    await d.tick(); // spawn at T0
    const env = calls[0]!.req.env;
    const claim = core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(env), executionId: env['AGENTFACTORY_EXECUTION_ID'] })!;
    vi.setSystemTime(T0 + 8 * MIN);
    core.reportProgress(key, { message: 'running the test suite', executionId: claim.executionId });

    vi.setSystemTime(T0 + 11 * MIN); // past the 10-minute cap, 3 minutes after the last heartbeat
    await d.tick();
    expect(calls[0]!.child.killed).toBe(false);
    expect(core.getTask(key).status).toBe('in_progress');

    vi.setSystemTime(T0 + 14 * MIN); // 6 minutes of silence > sessionIdleMinutes
    await d.tick();
    expect(calls[0]!.child.killed).toBe(true);
    expect(core.getTask(key).activity.some((a) => a.body.includes('timed out'))).toBe(true);
  });

  it('sessionIdleMinutes 0 makes maxSessionMinutes a hard cap even with a fresh heartbeat', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Hard cap');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ maxSessionMinutes: 10, sessionIdleMinutes: 0 }),
      makeDeps(core, spawn, { now: () => Date.now(), console: makeFakeConsole() }),
    );

    await d.tick();
    const env = calls[0]!.req.env;
    const claim = core.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(env), executionId: env['AGENTFACTORY_EXECUTION_ID'] })!;
    vi.setSystemTime(T0 + 10 * MIN);
    core.reportProgress(key, { message: 'busy', executionId: claim.executionId });
    vi.setSystemTime(T0 + 11 * MIN);
    await d.tick();

    expect(calls[0]!.child.killed).toBe(true);
  });

  it('keeps a remote worker heartbeating over the HTTP board alive past maxSessionMinutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const core = makeCore();
    const app = buildApp(core, { auth: { mode: 'token' } });
    const fetchImpl = ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch;
    const supervisorToken = core.createApiToken({ label: 'dispatcher-1', isService: true, isSupervisor: true }).token;
    const workerToken = core.createApiToken({ label: 'remote-worker', isService: true }).token;
    const worker = createHttpCore('http://board', workerToken, { fetchImpl });
    const key = seedQueued(core, 'ws', 'Remote and alive');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ db: undefined, board: { url: 'http://board', token: supervisorToken, workerToken }, maxSessionMinutes: 10, sessionIdleMinutes: 5 }),
      { ...makeDeps(core, spawn, { now: () => Date.now(), console: makeFakeConsole() }), core: createHttpCore('http://board', supervisorToken, { fetchImpl }) },
    );

    await d.tick(); // spawn at T0, reserved over HTTP
    const env = calls[0]!.req.env;
    expect(env['AGENTFACTORY_BOARD_URL']).toBe('http://board');
    await worker.claimNextTask({ workspace: 'ws', claimedBy: workerLabel(env), executionId: env['AGENTFACTORY_EXECUTION_ID'] });
    vi.setSystemTime(T0 + 8 * MIN);
    await worker.reportProgress(key, { message: 'still building remotely' });

    vi.setSystemTime(T0 + 11 * MIN); // past the cap, heartbeat 3 minutes old
    await d.tick();
    expect(calls[0]!.child.killed).toBe(false);
    expect(core.getTask(key).status).toBe('in_progress');
  });
});

// ---------------------------------------------------------------------------
// stale-claim reaper (DB-scan recovery of orphaned in_progress claims)
// ---------------------------------------------------------------------------
describe('stale-claim reaper', () => {
  const HOUR = 3_600_000;
  // The core stamps DB rows with real system time (nowIso), while deps.now() is injected.
  // Offsetting deps.now() into the future makes a just-made claim look that many ms stale,
  // and — because a spawned session's startedAtMs uses the same offset clock — keeps
  // enforceTimeouts inert (its elapsed measurement nets the offset out to ~0).
  const staleNow = (ms: number) => () => Date.now() + ms;

  it('reaps a stale interactive claim, posts a stale failure note, and respawns it', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Abandoned');
    // an interactive /work-task style claim: plain workspace label, no live dispatcher child
    core.claimNextTask({ workspace: 'ws', claimedBy: 'ws' });
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 120 }), makeDeps(core, spawn, { now: staleNow(3 * HOUR), console: log }));

    await d.tick();

    const t = core.getTask(key);
    // released and re-served in the same tick as a fresh dispatcher attempt
    expect(calls.length).toBe(1);
    expect(workerLabel(calls[0]!.req.env)).toBe(`ws#${key}-a1`);
    const comment = t.activity.find((a) => a.type === 'comment' && a.body.includes('failure/v1'));
    expect(comment).toBeTruthy();
    expect(comment!.body).toContain('"reason":"stale"');
    expect(comment!.body).toContain('"source":"dispatcher"');
    // a foreign claim carries no attempt budget, so no attempt bookkeeping in the note
    expect(comment!.body).not.toContain('"attempt"');
    expect(d.isSkipListed(key)).toBe(false);
    // the orphaned live session row was ended by the release
    expect(core.listLiveAgents().some((a) => a.key === key)).toBe(false);
    expect(log.logs.some((l) => l.includes('reaping stale claim'))).toBe(true);
  });

  it('never reaps its own live child', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Working');
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 120 }), makeDeps(core, spawn, { now: staleNow(3 * HOUR), console: makeFakeConsole() }));

    await d.tick(); // spawn
    const label = workerLabel(calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label });

    await d.tick(); // the reaper must skip the live child despite the stale-looking offset clock

    const t = core.getTask(key);
    expect(t.status).toBe('in_progress');
    expect(t.claimedBy).toBe(label);
    expect(calls[0]!.child.killed).toBe(false);
    expect(t.activity.some((a) => a.body.includes('failure/v1'))).toBe(false);
    expect(calls.length).toBe(1); // not respawned
  });

  it('leaves a claim whose heartbeat is within the threshold', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Recent');
    core.claimNextTask({ workspace: 'ws', claimedBy: 'ws' });
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 120 }), makeDeps(core, spawn, { now: staleNow(30 * 60_000), console: makeFakeConsole() }));

    await d.tick(); // 30m < 120m ⇒ not stale

    const t = core.getTask(key);
    expect(t.status).toBe('in_progress');
    expect(t.activity.some((a) => a.body.includes('failure/v1'))).toBe(false);
    expect(calls.length).toBe(0);
  });

  it('falls back to claimed_at when the live session row is gone', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'NoSession');
    core.claimNextTask({ workspace: 'ws', claimedBy: 'ws' });
    core.endAgentSession(key); // drop the live heartbeat row; only task.claimed_at remains
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 120 }), makeDeps(core, spawn, { now: staleNow(3 * HOUR), console: makeFakeConsole() }));

    await d.tick();

    const t = core.getTask(key);
    expect(t.activity.some((a) => a.type === 'comment' && a.body.includes('"reason":"stale"'))).toBe(true);
    expect(calls.length).toBe(1); // respawned from the claimed_at fallback
  });

  it('tolerates a race where the release transition is no longer valid', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Racy');
    core.claimNextTask({ workspace: 'ws', claimedBy: 'ws' });
    const { spawn } = makeFakeSpawn();
    const log = makeFakeConsole();
    // releaseClaim throws as if a human settled the task in the gap before release
    const racy = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'releaseClaim') return () => { throw new InvalidTransitionError('in_progress -> queued raced'); };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as unknown as Core;
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 120 }), makeDeps(racy, spawn, { now: staleNow(3 * HOUR), console: log }));

    await expect(d.tick()).resolves.toBeUndefined(); // never throws out of the tick

    // release-first ordering ⇒ no spurious failure note when the release lost the race
    expect(core.getTask(key).activity.some((a) => a.body.includes('failure/v1'))).toBe(false);
    expect(d.isSkipListed(key)).toBe(false);
    expect(log.logs.some((l) => l.toLowerCase().includes('race'))).toBe(true);
  });

  it('aborts silently when the task advanced out of in_progress before release', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Advanced');
    core.claimNextTask({ workspace: 'ws', claimedBy: 'ws' });
    const { spawn, calls } = makeFakeSpawn();
    // the freshness re-check sees the task already moved to in_review (a concurrent submit)
    const proxy = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'getTask') return (k: string) => ({ ...target.getTask(k), status: 'in_review' });
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as unknown as Core;
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 120 }), makeDeps(proxy, spawn, { now: staleNow(3 * HOUR), console: makeFakeConsole() }));

    await d.tick();

    const t = core.getTask(key); // the real task was never released or commented on
    expect(t.status).toBe('in_progress');
    expect(t.activity.some((a) => a.body.includes('failure/v1'))).toBe(false);
    expect(calls.length).toBe(0);
  });

  it('skip-lists a dispatcher-orphaned claim at the attempt cap and does not respawn it', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Orphan');
    core.claimNextTask({ workspace: 'ws', claimedBy: `ws#${key}-a2` }); // orphaned at attempt 2
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 120, maxAttempts: 2 }), makeDeps(core, spawn, { now: staleNow(3 * HOUR), console: log }));

    await d.tick();

    const t = core.getTask(key);
    expect(t.status).toBe('queued');
    const comment = t.activity.find((a) => a.body.includes('"reason":"stale"'));
    expect(comment!.body).toContain('attempt 2/2');
    expect(d.isSkipListed(key)).toBe(true);
    expect(t.activity.some((a) => a.body.includes('"reason":"max_attempts"'))).toBe(true);
    expect(calls.length).toBe(0); // skip-listed ⇒ not respawned
  });

  it('re-serves a stale dispatcher-orphan below the cap as the next attempt', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'OrphanRetry');
    core.claimNextTask({ workspace: 'ws', claimedBy: `ws#${key}-a1` });
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 120, maxAttempts: 2 }), makeDeps(core, spawn, { now: staleNow(3 * HOUR), console: makeFakeConsole() }));

    await d.tick();

    expect(core.getTask(key).status).toBe('queued');
    expect(d.isSkipListed(key)).toBe(false);
    expect(calls.length).toBe(1);
    // the parsed attempt carried across the reap ⇒ the respawn is attempt 2
    expect(workerLabel(calls[0]!.req.env)).toBe(`ws#${key}-a2`);
  });

  it('a restarted supervisor reaps an orphan whose execution fence it never saw, and resumes it once', async () => {
    // autoFence:false = a process that did NOT make the claim (the worker's MCP server did), so
    // no execution id is cached in this facade — exactly a supervisor after a restart.
    const core = openCore(':memory:', { autoFence: false });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    const key = seedQueued(core, 'ws', 'KilledTree');
    const orphan = core.claimNextTask({ workspace: 'ws', claimedBy: `ws#${key}-a1` })!;
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 120, maxAttempts: 3 }), makeDeps(core, spawn, { now: staleNow(3 * HOUR), console: makeFakeConsole() }));

    await d.tick();
    await d.tick(); // a second poll must not spawn a duplicate for the same task

    expect(calls.length).toBe(1);
    expect(workerLabel(calls[0]!.req.env)).toBe(`ws#${key}-a2`);
    const resumed = core.claimNextTask({ workspace: 'ws', claimedBy: `ws#${key}-a2`, taskKey: key })!;
    expect(resumed.executionId).not.toBe(orphan.executionId);
    // the killed worker's late output is rejected once the replacement holds the claim
    expect(() => core.submitResult(key, { summary: 'late', executionId: orphan.executionId })).toThrow(InvalidTransitionError);
    expect(() => core.reportProgress(key, { message: 'late', executionId: orphan.executionId })).toThrow(InvalidTransitionError);
  });

  it('does nothing when staleClaimMinutes is 0', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Disabled');
    core.claimNextTask({ workspace: 'ws', claimedBy: 'ws' });
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(makeConfig({ staleClaimMinutes: 0 }), makeDeps(core, spawn, { now: staleNow(3 * HOUR), console: makeFakeConsole() }));

    await d.tick();

    const t = core.getTask(key);
    expect(t.status).toBe('in_progress');
    expect(t.activity.some((a) => a.body.includes('failure/v1'))).toBe(false);
    expect(calls.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// transcript capture (live tail + persisted artifact)
// ---------------------------------------------------------------------------
describe('transcript capture', () => {
  const userLine = (uuid: string, text: string) =>
    JSON.stringify({ type: 'user', message: { role: 'user', content: text }, uuid, timestamp: '2026-06-27T00:00:00.000Z' });

  /** A fake transcript file the test grows; tailFile hands back whole lines from `offset`. */
  function fakeTranscriptFs() {
    const PATH = '/proj/sess-1.jsonl';
    const state = { content: '' };
    return {
      state,
      deps: {
        uuid: () => 'sess-1',
        findTranscript: () => (state.content ? PATH : null),
        tailFile: (p: string, offset: number) => {
          if (p !== PATH) return null;
          const lastNl = state.content.lastIndexOf('\n');
          if (lastNl < offset) return { chunk: '', offset };
          return { chunk: state.content.slice(offset, lastNl + 1), offset: lastNl + 1 };
        },
        readFile: (p: string) => (p === PATH ? state.content : null),
      },
    };
  }

  it('forces the session id, tails live, then persists the full transcript on a clean exit', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Talk');
    const { spawn, calls } = makeFakeSpawn();
    const { state, deps } = fakeTranscriptFs();
    const d = new Dispatcher(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole(), ...deps }));

    await d.tick(); // spawn
    const args = calls[0]!.req.args;
    expect(args[args.indexOf('--session-id') + 1]).toBe('sess-1');
    const label = workerLabel(calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label });

    state.content = userLine('u1', 'hello') + '\n';
    await d.tick(); // tailTranscripts → appendTranscript on the claimed key
    let tr = core.getTranscript(key);
    expect(tr.state).toBe('live');
    expect(tr.blocks[0]).toMatchObject({ kind: 'text', text: 'hello' });

    state.content += userLine('u2', 'world') + '\n';
    core.submitResult(key, { summary: 'done' });
    await calls[0]!.child.exit(0); // reap → persistTranscript

    tr = core.getTranscript(key);
    expect(tr.state).toBe('final');
    expect(tr.blocks.map((b) => (b.kind === 'text' ? b.text : ''))).toEqual(['hello', 'world']);
  });

  it('persists the transcript even for a timed-out, stranded session (post-mortem)', async () => {
    let nowMs = 0;
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Slow talker');
    const { spawn, calls } = makeFakeSpawn();
    const { state, deps } = fakeTranscriptFs();
    const d = new Dispatcher(
      makeConfig({ maxSessionMinutes: 10 }),
      makeDeps(core, spawn, { now: () => nowMs, console: makeFakeConsole(), ...deps }),
    );

    await d.tick();
    const label = workerLabel(calls[0]!.req.env);
    core.claimNextTask({ workspace: 'ws', claimedBy: label });
    state.content = userLine('u1', 'thinking hard') + '\n';

    nowMs = 11 * 60_000; // exceed the cap → kill → reap → persist
    await d.tick();

    expect(core.getTask(key).status).toBe('queued'); // released for retry
    const tr = core.getTranscript(key);
    expect(tr.state).toBe('final'); // yet the transcript survived the strand
    expect(tr.blocks[0]).toMatchObject({ kind: 'text', text: 'thinking hard' });
  });
});

// ---------------------------------------------------------------------------
// credential hygiene (env scrubbing + temp MCP/agy config cleanup)
// ---------------------------------------------------------------------------
describe('worker credential hygiene', () => {
  it('strips supervisor board.tokenEnv and unrelated host PAT env vars from spawned worker env', async () => {
    const core = makeCore();
    seedQueued(core, 'ws', 'Scrubbed worker');
    const { spawn, calls } = makeFakeSpawn();
    const deps = makeDeps(core, spawn, {
      console: makeFakeConsole(),
      baseEnv: {
        PATH: '/usr/bin',
        MY_SUPERVISOR_TOKEN: 'sup-secret',
        MY_WORKER_TOKEN: 'worker-plain',
        AGENTFACTORY_TOKEN: 'ambient-sup-token',
        AGENTFACTORY_SUPERVISOR_TOKEN: 'sup-secret-2',
        GITHUB_TOKEN: 'gh-shared',
        GITHUB_TOKEN_OTHER: 'gh-other',
        GH_TOKEN: 'gh-ambient',
        AZDO_PAT: 'ado-shared',
        AZDO_PAT_OTHER: 'ado-other',
        AGENTFACTORY_GIT_PAT_X: 'git-pat',
      },
    });
    const d = new Dispatcher(
      makeConfig({
        db: undefined,
        board: {
          url: 'http://board:8787',
          token: 'sup-secret',
          tokenEnv: 'MY_SUPERVISOR_TOKEN',
          workerToken: 'worker-plain',
          workerTokenEnv: 'MY_WORKER_TOKEN',
        },
      }),
      deps,
    );

    await d.tick();
    const env = calls[0]!.req.env;
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['AGENTFACTORY_TOKEN']).toBe('worker-plain');
    expect(env['MY_SUPERVISOR_TOKEN']).toBeUndefined();
    expect(env['MY_WORKER_TOKEN']).toBeUndefined();
    expect(env['AGENTFACTORY_SUPERVISOR_TOKEN']).toBeUndefined();
    expect(env['GITHUB_TOKEN']).toBeUndefined();
    expect(env['GITHUB_TOKEN_OTHER']).toBeUndefined();
    expect(env['GH_TOKEN']).toBeUndefined();
    expect(env['AZDO_PAT']).toBeUndefined();
    expect(env['AZDO_PAT_OTHER']).toBeUndefined();
    expect(env['AGENTFACTORY_GIT_PAT_X']).toBeUndefined();
  });

  it('strips other services token names case-insensitively while keeping non-token names and GIT_CONFIG_*', () => {
    const clean = sanitizeWorkerBaseEnv({
      PATH: '/usr/bin',
      AF_DISPATCHER_TOKEN: 'd',
      AF_WORKER_TOKEN: 'w',
      AGENTFACTORY_INTAKE_TOKEN: 'i',
      AF_TOKEN: 't',
      AF_FOO_TOKEN_BAR: 'fb',
      AF_OTEL_TOKEN: 'o',
      af_reviewer_token: 'r',
      AgentFactory_Watcher_Token: 'wt',
      af_token_v2: 'v2',
      AF_TOKENS_PER_DAY: '100',
      AGENTFACTORY_TOKENS_LIMIT: '500',
      AF_MYTOKEN: 'keep1',
      AF_TOKENIZED: 'keep2',
      OTHER_TOKEN: 'keep3',
      GIT_CONFIG_COUNT: '1',
    });
    for (const k of ['AF_DISPATCHER_TOKEN', 'AF_WORKER_TOKEN', 'AGENTFACTORY_INTAKE_TOKEN', 'AF_TOKEN', 'AF_FOO_TOKEN_BAR', 'AF_OTEL_TOKEN', 'af_reviewer_token', 'AgentFactory_Watcher_Token', 'af_token_v2']) {
      expect(clean[k]).toBeUndefined();
    }
    expect(clean['PATH']).toBe('/usr/bin');
    expect(clean['AF_TOKENS_PER_DAY']).toBe('100');
    expect(clean['AGENTFACTORY_TOKENS_LIMIT']).toBe('500');
    expect(clean['AF_MYTOKEN']).toBe('keep1');
    expect(clean['AF_TOKENIZED']).toBe('keep2');
    expect(clean['OTHER_TOKEN']).toBe('keep3');
    expect(clean['GIT_CONFIG_COUNT']).toBe('1');
  });

  it.each(['claude', 'codex'] as const)('gives a %s worker its own token and telemetry when configured names match the rule', async (engine) => {
    const core = makeCore();
    seedQueuedStage(core, 'ws', 'Scoped worker', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const mcpFiles = new Map<string, string>();
    const d = new Dispatcher(
      makeConfig({
        db: undefined,
        stageEngines: { implementation: engine },
        board: {
          url: 'http://board:8787',
          token: 'sup-secret',
          tokenEnv: 'AF_DISPATCHER_TOKEN',
          workerToken: 'worker-plain',
          workerTokenEnv: 'AF_WORKER_TOKEN',
        },
        otel: { endpoint: 'http://board:8787', token: 'otel-svc' },
      }),
      makeDeps(core, spawn, {
        console: makeFakeConsole(),
        writeMcp: (p, c) => void mcpFiles.set(p, c),
        baseEnv: {
          PATH: '/usr/bin',
          AF_DISPATCHER_TOKEN: 'sup-secret',
          AF_WORKER_TOKEN: 'worker-plain',
          AF_REVIEWER_TOKEN: 'rev-secret',
          AGENTFACTORY_INTAKE_TOKEN: 'intake-secret',
          af_watcher_token: 'watch-secret',
          AF_OTEL_TOKEN: 'ambient-otel',
          AF_TOKENS_PER_DAY: '42',
        },
      }),
    );

    await d.tick();
    const req = calls[0]!.req;
    expect(req.env['AGENTFACTORY_TOKEN']).toBe('worker-plain');
    expect(req.env['AF_TOKENS_PER_DAY']).toBe('42');
    for (const k of ['AF_DISPATCHER_TOKEN', 'AF_WORKER_TOKEN', 'AF_REVIEWER_TOKEN', 'AGENTFACTORY_INTAKE_TOKEN', 'af_watcher_token', 'AF_OTEL_TOKEN']) {
      expect(req.env[k]).toBeUndefined();
    }
    if (engine === 'claude') {
      const mcp = JSON.parse([...mcpFiles.values()][0]!) as { mcpServers: { agentfactory: { env: Record<string, string> } } };
      expect(mcp.mcpServers.agentfactory.env['AGENTFACTORY_TOKEN']).toBe('worker-plain');
      expect(req.env['OTEL_EXPORTER_OTLP_HEADERS']).toBe('Authorization=Bearer otel-svc');
    } else {
      const envVarsArg = req.args.find((a) => a.startsWith('mcp_servers.agentfactory.env_vars='));
      expect(envVarsArg).toContain('AGENTFACTORY_TOKEN');
      expect(req.args.some((a) => a.includes('Authorization="Bearer otel-svc"'))).toBe(true);
    }
  });

  it('deletes temporary *.mcp.json files on reap and on dispatcher.stop()', async () => {
    const core = makeCore();
    seedQueued(core, 'ws', 'Reaped');
    seedQueued(core, 'ws', 'Stopped');
    const written: string[] = [];
    const removed: string[] = [];
    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig({ maxConcurrent: 2 }),
      makeDeps(core, spawn, {
        console: makeFakeConsole(),
        writeMcp: (p) => void written.push(p),
        removeFile: (p) => void removed.push(p),
      }),
    );

    await d.tick();
    expect(written).toHaveLength(2);
    expect(written[0]).toMatch(/\.mcp\.json$/);
    expect(removed).toEqual([]);

    // Reap first session after claiming & submitting -> its temp mcp config is deleted
    const firstLabel = workerLabel(calls[0]!.req.env);
    const claimed = core.claimNextTask({ workspace: 'ws', claimedBy: firstLabel })!;
    core.submitResult(claimed.key, { summary: 'done' });
    await calls[0]!.child.exit(0);
    await d.tick();
    expect(removed).toEqual([written[0]]);

    // Stop dispatcher -> second live session's temp mcp config is deleted too
    d.stop();
    expect(removed).toEqual([written[0], written[1]]);
  });
});

// ---------------------------------------------------------------------------
// Claude unclaimed exit settlement (regression: inverted settleRetry branch)
// ---------------------------------------------------------------------------
describe('Claude unclaimed exit settlement', () => {
  it('consumes retry budget and skip-lists when Claude exits non-zero without claiming', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Claude crash before claim');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, spawn, { console: log }));

    await d.tick();
    expect(calls).toHaveLength(1);
    calls[0]!.child.emitStderr('Error: auth failed\n');
    await calls[0]!.child.exit(1);

    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1, exhausted: false });
    expect(core.getTask(key).failure).toMatchObject({ source: 'dispatcher', reason: 'crashed', attempt: 1, maxAttempts: 2 });
    expect(d.isSkipListed(key)).toBe(false);

    await d.tick();
    expect(calls).toHaveLength(2);
    await calls[1]!.child.exit(1);

    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 2, exhausted: true });
    expect(d.isSkipListed(key)).toBe(true);

    await d.tick();
    expect(calls).toHaveLength(2); // no more spawns once cap reached
  });

  it('refunds the retry reservation when Claude exits cleanly (code 0) without claiming', async () => {
    const core = makeCore();
    const key = seedQueued(core, 'ws', 'Claude clean unclaimed exit');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const d = new Dispatcher(makeConfig({ maxAttempts: 2 }), makeDeps(core, spawn, { console: log }));

    await d.tick();
    expect(calls).toHaveLength(1);
    await calls[0]!.child.exit(0);

    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 0, exhausted: false });
    expect(core.getTask(key).failure).toBeNull();
    expect(d.isSkipListed(key)).toBe(false);
    expect(core.getCurrentExecution(key)).toBeNull();
  });
});

describe('findClaimed performance', () => {
  it('does not scan historical done tasks with getTask while a spawned session is booting/unclaimed', async () => {
    const core = makeCore();
    const historicalKeys: string[] = [];
    for (let i = 0; i < 25; i++) {
      const k = seedQueued(core, 'ws', `Historical ${i}`);
      core.claimNextTask({ taskKey: k, claimedBy: `old-worker-${i}` });
      core.submitResult(k, { summary: 'done' });
      core.reviewApprove(k, null, null, { submissionId: core.getTask(k).submission!.id });
      historicalKeys.push(k);
    }

    const activeKey = seedQueued(core, 'ws', 'Current task');
    // Advance clock past the historical tasks so session.startedAtMs is strictly newer.
    let nowMs = Date.now() + 60_000;
    const getTaskCalls: string[] = [];
    const listTasksWorkspaceCalls: number[] = [];
    const trackedCore = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'getTask') {
          return (key: string) => {
            getTaskCalls.push(key);
            return target.getTask(key);
          };
        }
        if (prop === 'listTasks') {
          return (opts?: Parameters<typeof target.listTasks>[0]) => {
            if (opts && !opts.status && opts.workspace === 'ws') listTasksWorkspaceCalls.push(1);
            return target.listTasks(opts);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const { spawn, calls } = makeFakeSpawn();
    const d = new Dispatcher(
      makeConfig(),
      makeDeps(trackedCore, spawn, { now: () => nowMs, console: makeFakeConsole() }),
    );

    await d.tick(); // spawns worker for activeKey
    expect(calls).toHaveLength(1);
    getTaskCalls.length = 0;
    listTasksWorkspaceCalls.length = 0;

    // Session is still booting (has not claimed activeKey yet). Run another tick:
    nowMs += 5_000;
    await d.tick();

    // Must not call getTask for any historical done task, and must cache findClaimed across
    // cancelCompletedSessions + tailTranscripts within the tick.
    const historicalSet = new Set(historicalKeys);
    expect(getTaskCalls.filter((k) => historicalSet.has(k))).toEqual([]);
    expect(getTaskCalls).toEqual([activeKey]);
    expect(listTasksWorkspaceCalls).toHaveLength(1);
  });
});
