import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runRestart, runStart, runStatus, runStop, runUp } from '../src/commands/lifecycle.js';
import { tryLock } from '../src/lock.js';
import { sleep } from '../src/runtime.js';
import { isPidAlive, readRuntimeState, removeEntry, setLauncher, setProcessState, stateFilePath } from '../src/state.js';
import type { ManagedProcessState, ServiceName } from '../src/types.js';
import { checkout, cleanUp, copiesOf, failStateWrites, run, waitForCopy } from './checkout.js';

type Read = (pids: readonly number[]) => Map<number, string | null>;
const during = vi.hoisted(() => ({ startTimes: undefined as (() => void) | undefined, ending: undefined as (() => Promise<void>) | undefined }));
const reads = vi.hoisted(() => ({ of: '', count: 0 }));

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  const readFileSync = (...args: Parameters<typeof real.readFileSync>): ReturnType<typeof real.readFileSync> => {
    if (args[0] === reads.of) reads.count++;
    return real.readFileSync(...args);
  };
  return { ...real, readFileSync };
});
vi.mock('../src/runtime.js', async (original) => {
  const real = await original<typeof import('../src/runtime.js')>();
  const terminatePid = async (...args: Parameters<typeof real.terminatePid>): Promise<boolean> => {
    await during.ending?.();
    return real.terminatePid(...args);
  };
  return { ...real, terminatePid };
});

vi.mock('../src/processStart.js', async (original) => {
  const real = await original<typeof import('../src/processStart.js')>();
  const readStartTimes: Read = (pids) => {
    if (!pids.includes(process.pid)) during.startTimes?.();
    return real.readStartTimes(pids);
  };
  return { ...real, readStartTimes };
});

afterEach(async () => {
  during.startTimes = undefined;
  during.ending = undefined;
  await cleanUp();
});

interface Damage {
  what: string;
  says: string;
  /** Damages the state file and returns how to put it right again. */
  damage(root: string): () => void;
  stillDamaged(root: string): boolean;
}

const HALF = '{ "version": 1, "processes": { "intake": {';
const DAMAGES: Damage[] = [
  {
    what: 'does not parse',
    says: 'is not a state file of af',
    damage: (root) => {
      const good = readFileSync(stateFilePath(root), 'utf8');
      writeFileSync(stateFilePath(root), HALF, 'utf8');
      return () => writeFileSync(stateFilePath(root), good, 'utf8');
    },
    stillDamaged: (root) => readFileSync(stateFilePath(root), 'utf8') === HALF,
  },
  {
    what: 'cannot be read',
    says: 'cannot be read: EISDIR',
    // a folder in its place fails to be read on every system, also for an administrator
    damage: (root) => {
      const path = stateFilePath(root);
      renameSync(path, `${path}.kept`);
      mkdirSync(path);
      return () => {
        rmdirSync(path);
        renameSync(`${path}.kept`, path);
      };
    },
    stillDamaged: (root) => statSync(stateFilePath(root)).isDirectory(),
  },
];

async function stop(root: string, only?: ServiceName): Promise<{ code: number; said: string }> {
  const lines: string[] = [];
  const code = await runStop({ rootDir: root, services: only && [only], log: (l) => lines.push(l), errorLog: (l) => lines.push(l) });
  return { code, said: lines.join('\n') };
}

for (const { what, says, damage, stillDamaged } of DAMAGES) {
  describe(`beside a running part, a state file that ${what}`, { timeout: 60_000 }, () => {
    /** A checkout with a running intake in its state file, which is then damaged. */
    const setUp = async (): Promise<{ root: string; intake: number; putRight: () => void }> => {
      const root = checkout();
      expect((await run(runStart, root, 'intake')).code).toBe(0);
      const intake = await waitForCopy(root, 'intake');
      return { root, intake, putRight: damage(root) };
    };
    const refused = (root: string, { code, said }: { code: number | string; said: string }): void => {
      expect(said).toContain(`${stateFilePath(root)} ${says}`);
      expect(said).toContain('Nothing was started and nothing was stopped.');
      expect(said).toMatch(/[Mm]ake sure nothing of this checkout runs, then delete the file\./);
      // reading a file again that was read does not change what is in it
      expect(said.includes('Try again')).toBe(says.includes('cannot be read'));
      expect(code).toBe(1);
      expect(stillDamaged(root)).toBe(true);
    };

    for (const [name, command, part] of [
      ['af start', runStart, 'watcher'],
      ['af up', runUp, 'watcher'],
      ['af restart', runRestart, 'intake'],
    ] as const) {
      it(`${name} ${part} is refused, and once the file is right again af stop ends the part`, async () => {
        const { root, intake, putRight } = await setUp();

        refused(root, await run(command, root, part));

        expect(copiesOf(root, 'watcher')).toEqual([]);
        expect(copiesOf(root, 'intake')).toEqual([intake]);
        expect(isPidAlive(intake)).toBe(true);
        putRight();
        expect((await stop(root)).code).toBe(0);
        expect(isPidAlive(intake)).toBe(false);
      });
    }

    it('af stop does not call it a checkout where nothing runs, and exits 1', async () => {
      const { root, intake } = await setUp();

      const stopped = await stop(root);

      refused(root, stopped);
      expect(stopped.said).not.toContain('No AgentFactory services');
      expect(isPidAlive(intake)).toBe(true);
    });

    it('af status says so and calls no part stopped', async () => {
      const { root } = await setUp();
      const said: string[] = [];
      const json: string[] = [];

      const rows = await runStatus({ rootDir: root, env: {}, log: (l) => said.push(l) });
      await runStatus({ rootDir: root, env: {}, json: true, log: (l) => json.push(l) });

      expect(said.join('\n')).toContain(`${stateFilePath(root)} ${says}`);
      expect(rows.map(({ state, pid }) => ({ state, pid }))).toEqual(rows.map(() => ({ state: 'unknown', pid: null })));
      const report = JSON.parse(json.join('\n')) as { stateError?: string };
      expect(report.stateError).toContain(`${stateFilePath(root)} ${says}`);
      expect(stillDamaged(root)).toBe(true);
    });
  });
}

describe('a state file that is damaged after the first read', { timeout: 60_000 }, () => {
  /**
   * Damages the file at the first look at start times, which comes after the command has read it, and
   * counts how often the file is read from here on.
   */
  const damageLater = (root: string): void => {
    Object.assign(reads, { of: stateFilePath(root), count: 0 });
    during.startTimes = () => {
      during.startTimes = undefined;
      writeFileSync(stateFilePath(root), HALF, 'utf8');
    };
  };
  const recorded = (root: string): Record<string, number> =>
    Object.fromEntries(Object.values(readRuntimeState(root).processes).map(({ name, pid }) => [name, pid]));

  it('af start reads it once before writing the launcher and records every part it starts', async () => {
    const root = checkout();
    damageLater(root);

    expect(await runStart({ rootDir: root, only: ['watcher', 'intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);

    expect(during.startTimes).toBeUndefined();
    expect(readRuntimeState(root).launcher?.background).toBe(true);
    expect(recorded(root)).toEqual({ watcher: await waitForCopy(root, 'watcher'), intake: await waitForCopy(root, 'intake') });
  });

  it('af restart of a part keeps the entry of the other', async () => {
    const root = checkout();
    await run(runStart, root, 'intake');
    damageLater(root);

    expect((await run(runRestart, root, 'watcher')).code).toBe(0);

    expect(reads.count).toBe(1);
    expect(during.startTimes).toBeUndefined();
    expect(recorded(root)).toEqual({ watcher: await waitForCopy(root, 'watcher'), intake: await waitForCopy(root, 'intake') });
  });

  it('af stop of a part keeps the entry of the other', async () => {
    const root = checkout();
    await runStart({ rootDir: root, only: ['watcher', 'intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} });
    const watcher = await waitForCopy(root, 'watcher');
    damageLater(root);

    expect((await stop(root, 'watcher')).code).toBe(0);

    expect(reads.count).toBe(1);
    expect(during.startTimes).toBeUndefined();
    expect(isPidAlive(watcher)).toBe(false);
    expect(recorded(root)).toEqual({ intake: await waitForCopy(root, 'intake') });
  });

  it('af up records its parts, and once it has given the lock back it writes nothing over a damaged file', async () => {
    const root = checkout();
    damageLater(root);
    const up = runUp({ rootDir: root, only: ['watcher', 'intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} });
    const intake = await waitForCopy(root, 'intake');
    const watcher = await waitForCopy(root, 'watcher');
    for (let lock = tryLock(root); ; lock = tryLock(root)) {
      lock?.release();
      if (lock) break;
      await sleep(50);
    }
    expect(reads.count).toBe(1);
    expect(recorded(root)).toEqual({ watcher, intake });
    expect(readRuntimeState(root).launcher?.pid).toBe(process.pid);

    writeFileSync(stateFilePath(root), HALF, 'utf8');
    for (const name of ['watcher', 'intake']) rmSync(join(root, `${name}.config.json`)); // which ends the part

    expect(await up).toBe(1);
    expect([intake, watcher].map(isPidAlive)).toEqual([false, false]);
    expect(readFileSync(stateFilePath(root), 'utf8')).toBe(HALF);
  });
});

it('af status does not call a part crashed that af stop has ended while it still ends the next one', { timeout: 60_000 }, async () => {
  const root = checkout();
  await runStart({ rootDir: root, only: ['watcher', 'intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} });
  await waitForCopy(root, 'watcher');
  await waitForCopy(root, 'intake');
  let endings = 0;
  let seen: string[] = [];
  during.ending = async () => {
    if (++endings < 2) return;
    const rows = await runStatus({ rootDir: root, env: {}, log: () => {} });
    seen = rows.filter(({ name }) => name === 'watcher' || name === 'intake').map(({ state }) => state);
  };

  expect((await stop(root)).code).toBe(0);

  expect(seen.sort()).toEqual(['running', 'stopped']);
});

it('af stop ends every part, also when it cannot write that the first one has ended, and then fails', { timeout: 60_000 }, async () => {
  const root = checkout();
  await runStart({ rootDir: root, only: ['watcher', 'intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} });
  const parts = [await waitForCopy(root, 'watcher'), await waitForCopy(root, 'intake')];
  let failed = false;
  during.ending = async () => {
    if (failed) return;
    failed = true;
    failStateWrites(root);
  };

  await expect(stop(root)).rejects.toThrow('state.json');

  expect(parts.map(isPidAlive)).toEqual([false, false]);
  expect(Object.keys(readRuntimeState(root).processes).sort()).toEqual(['intake', 'watcher']);
});

it('af status still shows a board that answers, without saying who started it', async () => {
  const board = createServer((_req, res) => res.end(JSON.stringify({ ok: true })));
  await new Promise<void>((done) => board.listen(0, '127.0.0.1', done));
  try {
    const root = checkout((board.address() as AddressInfo).port);
    mkdirSync(stateFilePath(root), { recursive: true });

    const web = (await runStatus({ rootDir: root, env: {}, log: () => {} })).find((row) => row.name === 'web');

    expect(web?.state).toBe('unknown');
    expect(web?.detail).toContain('healthy');
    expect(web?.detail).not.toContain('started outside af');
  } finally {
    board.close();
  }
});

describe('what counts as a state file', () => {
  const entry: ManagedProcessState = { name: 'intake', pid: 4242, mode: 'dist', startedAt: '2020-01-01T00:00:00.000Z', logFile: 'intake.log' };
  const put = (root: string, text: string): void => {
    mkdirSync(join(root, '.agentfactory'), { recursive: true });
    writeFileSync(stateFilePath(root), text, 'utf8');
  };

  it('no file is an empty state, and a file that af wrote reads back', () => {
    const root = checkout();
    const state = readRuntimeState(root);
    expect(state).toEqual({ version: 1, processes: {} });
    setProcessState(root, state, entry);
    setLauncher(root, state, { name: 'af up', pid: 4243, startedAt: entry.startedAt });
    expect(readRuntimeState(root)).toEqual({ version: 1, launcher: { name: 'af up', pid: 4243, startedAt: entry.startedAt }, processes: { intake: entry } });
    removeEntry(root, state, entry);
    removeEntry(root, state, state.launcher!);
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
  });

  for (const [what, text, says] of [
    ['an empty file', '', 'is not a state file of af: '],
    ['null', 'null', 'is not a state file of af: it holds no JSON object.'],
    ['a list', '[]', 'is not a state file of af: it holds no JSON object.'],
    ['no version', JSON.stringify({ processes: {} }), 'is not a state file of af: it holds no "version".'],
    ['another version', JSON.stringify({ version: 2, parts: [] }), 'has version 2, which this af does not know.'],
    ['no parts', JSON.stringify({ version: 1 }), 'is not a state file of af: it holds no "processes" object.'],
    ['a list of parts', JSON.stringify({ version: 1, processes: [entry] }), 'is not a state file of af: it holds no "processes" object.'],
  ] as const) {
    it(`${what} is not taken for an empty state`, () => {
      const root = checkout();
      put(root, text);
      expect(() => readRuntimeState(root)).toThrow(`The state file ${stateFilePath(root)} ${says}`);
    });
  }

  it('an entry without a usable process id does not keep af stop from ending another part', { timeout: 60_000 }, async () => {
    const root = checkout();
    await run(runStart, root, 'intake');
    const intake = await waitForCopy(root, 'intake');
    const state = readRuntimeState(root);
    put(root, JSON.stringify({ ...state, processes: { ...state.processes, watcher: { ...entry, name: 'watcher', pid: 'x' } } }));

    expect((await stop(root, 'intake')).code).toBe(0);

    expect(isPidAlive(intake)).toBe(false);
  });
});
