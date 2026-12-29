import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPidAlive, killProcessTree, removeCancelledWorktree } from '@agentfactory/core';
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
  spawnFn: ReturnType<typeof makeFakeSpawn>['spawn'],
  opts: { host?: string | null; now?: () => number; staleClaimMinutes?: number; folderGuard?: FolderGuardDeps } = {},
) => {
  const console = makeFakeConsole();
  const d = new Dispatcher(
    makeConfig({ staleClaimMinutes: opts.staleClaimMinutes ?? 60, maxAttempts: 3 }),
    { ...makeDeps(core, spawnFn, { host: opts.host ?? 'box-a', now: opts.now ?? (() => 1_000_000), console }), folderGuard: opts.folderGuard },
  );
  return { d, console };
};

describe('task folder guard (never ends processes; one worker per task folder)', () => {
  it('writes record once with clock time (no WMI at start on non-Linux) and removes it on reap when no folder exists', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Record lifecycle');
    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    let startReads = 0;
    const { d } = makeDispatcher(core, fakeSpawn, {
      host: 'box-a',
      folderGuard: {
        wallNow: () => Date.parse('2026-12-27T10:00:00.000Z'),
        readStartTimes: (pids) => { startReads += 1; return new Map(pids.map((p) => [p, '100 ticks after boot abc'])); },
      },
    });

    await d.tick();
    expect(calls).toHaveLength(1);
    const recPath = workerRecordPath(repo, key);
    const rec = readWorkerRecord(recPath);
    expect(rec.kind).toBe('ok');
    if (rec.kind === 'ok') {
      expect(rec.record.host).toBe('box-a');
      expect(rec.record.pid).toBe(calls[0]!.child.pid);
      expect(rec.record.startedAt).toBe('2026-12-27T10:00:00.000Z');
      expect(rec.record.executionId).toBeTruthy();
      if (process.platform === 'linux') {
        expect(startReads).toBe(1);
        expect(rec.record.osStart).toBe('100 ticks after boot abc');
      } else {
        expect(startReads).toBe(0);
        expect(rec.record.osStart).toBeUndefined();
      }
    }

    core.updateStatus(key, 'cancelled', 'human');
    await calls[0]!.child.exit(0);
    await d.tick();
    expect(existsSync(recPath)).toBe(false);
  });

  it('keeps dead-process record while the folder stays so a queued task proves gone and starts without probing OS start times', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Keep dead record');
    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    let startReads = 0;
    const { d } = makeDispatcher(core, fakeSpawn, {
      host: 'box-a',
      folderGuard: { readStartTimes: () => { startReads += 1; return new Map(); } },
    });

    mkdirSync(worktreePath(repo, key), { recursive: true });
    writeWorkerRecord(repo, key, { host: 'box-a', pid: 999_999, startedAt: '2026-12-27T10:00:00.000Z', executionId: 'exec-1' });

    await d.tick();
    expect(calls).toHaveLength(1);
    if (process.platform !== 'linux') expect(startReads).toBe(0);
    expect(waitNotes(core, key)).toHaveLength(0);

    await calls[0]!.child.exit(0);
    expect(existsSync(workerRecordPath(repo, key))).toBe(true);
  });

  it('finding 1: a second dispatcher never kills a first dispatcher worker between reservation and claim; it waits', async () => {
    const repo = makeRepoDir();
    const core1 = makeCore('ws', repo);
    const key = seedQueued(core1, 'ws', 'Concurrent dispatchers');
    // Simulate a second dispatcher against another board sharing the same repo/key while worker 1 lives (pre-claim).
    const core2 = makeCore('ws', repo);
    seedQueued(core2, 'ws', 'Concurrent dispatchers');

    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true });
    liveChildren.push(sleeper);
    const pid = sleeper.pid!;
    const spawnTime = Date.now() + 5_000; // recorded just after spawn (>= process creation time)
    writeWorkerRecord(repo, key, { host: 'box-a', pid, startedAt: new Date(spawnTime).toISOString(), executionId: 'exec-d1' });

    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core2, fakeSpawn, { host: 'box-a' });
    await d.tick();

    expect(isPidAlive(pid)).toBe(true); // NEVER killed
    expect(calls).toHaveLength(0);
    expect(core2.getRetryBudget(key, 'dispatcher:implementation')).toBeNull();
    const notes = waitNotes(core2, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain(String(pid));
  });

  it('finding 2: dead record from an earlier execution does NOT authorize reaping a person session reusing the folder', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Person reuses folder after dead worker');
    mkdirSync(worktreePath(repo, key), { recursive: true });
    // Previous dispatcher worker left a dead-PID record for exec-old.
    writeWorkerRecord(repo, key, { host: 'box-a', pid: 999_999, startedAt: '2026-12-27T09:00:00.000Z', executionId: 'exec-old' });

    // A person claims the task interactively (different executionId) and goes stale.
    const claimed = core.claimNextTask({ workspace: 'ws', claimedBy: 'person-1' })!;
    expect(claimed.executionId).not.toBe('exec-old');

    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core, fakeSpawn, {
      host: 'box-a', now: () => Date.now() + 90 * 60_000, staleClaimMinutes: 60,
    });
    await d.tick();

    expect(core.getTask(key).status).toBe('in_progress'); // NOT released!
    expect(calls).toHaveLength(0);
    const notes = waitNotes(core, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain('release the claim on the board');

    // Person can still submit cleanly!
    core.submitResult(key, { summary: 'person finished', executionId: claimed.executionId });
    expect(core.getTask(key).status).toBe('in_review');
  });

  it('finding 4: queued unrecorded folder past 50 comments waits with cancel+reopen note, dedups in memory, and cancel+reopen keeps unpublished work and unblocks', async () => {
    const root = makeRepoDir();
    const origin = join(root, 'origin.git'), repo = join(root, 'clone');
    const g = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', windowsHide: true });
    g(root, 'init', '--bare', origin);
    g(root, 'clone', origin, repo);
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    g(repo, 'add', '.'); g(repo, 'commit', '-m', 'base'); g(repo, 'push', 'origin', 'HEAD:main'); g(repo, 'fetch', 'origin');

    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Unpublished work recovery');
    const wt = worktreePath(repo, key);
    g(repo, 'worktree', 'add', '-b', `feature/${key}-work`, wt, 'origin/main');
    writeFileSync(join(wt, 'wip.txt'), 'unpublished work\n');

    const c1 = core.claimNextTask({ workspace: 'ws', claimedBy: 'person-1' })!;
    core.submitResult(key, { summary: 'done', executionId: c1.executionId });
    core.reviewRequestChanges(key, { feedback: 'needs tweak' });
    for (let i = 0; i < 55; i++) core.addComment(key, { actor: 'human', body: `chatter ${i}` });

    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core, fakeSpawn, { host: 'box-a' });
    await d.tick();
    expect(calls).toHaveLength(0);
    expect(waitNotes(core, key)).toHaveLength(1);
    expect(waitNotes(core, key)[0]!.body).toContain('save what is unfinished in that folder (an unfinished merge is dropped), then cancel the task and reopen it on the board');

    // Even after 55 more comments push the wait note out of the 50-activity window, in-memory dedup prevents a repeat.
    for (let i = 0; i < 55; i++) core.addComment(key, { actor: 'human', body: `more chatter ${i}` });
    await d.tick();
    const allWaitComments = core.getTask(key).activity.filter((a) => a.type === 'comment' && a.body.startsWith(FOLDER_WAIT_PREFIX));
    expect(allWaitComments).toHaveLength(0); // pushed out of 50 window and NOT re-posted!

    // Person cancels and reopens on the board: cancelled-worktree cleanup keeps unpublished work, and next tick proceeds!
    core.updateStatus(key, 'cancelled', 'human');
    const cleanup = await removeCancelledWorktree(repo, key);
    expect(cleanup.outcome).toBe('uncommitted');
    expect(readFileSync(join(wt, 'wip.txt'), 'utf8')).toBe('unpublished work\n');

    core.updateStatus(key, 'queued', 'human');
    await d.tick();
    expect(calls).toHaveLength(1);
  });

  it('clock-time check (2s margin) and probe cache: caches verdict by (pid, executionId), waits within 2s, proceeds after >2s, and re-probes on a new record', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Clock time and throttle');
    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    let clock = 100_000;
    let startReads = 0;
    let reportedStart = '2026-12-27T10:00:01.000000Z'; // +1s after startedAt (within 2s margin) -> possibly worker -> wait

    writeWorkerRecord(repo, key, { host: 'box-a', pid: process.pid, startedAt: '2026-12-27T10:00:00.000Z', executionId: 'exec-1' });
    const { d } = makeDispatcher(core, fakeSpawn, {
      host: 'box-a', now: () => clock,
      folderGuard: { readStartTimes: (pids) => { startReads += 1; return new Map(pids.map((p) => [p, reportedStart])); } },
    });

    await d.tick();
    expect(calls).toHaveLength(0);
    expect(startReads).toBe(1);
    const notes = waitNotes(core, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain(`PID ${process.pid} on box-a is alive and may be the previous worker. Wait for it, or, if you are sure it is that worker and hung, end it.`);

    // Within 60s, same (pid, executionId): cached wait verdict — does NOT probe readStartTimes again.
    clock += 30_000;
    await d.tick();
    expect(calls).toHaveLength(0);
    expect(startReads).toBe(1);

    // Different executionId within 60s -> cache misses and re-probes immediately.
    writeWorkerRecord(repo, key, { host: 'box-a', pid: process.pid, startedAt: '2026-12-27T10:00:00.000Z', executionId: 'exec-2' });
    reportedStart = '2026-12-27T10:00:03.000000Z'; // +3s (> 2s margin) -> another program -> gone!
    await d.tick();
    expect(startReads).toBe(process.platform === 'linux' ? 3 : 2);
    expect(calls).toHaveLength(1);
  });

  it('decision 2: reused PID proven gone in reapStaleClaims stays gone during pollWorkspace in the same tick', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Reused pid same tick');
    const claimed = core.claimNextTask({ workspace: 'ws', claimedBy: `ws#${key}-a1` })!;
    mkdirSync(worktreePath(repo, key), { recursive: true });
    writeWorkerRecord(repo, key, {
      host: 'box-a', pid: process.pid, startedAt: '2026-12-27T10:00:00.000Z', osStart: 'old-worker-start', executionId: claimed.executionId,
    });

    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    let startReads = 0;
    const { d } = makeDispatcher(core, fakeSpawn, {
      host: 'box-a', now: () => Date.now() + 90 * 60_000, staleClaimMinutes: 60,
      folderGuard: {
        readStartTimes: (pids) => { startReads += 1; return new Map(pids.map((p) => [p, 'new-unrelated-process-start'])); },
      },
    });

    await d.tick();
    // Stale scan proved `another` (gone), released claim, and pollWorkspace in the same tick hit cached `gone` and spawned!
    expect(calls).toHaveLength(1);
    expect(startReads).toBe(process.platform === 'linux' ? 2 : 1);
    expect(waitNotes(core, key)).toHaveLength(0);
  });

  it('decision 3: removing a broken record posts the next-step note, and a failed comment write is retried next tick', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Broken then unrecorded');
    core.claimNextTask({ workspace: 'ws', claimedBy: 'person-1' });
    mkdirSync(worktreePath(repo, key), { recursive: true });
    const recPath = workerRecordPath(repo, key);
    writeFileSync(recPath, '{broken', 'utf8');

    let failNextComment = true;
    const origAddComment = core.addComment.bind(core);
    const wrappedCore = Object.assign(Object.create(Object.getPrototypeOf(core)), core, {
      addComment: (...args: Parameters<typeof core.addComment>) => {
        if (failNextComment) { failNextComment = false; throw new Error('board 503'); }
        return origAddComment(...args);
      },
    });

    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(wrappedCore, fakeSpawn, {
      host: 'box-a', now: () => Date.now() + 90 * 60_000, staleClaimMinutes: 60,
    });

    // Tick 1: addComment fails -> NOT remembered.
    await d.tick();
    expect(calls).toHaveLength(0);
    expect(waitNotes(core, key)).toHaveLength(0);

    // Tick 2: retried and succeeds -> posts broken-record note.
    await d.tick();
    expect(waitNotes(core, key)).toHaveLength(1);
    expect(waitNotes(core, key)[0]!.body).toContain(recPath);

    // Tick 3: same note is NOT repeated.
    await d.tick();
    expect(waitNotes(core, key)).toHaveLength(1);

    // Person removes the broken record: next tick posts a SECOND note with the next step (`release the claim on the board`).
    rmSync(recPath, { force: true });
    await d.tick();
    const notes = waitNotes(core, key);
    expect(notes).toHaveLength(2);
    expect(notes[1]!.body).toContain('release the claim on the board');
  });

  it('waits with ONE note (naming file to remove) for broken record, foreign host, or unreadable start time', async () => {
    for (const kind of ['broken', 'foreign', 'unreadable'] as const) {
      const repo = makeRepoDir();
      const core = makeCore('ws', repo);
      const key = seedQueued(core, 'ws', `Case ${kind}`);
      const recPath = workerRecordPath(repo, key);
      mkdirSync(join(repo, '.worktrees'), { recursive: true });
      if (kind === 'broken') writeFileSync(recPath, '{bad json', 'utf8');
      else if (kind === 'foreign') writeWorkerRecord(repo, key, { host: 'box-b', pid: process.pid, startedAt: '2026-12-27T10:00:00.000Z', executionId: 'e1' });
      else writeWorkerRecord(repo, key, { host: 'box-a', pid: process.pid, startedAt: '2026-12-27T10:00:00.000Z', executionId: 'e1' });

      const { spawn: fakeSpawn, calls } = makeFakeSpawn();
      const fg: FolderGuardDeps = kind === 'unreadable' ? { readStartTimes: () => { throw new Error('WMI error'); } } : {};
      const { d } = makeDispatcher(core, fakeSpawn, { host: 'box-a', folderGuard: fg });
      await d.tick();
      // Restarted dispatcher also posts no second note (activity dedup).
      const { d: d2 } = makeDispatcher(core, fakeSpawn, { host: 'box-a', folderGuard: fg });
      await d2.tick();

      expect(calls).toHaveLength(0);
      expect(core.getRetryBudget(key, 'dispatcher:implementation')).toBeNull();
      const notes = waitNotes(core, key);
      expect(notes).toHaveLength(1);
      expect(notes[0]!.body).toContain(recPath);
      expect(notes[0]!.body).toContain('box-a');
    }
  });

  it('logs and goes on when writing the record fails, and the next start WAITS if the folder stays without a voluntary end', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Record write fails');
    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    const { d, console: fakeConsole } = makeDispatcher(core, fakeSpawn, {
      host: 'box-a', folderGuard: { writeRecord: () => { throw new Error('EACCES'); } },
    });

    await d.tick();
    expect(calls).toHaveLength(1);
    expect(fakeConsole.warnings.some((w) => w.includes('could not write worker record'))).toBe(true);

    const env = calls[0]!.req.env;
    core.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: env['AGENTFACTORY_WORKER']!, executionId: env['AGENTFACTORY_EXECUTION_ID']! });
    mkdirSync(worktreePath(repo, key), { recursive: true });
    await calls[0]!.child.exit(1);
    await d.tick();

    expect(calls).toHaveLength(1);
    const notes = waitNotes(core, key);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain('save what is unfinished in that folder (an unfinished merge is dropped), then cancel the task and reopen it on the board');
  });

  it('waits without killing a real living process on this host, and proceeds immediately once that process exits', { timeout: 60_000 }, async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Real process lifecycle');
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true });
    liveChildren.push(sleeper);
    const pid = sleeper.pid!;
    mkdirSync(worktreePath(repo, key), { recursive: true });
    writeWorkerRecord(repo, key, { host: 'box-a', pid, startedAt: new Date(Date.now() + 5_000).toISOString(), executionId: 'exec-old' });

    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core, fakeSpawn, { host: 'box-a' });
    await d.tick();
    expect(isPidAlive(pid)).toBe(true);
    expect(calls).toHaveLength(0);
    expect(waitNotes(core, key)).toHaveLength(1);

    // Once the process exits, the very next tick proceeds immediately (no 60s wait!).
    killProcessTree(sleeper, 'SIGKILL');
    for (let i = 0; i < 100 && isPidAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    expect(isPidAlive(pid)).toBe(false);

    await d.tick();
    expect(calls).toHaveLength(1);
  });

  it('point 1: Live-view reassign of an unrecorded interactive session waits (cancel+reopen), while a reassigned dispatcher worker proceeds once dead', async () => {
    // 1a: Interactive worker (no record) reassigned via Live view (agentSessionId) -> must WAIT with cancel+reopen.
    const repo1 = makeRepoDir();
    const core1 = makeCore('ws', repo1);
    const key1 = seedQueued(core1, 'ws', 'Reassign interactive');
    core1.claimNextTask({ workspace: 'ws', claimedBy: 'person-live' });
    mkdirSync(worktreePath(repo1, key1), { recursive: true });
    const live1 = core1.listLiveAgents().find((a) => a.key === key1)!;
    core1.updateStatus(key1, 'queued', 'human', null, undefined, undefined, null, null, live1.agentSessionId);

    const s1 = makeFakeSpawn();
    const { d: d1 } = makeDispatcher(core1, s1.spawn, { host: 'box-a' });
    await d1.tick();
    expect(s1.calls).toHaveLength(0);
    expect(waitNotes(core1, key1)).toHaveLength(1);
    expect(waitNotes(core1, key1)[0]!.body).toContain('cancel the task and reopen it on the board');

    // 1b: Dispatcher's own worker reassigned via Live view -> record proves dead PID -> next worker starts.
    const repo2 = makeRepoDir();
    const core2 = makeCore('ws', repo2);
    const key2 = seedQueued(core2, 'ws', 'Reassign own worker');
    const s2 = makeFakeSpawn();
    const { d: d2 } = makeDispatcher(core2, s2.spawn, { host: 'box-a' });
    await d2.tick();
    expect(s2.calls).toHaveLength(1);
    const env = s2.calls[0]!.req.env;
    core2.claimNextTask({ workspace: 'ws', taskKey: key2, claimedBy: env['AGENTFACTORY_WORKER']!, executionId: env['AGENTFACTORY_EXECUTION_ID']! });
    mkdirSync(worktreePath(repo2, key2), { recursive: true });
    const live2 = core2.listLiveAgents().find((a) => a.key === key2)!;
    core2.updateStatus(key2, 'queued', 'human', null, undefined, undefined, null, null, live2.agentSessionId);
    // Dispatcher 1 ends its worker (simulated by child exiting; dead-PID record stays while folder exists).
    await s2.calls[0]!.child.exit(0);
    await d2.tick();
    expect(s2.calls).toHaveLength(2);
    expect(waitNotes(core2, key2)).toHaveLength(0);
  });

  it('point 1b: dead old dispatcher record + reassigned interactive session waits (cancel+reopen) and starts after cancel+reopen; reassigned live orphan of dead dispatcher waits', async () => {
    // Dead old dispatcher record on disk, then a person claims interactively and is reassigned via Live view.
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Dead record plus reassigned person');
    mkdirSync(worktreePath(repo, key), { recursive: true });
    writeWorkerRecord(repo, key, { host: 'box-a', pid: 999_999, startedAt: '2026-12-27T09:00:00.000Z', executionId: 'exec-old-disp' });

    core.claimNextTask({ workspace: 'ws', claimedBy: 'person-live' });
    const live = core.listLiveAgents().find((a) => a.key === key)!;
    core.updateStatus(key, 'queued', 'human', null, undefined, undefined, null, null, live.agentSessionId);

    const s1 = makeFakeSpawn();
    const { d } = makeDispatcher(core, s1.spawn, { host: 'box-a' });
    await d.tick();
    expect(s1.calls).toHaveLength(0);
    expect(waitNotes(core, key)).toHaveLength(1);
    expect(waitNotes(core, key)[0]!.body).toContain('cancel the task and reopen it on the board');

    // After cancel + reopen on the board, the dead old record no longer blocks and the next worker starts.
    core.updateStatus(key, 'cancelled', 'human');
    core.updateStatus(key, 'queued', 'human');
    await d.tick();
    expect(s1.calls).toHaveLength(1);

    // Orphan of a dead dispatcher reassigned via Live view while still alive -> must WAIT naming PID.
    const repo2 = makeRepoDir();
    const core2 = makeCore('ws', repo2);
    const key2 = seedQueued(core2, 'ws', 'Reassigned live orphan');
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true });
    liveChildren.push(sleeper);
    const pid = sleeper.pid!;
    const exec = core2.reserveExecution(key2, { operation: 'dispatcher:implementation', maxAttempts: 3, owner: `ws#${key2}`, startImmediately: true, host: 'box-a' })!;
    core2.claimNextTask({ workspace: 'ws', taskKey: key2, claimedBy: `ws#${key2}-a1`, executionId: exec.id });
    mkdirSync(worktreePath(repo2, key2), { recursive: true });
    writeWorkerRecord(repo2, key2, { host: 'box-a', pid, startedAt: new Date(Date.now() + 5_000).toISOString(), executionId: exec.id });
    const live2 = core2.listLiveAgents().find((a) => a.key === key2)!;
    core2.updateStatus(key2, 'queued', 'human', null, undefined, undefined, null, null, live2.agentSessionId);

    const s2 = makeFakeSpawn();
    const { d: d2 } = makeDispatcher(core2, s2.spawn, { host: 'box-a' });
    await d2.tick();
    expect(s2.calls).toHaveLength(0);
    expect(isPidAlive(pid)).toBe(true);
    expect(waitNotes(core2, key2)).toHaveLength(1);
    expect(waitNotes(core2, key2)[0]!.body).toContain(String(pid));
  });

  it('point 1c (1): interactive session adopting a dispatcher reservation with old dead record waits on Live-view reassign', async () => {
    const repo1 = makeRepoDir();
    const core1 = makeCore('ws', repo1);
    const key1 = seedQueued(core1, 'ws', 'Adopted dispatcher reservation');
    mkdirSync(worktreePath(repo1, key1), { recursive: true });
    writeWorkerRecord(repo1, key1, { host: 'box-a', pid: 999_999, startedAt: '2026-12-27T09:00:00.000Z', executionId: 'exec-old' });

    const reserved = core1.reserveExecution(key1, { operation: 'dispatcher:implementation', maxAttempts: 3, owner: null, startImmediately: true, host: 'box-a' })!;
    core1.claimNextTask({ workspace: 'ws', claimedBy: 'person-adopter' });
    const live1 = core1.listLiveAgents().find((a) => a.key === key1)!;
    core1.updateStatus(key1, 'queued', 'human', null, undefined, undefined, null, null, live1.agentSessionId);
    expect(core1.getExecution(reserved.id)?.state).toBe('cancelled');

    const s1 = makeFakeSpawn();
    const { d: d1 } = makeDispatcher(core1, s1.spawn, { host: 'box-a' });
    await d1.tick();
    expect(s1.calls).toHaveLength(0);
    expect(waitNotes(core1, key1)).toHaveLength(1);
    expect(waitNotes(core1, key1)[0]!.body).toContain('cancel the task and reopen it on the board');
  });

  it('point 1c (2): dispatcher worker whose record was never written waits on Live-view reassign after dispatcher dies', async () => {
    const repo2 = makeRepoDir();
    const core2 = makeCore('ws', repo2);
    const key2 = seedQueued(core2, 'ws', 'Unrecorded dispatcher reassign');
    const s2a = makeFakeSpawn();
    const { d: d2a } = makeDispatcher(core2, s2a.spawn, {
      host: 'box-a', folderGuard: { writeRecord: () => { throw new Error('EACCES'); } },
    });
    await d2a.tick();
    expect(s2a.calls).toHaveLength(1);
    const env = s2a.calls[0]!.req.env;
    core2.claimNextTask({ workspace: 'ws', taskKey: key2, claimedBy: env['AGENTFACTORY_WORKER']!, executionId: env['AGENTFACTORY_EXECUTION_ID']! });
    mkdirSync(worktreePath(repo2, key2), { recursive: true });
    const live2 = core2.listLiveAgents().find((a) => a.key === key2)!;
    core2.updateStatus(key2, 'queued', 'human', null, undefined, undefined, null, null, live2.agentSessionId);

    const s2b = makeFakeSpawn();
    const { d: d2b } = makeDispatcher(core2, s2b.spawn, { host: 'box-a' });
    await d2b.tick();
    expect(s2b.calls).toHaveLength(0);
    expect(waitNotes(core2, key2)).toHaveLength(1);
    expect(waitNotes(core2, key2)[0]!.body).toContain('cancel the task and reopen it on the board');
  });

  it('point 2: when task details cannot be read (transient error -> null), waits silently with no note and retries next tick', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Detail read fails');
    const c1 = core.claimNextTask({ workspace: 'ws', claimedBy: 'person-1' })!;
    core.submitResult(key, { summary: 'done', executionId: c1.executionId });
    core.reviewRequestChanges(key, { feedback: 'tweak' });
    mkdirSync(worktreePath(repo, key), { recursive: true });

    let failGetTask = true;
    const origGetTask = core.getTask.bind(core);
    const wrappedCore = Object.assign(Object.create(Object.getPrototypeOf(core)), core, {
      getTask: (k: string) => {
        if (failGetTask) throw new Error('board 503');
        return origGetTask(k);
      },
    });

    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(wrappedCore, fakeSpawn, { host: 'box-a' });
    await d.tick();
    expect(calls).toHaveLength(0);
    expect(waitNotes(core, key)).toHaveLength(0); // waited silently — no false note!

    // Board recovers next tick: voluntary in_review exit is seen and worker starts cleanly.
    failGetTask = false;
    await d.tick();
    expect(calls).toHaveLength(1);
    expect(waitNotes(core, key)).toHaveLength(0);
  });

  it('point 3: remembered wait note is scoped per execution or status change, so a later run hitting the same problem posts its note again', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Scoped note memory');
    const recPath = workerRecordPath(repo, key);
    mkdirSync(join(repo, '.worktrees'), { recursive: true });
    writeFileSync(recPath, '{broken', 'utf8');

    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core, fakeSpawn, { host: 'box-a' });

    // Episode 1: broken record -> posts note once.
    await d.tick();
    expect(waitNotes(core, key)).toHaveLength(1);
    await d.tick();
    expect(waitNotes(core, key)).toHaveLength(1);

    // Problem resolved -> worker runs and submits -> review bounces back to queued (later status change).
    rmSync(recPath, { force: true });
    await d.tick();
    expect(calls).toHaveLength(1);
    const env = calls[0]!.req.env;
    core.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: env['AGENTFACTORY_WORKER']!, executionId: env['AGENTFACTORY_EXECUTION_ID']! });
    core.submitResult(key, { summary: 'round 1', executionId: env['AGENTFACTORY_EXECUTION_ID']! });
    await calls[0]!.child.exit(0);
    core.reviewRequestChanges(key, { feedback: 'round 2' });

    // Episode 2: same broken record reappears on the later run -> MUST post its note again!
    writeFileSync(recPath, '{broken', 'utf8');
    await d.tick();
    expect(calls).toHaveLength(1);
    expect(waitNotes(core, key)).toHaveLength(2);
  });

  it('never-started task with an existing folder: starts when creation entry is visible, waits when creation is past 50 activities, and living-process record still wins', async () => {
    // 1. Never started (complete history: creation entry fromStatus=null visible, no in_progress) + folder -> starts.
    const repo1 = makeRepoDir();
    const core1 = makeCore('ws', repo1);
    const key1 = seedQueued(core1, 'ws', 'Never started with folder');
    mkdirSync(worktreePath(repo1, key1), { recursive: true });
    const s1 = makeFakeSpawn();
    const { d: d1 } = makeDispatcher(core1, s1.spawn, { host: 'box-a' });
    await d1.tick();
    expect(s1.calls).toHaveLength(1);
    expect(waitNotes(core1, key1)).toHaveLength(0);

    // 2. Never started, but creation entry is pushed out of the 50-activity window -> waits.
    const repo2 = makeRepoDir();
    const core2 = makeCore('ws', repo2);
    const created2 = core2.createTask({ workspace: 'ws', title: 'Creation past 50', spec: 'spec', acceptanceCriteria: 'criteria' });
    for (let i = 0; i < 55; i++) core2.addComment(created2.key, { actor: 'human', body: `pre-queue chatter ${i}` });
    core2.updateStatus(created2.key, 'queued', 'human');
    mkdirSync(worktreePath(repo2, created2.key), { recursive: true });
    const s2 = makeFakeSpawn();
    const { d: d2 } = makeDispatcher(core2, s2.spawn, { host: 'box-a' });
    await d2.tick();
    expect(s2.calls).toHaveLength(0);
    expect(waitNotes(core2, created2.key)).toHaveLength(1);
    expect(waitNotes(core2, created2.key)[0]!.body).toContain('the task history does not show whether a worker is still active there');
    expect(waitNotes(core2, created2.key)[0]!.body).toContain('cancel the task and reopen it on the board');

    // 3. Never started + folder + record of a living process on disk -> record still wins and waits.
    const repo3 = makeRepoDir();
    const core3 = makeCore('ws', repo3);
    const key3 = seedQueued(core3, 'ws', 'Never started but live record');
    mkdirSync(worktreePath(repo3, key3), { recursive: true });
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true });
    liveChildren.push(sleeper);
    const pid = sleeper.pid!;
    writeWorkerRecord(repo3, key3, { host: 'box-a', pid, startedAt: new Date(Date.now() + 5_000).toISOString(), executionId: 'exec-live' });
    const s3 = makeFakeSpawn();
    const { d: d3 } = makeDispatcher(core3, s3.spawn, { host: 'box-a' });
    await d3.tick();
    expect(s3.calls).toHaveLength(0);
    expect(isPidAlive(pid)).toBe(true);
    expect(waitNotes(core3, key3)).toHaveLength(1);
    expect(waitNotes(core3, key3)[0]!.body).toContain(String(pid));
  });

  it('cross-host system-reap: host B releasing a stale claim does not let host A accept an older dead record, while same-host release with the matching record starts cleanly', async () => {
    // 1. Host A has a folder with an older dead record; an interactive session reuses it; host B (no local folder) reaps the stale claim -> host A MUST WAIT.
    const repoA = makeRepoDir();
    const core = makeCore('ws', repoA);
    const key = seedQueued(core, 'ws', 'Cross-host stale reap');
    mkdirSync(worktreePath(repoA, key), { recursive: true });
    writeWorkerRecord(repoA, key, { host: 'box-a', pid: 999_999, startedAt: '2026-12-27T09:00:00.000Z', executionId: 'exec-old-a' });
    const interactive = core.claimNextTask({ workspace: 'ws', claimedBy: 'person-on-a' })!;

    // Host B sees no local folder on its machine and releases the stale claim.
    core.releaseClaim(key, undefined, interactive.executionId);

    const sA = makeFakeSpawn();
    const { d: dA } = makeDispatcher(core, sA.spawn, { host: 'box-a' });
    await dA.tick();
    expect(sA.calls).toHaveLength(0);
    const notesA = waitNotes(core, key);
    expect(notesA).toHaveLength(1);
    expect(notesA[0]!.body).toContain('the task history does not show whether a worker is still active there');
    expect(notesA[0]!.body).toContain('cancel the task and reopen it on the board');

    // 2. Ordinary same-host release with the matching dead record -> host A starts cleanly.
    const repo2 = makeRepoDir();
    const core2 = makeCore('ws', repo2);
    const key2 = seedQueued(core2, 'ws', 'Same-host stale reap');
    const c2 = core2.claimNextTask({ workspace: 'ws', claimedBy: `ws#${key2}-a1` })!;
    mkdirSync(worktreePath(repo2, key2), { recursive: true });
    writeWorkerRecord(repo2, key2, { host: 'box-a', pid: 999_999, startedAt: '2026-12-27T09:00:00.000Z', executionId: c2.executionId });
    core2.releaseClaim(key2, undefined, c2.executionId);

    const s2 = makeFakeSpawn();
    const { d: d2 } = makeDispatcher(core2, s2.spawn, { host: 'box-a' });
    await d2.tick();
    expect(s2.calls).toHaveLength(1);
    expect(waitNotes(core2, key2)).toHaveLength(0);
  });

  it('does not affect document stages (description / plan) even when a folder or broken record exists', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueuedStage(core, 'ws', 'Plan stage task', 'plan');
    mkdirSync(worktreePath(repo, key), { recursive: true });
    writeFileSync(workerRecordPath(repo, key), '{broken', 'utf8');

    const { spawn: fakeSpawn, calls } = makeFakeSpawn();
    const { d } = makeDispatcher(core, fakeSpawn, { host: 'box-a' });
    await d.tick();

    expect(calls).toHaveLength(1);
    expect(waitNotes(core, key)).toHaveLength(0);
    expect(readFileSync(workerRecordPath(repo, key), 'utf8')).toBe('{broken');
  });

  it('pre-claim retry preserves verified execution link so next worker checks latest PID without deadlocking', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Pre-claim retry keeps folder guard unblocked');

    // Run A claims, creates folder, hits quota -> system-reap: stopped by quota (run A), dead record for A
    const execA = core.reserveExecution(key, { operation: 'dispatcher:implementation', maxAttempts: 3, owner: `ws#${key}`, startImmediately: true, host: 'box-a', profile: { engine: 'claude', model: 'claude-opus-5-6' } })!;
    core.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: `ws#${key}-a1`, executionId: execA.id, host: 'box-a' });
    mkdirSync(worktreePath(repo, key), { recursive: true });
    writeWorkerRecord(repo, key, { host: 'box-a', pid: 999_999, startedAt: '2026-12-27T09:00:00.000Z', executionId: execA.id });
    core.recordQuotaStop(key, { executionId: execA.id, host: 'box-a', detail: "You've hit your Opus limit", pool: 'Opus', claimed: true });

    // Run B spawns (overwrites .worker.json with B's pid/execId), then fails BEFORE claiming
    const fake = makeFakeSpawn();
    const { d } = makeDispatcher(core, fake.spawn, { host: 'box-a', now: () => Date.now() + 120 * 60_000 });
    await d.tick();
    expect(fake.calls).toHaveLength(1);
    const execB = fake.calls[0]!.req.env['AGENTFACTORY_EXECUTION_ID']!;
    const recB = readWorkerRecord(workerRecordPath(repo, key));
    expect(recB.kind).toBe('ok');
    if (recB.kind === 'ok') expect(recB.record.executionId).toBe(execB);

    // Run B exits before claiming (fake pid 4321 -> simulate dead pid 999_998 via record overwrite keeping replaces)
    await fake.calls[0]!.child.exit(1);
    const afterB = readWorkerRecord(workerRecordPath(repo, key));
    if (afterB.kind === 'ok') writeWorkerRecord(repo, key, { ...afterB.record, pid: 999_998 });

    // Run C must NOT deadlock: sees B replaced verified A, checks B's PID (dead), and spawns C!
    await d.tick();
    expect(fake.calls).toHaveLength(2);
    expect(waitNotes(core, key)).toHaveLength(0);

    // If Run C's worker record instead names a LIVING PID, a second dispatcher MUST still wait!
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true });
    liveChildren.push(sleeper);
    const recC = readWorkerRecord(workerRecordPath(repo, key));
    if (recC.kind === 'ok') writeWorkerRecord(repo, key, { ...recC.record, pid: sleeper.pid!, startedAt: new Date(Date.now() + 5_000).toISOString() });
    await fake.calls[1]!.child.exit(1);
    const fake2 = makeFakeSpawn();
    const { d: d2 } = makeDispatcher(core, fake2.spawn, { host: 'box-a', now: () => Date.now() + 180 * 60_000 });
    await d2.tick();
    expect(fake2.calls).toHaveLength(0);
    expect(waitNotes(core, key)).toHaveLength(1);
    expect(waitNotes(core, key)[0]!.body).toContain(String(sleeper.pid));
  });

  it('missing worker record after quota-stop marker still waits', async () => {
    const repo = makeRepoDir();
    const core = makeCore('ws', repo);
    const key = seedQueued(core, 'ws', 'Missing record after quota stop');
    const execA = core.reserveExecution(key, { operation: 'dispatcher:implementation', maxAttempts: 3, owner: `ws#${key}`, startImmediately: true, host: 'box-a', profile: { engine: 'claude', model: 'claude-opus-5-6' } })!;
    core.claimNextTask({ workspace: 'ws', taskKey: key, claimedBy: `ws#${key}-a1`, executionId: execA.id, host: 'box-a' });
    mkdirSync(worktreePath(repo, key), { recursive: true });
    core.recordQuotaStop(key, { executionId: execA.id, host: 'box-a', detail: "You've hit your Opus limit", pool: 'Opus', claimed: true });
    // No .worker.json exists -> must STILL wait!
    const fake = makeFakeSpawn();
    const { d } = makeDispatcher(core, fake.spawn, { host: 'box-a', now: () => Date.now() + 120 * 60_000 });
    await d.tick();
    expect(fake.calls).toHaveLength(0);
    expect(waitNotes(core, key)).toHaveLength(1);
    expect(waitNotes(core, key)[0]!.body).toContain('no matching worker record');
  });
});
