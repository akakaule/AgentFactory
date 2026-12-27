import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPidAlive, killProcessTree, readStartTimes } from '@agentfactory/core';
import { Dispatcher } from '../src/dispatcher.js';
import {
  FOLDER_WAIT_PREFIX,
  readWorkerRecord,
  workerRecordPath,
  worktreePath,
  writeWorkerRecord,
  type FolderGuardDeps,
} from '../src/folderGuard.js';
import { makeConfig, makeCore, makeDeps, makeFakeConsole, makeFakeSpawn, seedQueued, seedQueuedStage } from './helpers.js';

const roots: string[] = [];
const liveChildren: ChildProcess[] = [];
function makeRepoDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'af-folder-guard-')));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const child of liveChildren.splice(0)) {
    if (child.pid && isPidAlive(child.pid)) try { killProcessTree(child, 'SIGKILL'); } catch { /* ignore */ }
  }
  for (const r of roots.splice(0)) {
    try { rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ }
  }
});

const waitNotes = (core: ReturnType<typeof makeCore>, key: string) =>
  core.getTask(key).activity.filter((a) => a.type === 'comment' && a.body.startsWith(FOLDER_WAIT_PREFIX));

const makeDispatcher = (
  core: ReturnType<typeof makeCore>,
  spawn: ReturnType<typeof makeFakeSpawn>['spawn'],
  opts: { host?: string | null; now?: () => number; staleClaimMinutes?: number; folderGuard?: FolderGuardDeps } = {},
) => {
  const console = makeFakeConsole();
  const d = new Dispatcher(
    makeConfig({ staleClaimMinutes: opts.staleClaimMinutes ?? 60, maxAttempts: 3 }),
    {
      ...makeDeps(core, spawn, { host: opts.host ?? 'box-a', now: opts.now ?? (() => Date.now()), console }),
      folderGuard: opts.folderGuard,
    },
  );
  return { d, console };
};

describe('task folder guard (one worker per task folder)', () => {
  it('writes record without osStart immediately, fills osStart off-tick, and removes it on reap when no folder exists', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Record lifecycle');
    const { spawn, calls } = makeFakeSpawn();
    let startReads = 0;
    const { d } = makeDispatcher(core, spawn, {
      host: 'box-a',
      folderGuard: {
        readStartTimes: (pids) => { startReads += 1; return new Map(pids.map((p) => [p, '2026-12-27T10:00:00.000000Z'])); },
      },
    });

    await d.tick();
    expect(calls).toHaveLength(1);
    const recPath = workerRecordPath(repo, key);
    const immediate = readWorkerRecord(recPath);
    expect(immediate.kind).toBe('ok');
    if (immediate.kind === 'ok') {
      expect(immediate.record.host).toBe('box-a');
      expect(immediate.record.pid).toBe(calls[0]!.child.pid);
      expect(immediate.record.osStart).toBeUndefined();
      expect(immediate.record.executionId).toBeTruthy();
    }
    expect(startReads).toBe(0); // tick was not held up by start-time read

    await new Promise((r) => setImmediate(r));
    expect(startReads).toBe(1);
    const enriched = readWorkerRecord(recPath);
    expect(enriched.kind).toBe('ok');
    if (enriched.kind === 'ok') expect(enriched.record.osStart).toBe('2026-12-27T10:00:00.000000Z');

    // Reap with no worktree folder removes the record (task moves out of queue so tick does not respawn).
    core.updateStatus(key, 'cancelled', 'human');
    await calls[0]!.child.exit(0);
    await d.tick();
    expect(existsSync(recPath)).toBe(false);
  });

  it('keeps dead-process record while the folder stays so the next start proves gone and proceeds', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Keep dead record');
    const { spawn, calls } = makeFakeSpawn();
    const deadPid = 999_999; // dead PID; judge -> gone
    const { d } = makeDispatcher(core, spawn, {
      host: 'box-a',
      folderGuard: {
        readStartTimes: () => new Map([[process.pid, 'start-1']]),
      },
    });

    mkdirSync(worktreePath(repo, key), { recursive: true });
    writeWorkerRecord(repo, key, { host: 'box-a', pid: deadPid, osStart: 'old-start', executionId: 'exec-1' });

    await d.tick();
    expect(calls).toHaveLength(1);
    expect(waitNotes(core, key)).toHaveLength(0);

    // Folder still exists when child exits -> record stays on disk.
    await calls[0]!.child.exit(0);
    await d.tick();
    expect(existsSync(workerRecordPath(repo, key))).toBe(true);
  });

  it('waits with ONE note (naming file to remove) and spends no attempt for a broken record', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Broken record');
    const { spawn, calls } = makeFakeSpawn();
    const recPath = workerRecordPath(repo, key);
    mkdirSync(join(repo, '.worktrees'), { recursive: true });
    writeFileSync(recPath, '{not json', 'utf8');

    const { d } = makeDispatcher(core, spawn, { host: 'box-a' });
    await d.tick();
    await d.tick();
    // Restarted dispatcher also sees the existing note and posts no second one.
    const { d: d2 } = makeDispatcher(core, spawn, { host: 'box-a' });
    await d2.tick();

    expect(calls).toHaveLength(0);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toBeNull();
    const notes = waitNotes(core, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain('box-a');
    expect(notes[0]!.body).toContain(worktreePath(repo, key));
    expect(notes[0]!.body).toContain(recPath);
  });

  it('waits with ONE note and does not kill when record belongs to another host', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Other host');
    const { spawn, calls } = makeFakeSpawn();
    let killed = false;
    writeWorkerRecord(repo, key, { host: 'box-b', pid: process.pid, osStart: 'start-x', executionId: 'exec-b' });

    const { d } = makeDispatcher(core, spawn, {
      host: 'box-a',
      folderGuard: {
        killTree: () => { killed = true; },
        readStartTimes: () => new Map([[process.pid, 'start-x']]),
      },
    });
    await d.tick();

    expect(killed).toBe(false);
    expect(calls).toHaveLength(0);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toBeNull();
    const notes = waitNotes(core, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain('box-b');
    expect(notes[0]!.body).toContain(workerRecordPath(repo, key));
  });

  it('waits with ONE note and does not kill when start time is missing or unreadable (unverified)', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Unverified pid');
    const { spawn, calls } = makeFakeSpawn();
    let killed = false;
    // Live PID without osStart (or readStartTimes throwing) -> unverified.
    writeWorkerRecord(repo, key, { host: 'box-a', pid: process.pid, executionId: 'exec-1' });

    const { d } = makeDispatcher(core, spawn, {
      host: 'box-a',
      folderGuard: {
        killTree: () => { killed = true; },
        readStartTimes: () => { throw new Error('WMI unavailable'); },
      },
    });
    await d.tick();

    expect(killed).toBe(false);
    expect(calls).toHaveLength(0);
    expect(core.getRetryBudget(key, 'dispatcher:implementation')).toBeNull();
    const notes = waitNotes(core, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain(workerRecordPath(repo, key));
  });

  it('does not kill when pid was recycled by another process (different start time) and proceeds', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Recycled pid');
    const { spawn, calls } = makeFakeSpawn();
    let killed = false;
    writeWorkerRecord(repo, key, { host: 'box-a', pid: process.pid, osStart: 'old-worker-start', executionId: 'exec-1' });

    const { d } = makeDispatcher(core, spawn, {
      host: 'box-a',
      folderGuard: {
        killTree: () => { killed = true; },
        readStartTimes: () => new Map([[process.pid, 'new-other-process-start']]),
      },
    });
    await d.tick();

    expect(killed).toBe(false);
    expect(calls).toHaveLength(1);
    expect(waitNotes(core, key)).toHaveLength(0);
  });

  it('ends the process tree when verdict is ours; waits if the process refuses to die', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Stuck ours');
    const { spawn, calls } = makeFakeSpawn();
    let killCalls = 0;
    writeWorkerRecord(repo, key, { host: 'box-a', pid: process.pid, osStart: 'same-start', executionId: 'exec-1' });

    const { d } = makeDispatcher(core, spawn, {
      host: 'box-a',
      folderGuard: {
        graceMs: 60,
        killTree: () => { killCalls += 1; }, // simulates process refusing to exit
        readStartTimes: () => new Map([[process.pid, 'same-start']]),
      },
    });
    await d.tick();

    expect(killCalls).toBeGreaterThanOrEqual(1);
    expect(calls).toHaveLength(0);
    expect(waitNotes(core, key)).toHaveLength(1);
    expect(waitNotes(core, key)[0]!.body).toContain(workerRecordPath(repo, key));
  });

  it('allows an unrecorded folder when the last run ended by itself (in_review/blocked) or was released by a person', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Voluntary and human release');
    mkdirSync(worktreePath(repo, key), { recursive: true });

    // Claim interactively, then submit -> in_review, then request changes -> queued.
    const c1 = core.claimNextTask({ workspace: 'ws', claimedBy: 'person-1' })!;
    core.submitResult(key, { summary: 'done', executionId: c1.executionId });
    core.reviewRequestChanges(key, { feedback: 'please tweak' });

    const { spawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core, spawn, { host: 'box-a', folderGuard: { readStartTimes: () => new Map() } });
    await d.tick();
    expect(calls).toHaveLength(1);
    const env = calls[0]!.req.env;
    core.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: env['AGENTFACTORY_WORKER']!, executionId: env['AGENTFACTORY_EXECUTION_ID']! });
    // Now simulate a human release/reassign on an unrecorded folder: human moves to queued, then worker exits and no record exists.
    core.updateStatus(key, 'queued', 'human');
    await calls[0]!.child.exit(0);
    rmSync(workerRecordPath(repo, key), { force: true });

    await d.tick();
    expect(calls).toHaveLength(2);
    expect(waitNotes(core, key)).toHaveLength(0);
  });

  it('waits when unrecorded folder has >50 comments hiding the last status change (never guesses)', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Busy comments');
    mkdirSync(worktreePath(repo, key), { recursive: true });

    const c1 = core.claimNextTask({ workspace: 'ws', claimedBy: 'person-1' })!;
    core.submitResult(key, { summary: 'done', executionId: c1.executionId });
    core.reviewRequestChanges(key, { feedback: 'needs work' });
    for (let i = 0; i < 55; i++) core.addComment(key, { actor: 'human', body: `chatter ${i}` });

    const { spawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core, spawn, { host: 'box-a' });
    await d.tick();

    expect(calls).toHaveLength(0);
    expect(waitNotes(core, key)).toHaveLength(1);
    expect(waitNotes(core, key)[0]!.body).toContain('release the task on the board');
  });

  it('logs and goes on when writing the record fails, and the next start WAITS if the folder stays without a voluntary end', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Record write fails');
    const { spawn, calls } = makeFakeSpawn();
    const { d, console: fakeConsole } = makeDispatcher(core, spawn, {
      host: 'box-a',
      folderGuard: {
        writeRecord: () => { throw new Error('EACCES disk readonly'); },
      },
    });

    await d.tick();
    expect(calls).toHaveLength(1);
    expect(fakeConsole.warnings.some((w) => w.includes('could not write worker record'))).toBe(true);

    // Worker claims and creates the worktree folder, then crashes (reap releases via system-reap:).
    const env = calls[0]!.req.env;
    core.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: env['AGENTFACTORY_WORKER']!, executionId: env['AGENTFACTORY_EXECUTION_ID']! });
    mkdirSync(worktreePath(repo, key), { recursive: true });
    await calls[0]!.child.exit(1);
    await d.tick();

    // Next start must WAIT (folder exists, no record, system-reap is not a voluntary end or human release).
    await d.tick();
    expect(calls).toHaveLength(1);
    const notes = waitNotes(core, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain('release the task on the board');
  });

  it('stale-claim reaper waits on an unrecorded folder with ONE note until a person releases the task on the board', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Stale interactive');
    core.claimNextTask({ workspace: 'ws', claimedBy: 'interactive-person' });
    mkdirSync(worktreePath(repo, key), { recursive: true });

    const { spawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core, spawn, {
      host: 'box-a',
      now: () => Date.now() + 90 * 60_000,
      staleClaimMinutes: 60,
      folderGuard: { readStartTimes: () => new Map() },
    });

    await d.tick();
    await d.tick();
    expect(core.getTask(key).status).toBe('in_progress');
    expect(calls).toHaveLength(0);
    expect(waitNotes(core, key)).toHaveLength(1);
    expect(waitNotes(core, key)[0]!.body).toContain('release the task on the board');

    // Person releases the task on the board -> next tick starts cleanly.
    core.updateStatus(key, 'queued', 'human');
    await d.tick();
    expect(calls).toHaveLength(1);
  });

  it('ends a real surviving worker process tree on this host using real OS start-time verification before starting the next worker', { timeout: 60_000 }, async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Real surviving worker');
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true });
    liveChildren.push(sleeper);
    expect(sleeper.pid).toBeDefined();
    const pid = sleeper.pid!;
    const osStart = readStartTimes([pid]).get(pid);
    expect(typeof osStart).toBe('string');

    mkdirSync(worktreePath(repo, key), { recursive: true });
    writeWorkerRecord(repo, key, { host: 'box-a', pid, osStart: osStart!, executionId: 'exec-old' });

    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core, fakeSpawn, { host: 'box-a' });
    await d.tick();

    expect(isPidAlive(pid)).toBe(false);
    expect(calls).toHaveLength(1);
    expect(waitNotes(core, key)).toHaveLength(0);
  });

  it('does not affect document stages (description / plan) even when a folder or broken record exists', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueuedStage(core, 'ws', 'Plan stage task', 'plan');
    mkdirSync(worktreePath(repo, key), { recursive: true });
    writeFileSync(workerRecordPath(repo, key), '{broken', 'utf8');

    const { spawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core, spawn, { host: 'box-a' });
    await d.tick();

    expect(calls).toHaveLength(1);
    expect(waitNotes(core, key)).toHaveLength(0);
    // Broken record was not overwritten by a plan-stage spawn.
    expect(readFileSync(workerRecordPath(repo, key), 'utf8')).toBe('{broken');
  });
});
