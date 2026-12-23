import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runRestart, runStart, runStatus, runStop, runUp } from '../src/commands/lifecycle.js';
import { linuxStartTicks, readStartTimes, readWithPs, wmiTimeToUtc } from '../src/processStart.js';
import { sleep, terminatePid } from '../src/runtime.js';
import { isPidAlive, readRuntimeState, removeEntry } from '../src/state.js';
import { checkout, cleanUp, copiesOf, run, stillRuns, stranger, waitForCopy, writeState } from './checkout.js';

type Read = (pids: readonly number[]) => Map<number, string>;
const system = vi.hoisted(() => ({ read: undefined as ((pids: readonly number[], real: Read) => Map<number, string>) | undefined, cannotEnd: false }));

vi.mock('../src/processStart.js', async (original) => {
  const real = await original<typeof import('../src/processStart.js')>();
  return { ...real, readStartTimes: (pids: readonly number[]) => (system.read ? system.read(pids, real.readStartTimes) : real.readStartTimes(pids)) };
});
vi.mock('../src/runtime.js', async (original) => {
  const real = await original<typeof import('../src/runtime.js')>();
  const endNothing = async (): Promise<boolean> => false;
  return { ...real, terminatePid: (...args: Parameters<typeof real.terminatePid>) => (system.cannotEnd ? endNothing() : real.terminatePid(...args)) };
});

afterEach(async () => {
  system.read = undefined;
  system.cannotEnd = false;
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

  removeEntry(root, { ...later, osStart: 'the first one' });
  expect(readRuntimeState(root).processes['intake']).toEqual(later);

  removeEntry(root, later);
  expect(readRuntimeState(root).processes).toEqual({});
});

describe('a live id that nothing verifies', { timeout: 60_000 }, () => {
  const cases = [
    ['recorded without a start time', undefined, undefined, 'without a start time; the process with this id started '],
    ['whose start time cannot be read', LONG_AGO, 'WMI did not answer', 'its start time could not be read: WMI did not answer'],
  ] as const;

  for (const [what, osStart, failure, expected] of cases) {
    const setUp = (): { root: string; other: ReturnType<typeof stranger> } => {
      const root = checkout();
      const other = stranger();
      writeState(root, { intake: { pid: other.pid, startedAt: LONG_AGO, osStart } });
      if (failure) {
        system.read = () => {
          throw new Error(failure);
        };
      }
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
        expect(said).toContain(`intake: PID ${other.pid}, recorded ${LONG_AGO} `);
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
      expect((await intakeRow(root))?.state).toBe('unverified');
    });
  }

  it('does not keep af restart from another part', async () => {
    const root = checkout();
    const other = stranger();
    writeState(root, { intake: { pid: other.pid, startedAt: LONG_AGO } });

    expect((await run(runRestart, root, 'watcher')).code).toBe(0);

    expect(copiesOf(root, 'watcher')).toHaveLength(1);
    expect(await stillRuns(other)).toBe(true);
  });
});

describe('a part that cannot be settled', { timeout: 60_000 }, () => {
  for (const [name, command] of [['af start', runStart], ['af up', runUp]] as const) {
    it(`${name} ends a part again whose start time cannot be read, and fails`, async () => {
      const root = checkout();
      system.read = (pids, real) => {
        if (pids.includes(process.pid)) return real(pids);
        throw new Error('WMI did not answer');
      };

      await expect(command({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).rejects.toThrow(
        'Could not start and record intake: WMI did not answer',
      );

      expect(copiesOf(root, 'intake').some(isPidAlive)).toBe(false);
      expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
      await sleep(200); // the log file of af up is opened a moment later; the folder must still be there
    });
  }

  it('af stop keeps the entry of a part that still lives and exits 1; af restart then starts nothing', async () => {
    const root = checkout();
    await run(runStart, root, 'intake');
    const pid = await waitForCopy(root, 'intake');
    system.cannotEnd = true;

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
  it('reads the same twice, differs between processes, and leaves out an id that is gone', async () => {
    const ended = stranger();
    ended.kill();
    await once(ended, 'exit');
    const other = stranger();

    const first = readStartTimes([process.pid, ended.pid, other.pid]);

    expect([...first.keys()].sort()).toEqual([process.pid, other.pid].sort());
    expect(first.get(process.pid)).not.toBe(first.get(other.pid));
    expect(readStartTimes([other.pid]).get(other.pid)).toBe(first.get(other.pid));
  });

  it('is taken from WMI in UTC with every digit', () => {
    expect(wmiTimeToUtc('20261223091803.047189+060')).toBe('2026-12-23T08:18:03.047189Z');
    expect(wmiTimeToUtc('20261231203000.000001-300')).toBe('2027-01-01T01:30:00.000001Z');
    expect(() => wmiTimeToUtc('')).toThrow('unexpected process start time');
  });

  it('is found on Linux behind a process name with spaces and brackets, and not for a zombie', () => {
    const stat = (state: string): string => `42 (a) b (c) R 9) ${state} 1 42 42 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 11 0 987654 1000 200`;
    expect(linuxStartTicks(stat('S'))).toBe('987654');
    expect(linuxStartTicks(stat('Z'))).toBeUndefined();
    expect(() => linuxStartTicks('42 (a) S 1')).toThrow('unexpected content');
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
