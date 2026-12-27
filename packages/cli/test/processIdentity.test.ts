import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runRestart, runStart, runStatus, runStop, runUp } from '../src/commands/lifecycle.js';
import { linuxStartTicks, readStartTimes, readWithPs, wmiTimeToUtc } from '../src/processStart.js';
import { sleep, terminatePid } from '../src/runtime.js';
import { isPidAlive, readRuntimeState, removeEntry, setProcessState } from '../src/state.js';
import { checkout, cleanUp, copiesOf, failStateWrites, run, stillRuns, stranger, waitForCopy, writeState } from './checkout.js';

type Starts = Map<number, string | null>;
type Read = (pids: readonly number[]) => Starts;
const system = vi.hoisted(() => ({ read: undefined as ((pids: readonly number[], real: Read) => Starts) | undefined, cannotEnd: undefined as ((pid: number) => boolean) | undefined }));

vi.mock('../src/processStart.js', async (original) => {
  const real = await original<typeof import('../src/processStart.js')>();
  return { ...real, readStartTimes: (pids: readonly number[]) => (system.read ? system.read(pids, real.readStartTimes) : real.readStartTimes(pids)) };
});
vi.mock('../src/runtime.js', async (original) => {
  const real = await original<typeof import('../src/runtime.js')>();
  const endNothing = async (): Promise<boolean> => false;
  return { ...real, terminatePid: (...args: Parameters<typeof real.terminatePid>) => (system.cannotEnd?.(args[0]) ? endNothing() : real.terminatePid(...args)) };
});

afterEach(async () => {
  system.read = undefined;
  system.cannotEnd = undefined;
  await cleanUp();
});

const LONG_AGO = '2020-01-01T00:00:00.000Z';

async function stop(root: string): Promise<{ code: number; said: string }> {
  const lines: string[] = [];
  const code = await runStop({ rootDir: root, log: (l) => lines.push(l), errorLog: (l) => lines.push(l) });
  return { code, said: lines.join('\n') };
}

const intakeRow = async (root: string) => (await runStatus({ rootDir: root, env: {}, log: () => {} })).find((r) => r.name === 'intake');

describe('an id in the state file that belongs to a process with another start time', { timeout: 60_000 }, () => {
  it('af status does not call it running', async () => {
    const root = checkout();
    const other = stranger();
    writeState(root, { intake: { pid: other.pid, startedAt: LONG_AGO, osStart: LONG_AGO } });

    const row = await intakeRow(root);

    expect(row?.state).toBe('crashed');
    expect(row?.detail).toContain(`PID ${other.pid} is another process`);
  });

  it('af start starts the part beside it', async () => {
    const root = checkout();
    const other = stranger();
    writeState(root, { intake: { pid: other.pid, startedAt: LONG_AGO, osStart: LONG_AGO } });

    expect((await run(runStart, root, 'intake')).code).toBe(0);

    await waitForCopy(root, 'intake');
    expect(copiesOf(root, 'intake')).toHaveLength(1);
    expect(await stillRuns(other)).toBe(true);
  });

  it('af stop leaves it alone and drops the entry', async () => {
    const root = checkout();
    const other = stranger();
    writeState(root, { intake: { pid: other.pid, startedAt: LONG_AGO, osStart: LONG_AGO } });

    const { code, said } = await stop(root);

    expect(code).toBe(0);
    expect(said).toContain('was left alone');
    expect(await stillRuns(other)).toBe(true);
    expect(readRuntimeState(root).processes).toEqual({});
  });

  it('is not ended when it takes the id between the first look and the end of the part', async () => {
    const root = checkout();
    const other = stranger();
    writeState(root, { intake: { pid: other.pid, startedAt: LONG_AGO, osStart: 'the part' } });
    let looks = 0;
    system.read = (pids, real) => (pids.includes(other.pid) ? new Map([[other.pid, ++looks === 1 ? 'the part' : 'another process']]) : real(pids));

    expect((await run(runRestart, root, 'intake')).code).toBe(0);

    expect(looks).toBe(2);
    expect(await stillRuns(other)).toBe(true);
    expect(copiesOf(root, 'intake')).toHaveLength(1);
  });
});

it('an entry is dropped only for the process it was read for, not for a later one under the same id', () => {
  const root = checkout();
  writeState(root, { intake: { pid: 4242, startedAt: LONG_AGO, osStart: 'the later one' } });
  const later = readRuntimeState(root).processes['intake']!;

  removeEntry(root, readRuntimeState(root), { ...later, osStart: 'the first one' });
  expect(readRuntimeState(root).processes['intake']).toEqual(later);

  removeEntry(root, readRuntimeState(root), later);
  expect(readRuntimeState(root).processes).toEqual({});
});

describe('a live id that nothing verifies', { timeout: 60_000 }, () => {
  const failing = (): Starts => {
    throw new Error('WMI did not answer');
  };
  const cases: [what: string, osStart: string | undefined, read: Read | undefined, expected: string][] = [
    ['recorded without a start time', undefined, undefined, 'without a start time; the process with this id started '],
    ['whose start time cannot be read', LONG_AGO, failing, 'its start time could not be read: WMI did not answer'],
    ['the system says nothing about', LONG_AGO, () => new Map(), 'no usable start time could be obtained for it'],
  ];

  for (const [what, osStart, read, expected] of cases) {
    const setUp = (): { root: string; other: ReturnType<typeof stranger> } => {
      const root = checkout();
      const other = stranger();
      writeState(root, { intake: { pid: other.pid, startedAt: LONG_AGO, osStart } });
      system.read = read;
      return { root, other };
    };
    const untouched = async (root: string, other: ReturnType<typeof stranger>): Promise<void> => {
      expect(await stillRuns(other)).toBe(true);
      expect(copiesOf(root, 'intake')).toEqual([]);
      expect(readRuntimeState(root).processes['intake']?.pid).toBe(other.pid);
    };

    for (const [name, command] of [['af start', runStart], ['af up', runUp], ['af restart', runRestart]] as const) {
      it(`${name} is refused beside one ${what}, and names it`, async () => {
        const { root, other } = setUp();
        const { code, said } = await run(command, root, 'intake');
        expect(code).toBe(1);
        expect(said).toContain(`intake: PID ${other.pid}, entry written ${LONG_AGO}, recorded with`);
        expect(said).toContain(expected);
        expect(said).toContain('othing was started');
        await untouched(root, other);
      });
    }

    it(`af stop does not end one ${what}, keeps its entry and exits 1`, async () => {
      const { root, other } = setUp();
      const { code, said } = await stop(root);
      expect(code).toBe(1);
      expect(said).toContain(expected);
      await untouched(root, other);
    });

    it(`af status calls one ${what} unverified`, async () => {
      const { root } = setUp();
      const row = await intakeRow(root);
      expect(row?.state).toBe('unverified');
      expect(row?.detail).toContain(expected);
    });
  }

  it('with no launcher, refuses af restart of another part beside an unverified one without stopping anything', async () => {
    const root = checkout();
    const other = stranger();
    writeState(root, { intake: { pid: other.pid, startedAt: LONG_AGO } });

    const { code, said } = await run(runRestart, root, 'watcher');

    expect(code).toBe(1);
    expect(said).toContain('not verified');
    expect(copiesOf(root, 'watcher')).toEqual([]);
    expect(await stillRuns(other)).toBe(true);
  });
});

it('one id the system says nothing about does not keep a verified part from a restart', { timeout: 60_000 }, async () => {
  const root = checkout();
  await run(runStart, root, 'intake');
  const first = await waitForCopy(root, 'intake');
  const other = stranger();
  setProcessState(root, readRuntimeState(root), { name: 'watcher', pid: other.pid, mode: 'dist', startedAt: LONG_AGO, osStart: LONG_AGO, logFile: join(root, 'watcher.log') });
  system.read = (pids, real) => real(pids.filter((pid) => pid !== other.pid));

  expect((await run(runRestart, root, 'intake')).code).toBe(0);

  expect(isPidAlive(first)).toBe(false);
  expect(copiesOf(root, 'intake')).toHaveLength(2);
  expect(await stillRuns(other)).toBe(true);
  expect(readRuntimeState(root).processes['watcher']?.pid).toBe(other.pid);
});

it('af status says of a client that is not verified what it found', async () => {
  const root = checkout();
  const other = stranger();
  setProcessState(root, readRuntimeState(root), { name: 'web-client', pid: other.pid, mode: 'dev', startedAt: LONG_AGO, logFile: join(root, 'web-client.log') });

  const row = (await runStatus({ rootDir: root, env: {}, log: () => {} })).find((r) => r.name === 'web-client');

  expect(row?.state).toBe('unverified');
  expect(row?.detail).toContain('without a start time');
});

describe('a part that cannot be settled', { timeout: 60_000 }, () => {
  const failed = (): Starts => {
    throw new Error('WMI did not answer');
  };
  for (const [name, command, what, read, target, expected] of [
    ['af start', runStart, 'cannot be read', failed, 'af up', 'WMI did not answer'],
    ['af up', runUp, 'cannot be read', failed, 'intake', 'WMI did not answer'],
    ['af start', runStart, 'the system leaves out', (): Starts => new Map(), 'af up', 'no usable start time could be obtained for af up'],
    ['af up', runUp, 'the system leaves out', (): Starts => new Map(), 'intake', 'no usable start time could be obtained for intake'],
  ] as const) {
    it(`${name} ends a part again whose start time ${what}, and fails`, async () => {
      const root = checkout();
      let started: readonly number[] = [];
      system.read = (pids, real) => {
        if (pids.includes(process.pid)) return real(pids);
        started = pids;
        return read();
      };

      await expect(command({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).rejects.toThrow(
        `Could not start and record ${target}: ${expected}`,
      );

      expect(started.map(isPidAlive)).toEqual([false]);
      expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
      await sleep(200); // the log file of af up is opened a moment later; the folder must still be there
    });
  }

  it('af start ends its launcher again, also when the state file cannot be written', async () => {
    const root = checkout();
    let started: readonly number[] = [];
    system.read = (pids) => {
      started = pids;
      failStateWrites(root);
      return failed();
    };

    await expect(
      runStart({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} }),
    ).rejects.toThrow('Could not start and record af up: WMI did not answer');

    expect(started.map(isPidAlive)).toEqual([false]);
  });

  it('a part that got a start time can be stopped, also when the start failed for another and could not end it', async () => {
    const root = checkout();
    let second = 0;
    system.read = (pids, real) => {
      if (pids.includes(process.pid)) return real(pids);
      second = pids[1]!;
      return real([second]);
    };
    system.cannotEnd = (pid) => pid === second;
    const failure = await runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} }).catch(String);
    expect(failure).toContain('no usable start time could be obtained for watcher');
    expect(failure).toContain(`Still running: intake (PID ${second}).`);
    expect(isPidAlive(second)).toBe(true);
    system.read = undefined;
    system.cannotEnd = undefined;

    const { code } = await stop(root);

    expect(code).toBe(0);
    expect(isPidAlive(second)).toBe(false);
    expect(readRuntimeState(root).processes).toEqual({});
  });

  it('is not signalled by its bare id when ending its tree failed and the id has changed hands', async () => {
    const other = stranger(); // leads no process group, so on Linux and macOS the first signal finds nothing
    const { SystemRoot } = process.env;
    if (process.platform === 'win32') process.env['SystemRoot'] = 'C:\\no-taskkill-here';
    try {
      expect(await terminatePid(other.pid, 300, () => false)).toBe(false);
      expect(await stillRuns(other)).toBe(true);
      expect(await terminatePid(other.pid, 3000, () => true)).toBe(true);
    } finally {
      if (process.platform === 'win32') process.env['SystemRoot'] = SystemRoot;
    }
  });

  it('af stop keeps the entry of a part that still lives and exits 1; af restart then starts nothing', async () => {
    const root = checkout();
    void run(runUp, root, 'intake');
    const pid = await waitForCopy(root, 'intake');
    while (!readRuntimeState(root).processes['intake']?.osStart) await sleep(50);
    system.cannotEnd = () => true;

    const stopped = await stop(root);
    const restarted = await run(runRestart, root, 'intake');

    expect(stopped.code).toBe(1);
    expect(stopped.said).toContain(`still alive (PID ${pid})`);
    expect(restarted.code).toBe(1);
    expect(restarted.said).toContain('Nothing was started.');
    expect(copiesOf(root, 'intake')).toEqual([pid]);
    expect(isPidAlive(pid)).toBe(true);
    expect(readRuntimeState(root).processes['intake']?.pid).toBe(pid);
  });

  it.skipIf(process.platform === 'win32')('is not killed on the second attempt when the id has changed hands', async () => {
    const deaf = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')"], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await once(deaf.stdout, 'data');
      expect(await terminatePid(deaf.pid!, 300, () => false)).toBe(false);
      expect(await stillRuns(deaf)).toBe(true);
      expect(await terminatePid(deaf.pid!, 300, () => true)).toBe(true);
    } finally {
      deaf.kill('SIGKILL');
    }
  });
});

describe('the start time of a process', { timeout: 60_000 }, () => {
  it('reads the same twice, and leaves out an id that is gone', async () => {
    const ended = stranger();
    ended.kill();
    await once(ended, 'exit');
    const other = stranger();

    const first = readStartTimes([process.pid, ended.pid, other.pid]);

    expect([...first.keys()].sort()).toEqual([process.pid, other.pid].sort());
    expect(readStartTimes([other.pid, process.pid])).toEqual(first);
  });

  it('is taken from WMI in UTC with every digit', () => {
    expect(wmiTimeToUtc('20261223091803.047189+060')).toBe('2026-12-23T08:18:03.047189Z');
    expect(wmiTimeToUtc('20261231203000.000001-300')).toBe('2027-01-01T01:30:00.000001Z');
    expect(wmiTimeToUtc('')).toBeUndefined();
  });

  it('is found on Linux behind a process name with spaces and brackets; a zombie has ended', () => {
    const stat = (state: string): string => `42 (a) b (c) R 9) ${state} 1 42 42 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 11 0 987654 1000 200`;
    expect(linuxStartTicks(stat('S'))).toBe('987654');
    expect(linuxStartTicks(stat('Z'))).toBeNull();
    expect(linuxStartTicks('42 (a) S 1')).toBeUndefined();
  });

  const hasPs = (): boolean => {
    if (process.platform === 'win32') return false;
    try {
      execFileSync('ps', ['-p', String(process.pid)], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };

  it.skipIf(!hasPs())('reads the same from ps under another language and time zone', () => {
    const before = readWithPs([process.pid]).get(process.pid);
    const { LC_ALL, TZ } = process.env;
    Object.assign(process.env, { LC_ALL: 'da_DK.UTF-8', TZ: 'Asia/Tokyo' });
    try {
      expect(before).toMatch(/ UTC$/);
      expect(readWithPs([process.pid]).get(process.pid)).toBe(before);
      expect(readWithPs([999_999_991]).size).toBe(0);
    } finally {
      for (const [key, value] of Object.entries({ LC_ALL, TZ })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
