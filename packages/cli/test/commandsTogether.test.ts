import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runRestart, runStart, runStatus, runStop, runUp } from '../src/commands/lifecycle.js';
import { tryLock } from '../src/lock.js';
import { readStartTimes } from '../src/processStart.js';
import { isPidAlive, readRuntimeState } from '../src/state.js';
import { checkout, cleanUp, copiesOf, run, stillRuns, stranger, waitForCopy, writeState, type Outcome } from './checkout.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

afterEach(cleanUp);

/** Runs a command to its end in a process of its own, as a person in another terminal does. */
function inOwnProcess(command: 'runStart' | 'runRestart', root: string): Promise<Outcome> {
  const lifecycle = pathToFileURL(resolve(REPO_ROOT, 'packages/cli/src/commands/lifecycle.ts')).href;
  const script = `const { ${command} } = await import(${JSON.stringify(lifecycle)});
process.exit(await ${command}({ rootDir: ${JSON.stringify(root)}, only: ['intake'], noBuild: true, env: {}, errorLog: console.log }));`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (chunk) => (said += String(chunk)));
  return new Promise((done) => child.on('close', (code) => done({ code: code ?? -1, said })));
}

function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

describe('two commands at the same moment', { timeout: 60_000 }, () => {
  it('two af start in processes of their own start one intake between them', async () => {
    const root = checkout();

    const both = await Promise.all([inOwnProcess('runStart', root), inOwnProcess('runStart', root)]);

    expect(both.map(({ code }) => code).sort()).toEqual([0, 1]);
    // the second either met the first at work or came after it
    expect(both.find(({ code }) => code === 1)?.said).toMatch(/Another af command is at work|Already running in/);
    expect(copiesOf(root, 'intake')).toHaveLength(1);
    expect(isPidAlive(copiesOf(root, 'intake')[0]!)).toBe(true);
  });

  it('af restart intake is refused while an af up still waits for its board, which then starts the only intake', async () => {
    const root = checkout(await freePort());
    void run(runUp, root);
    while (!readRuntimeState(root).processes['web']) await new Promise((r) => setTimeout(r, 20));

    const { code, said } = await inOwnProcess('runRestart', root);

    expect(code).toBe(1);
    expect(said).toContain('Another af command is at work in this checkout');
    expect(said).toContain('Nothing was done. Try again when it has finished, or press Ctrl+C there.');
    expect(copiesOf(root, 'intake')).toEqual([]);
    await waitForCopy(root, 'intake');
    await new Promise((r) => setTimeout(r, 1000));
    expect(copiesOf(root, 'intake')).toHaveLength(1);
  });

  it('af stop does nothing while another command holds the lock, and af status still answers', async () => {
    const root = checkout();
    await run(runStart, root, 'intake');
    const lock = tryLock(root);

    const said: string[] = [];
    const code = await runStop({ rootDir: root, log: (l) => said.push(l), errorLog: (l) => said.push(l) });
    const rows = await runStatus({ rootDir: root, env: {}, log: () => {} });
    lock?.release();

    expect(code).toBe(1);
    expect(said.join('\n')).toContain('Another af command is at work');
    expect(isPidAlive(copiesOf(root, 'intake')[0]!)).toBe(true);
    expect(rows.find((r) => r.name === 'intake')?.state).toBe('running');
  });
});

describe('beside a running af up', { timeout: 60_000 }, () => {
  it('af restart starts a part that does not run, and af stop ends the parts, after which af up ends by itself', async () => {
    const root = checkout();
    const up = run(runUp, root, 'intake');
    const intake = await waitForCopy(root, 'intake');

    expect((await run(runRestart, root, 'watcher')).code).toBe(0);
    const watcher = await waitForCopy(root, 'watcher');
    expect(isPidAlive(intake)).toBe(true);

    await runStop({ rootDir: root, log: () => {}, errorLog: () => {} });

    expect((await up).code).toBe(0);
    expect([intake, watcher].map(isPidAlive)).toEqual([false, false]);
    expect(readRuntimeState(root).processes).toEqual({});
  });

  it('af restart of the part af up started replaces it, and the entry of the new one stays when af up ends', async () => {
    const root = checkout();
    const up = run(runUp, root, 'intake');
    const first = await waitForCopy(root, 'intake');

    expect((await run(runRestart, root)).code).toBe(0);

    const second = await waitForCopy(root, 'intake', 2);
    expect((await up).code).toBe(0);
    expect([first, second].map(isPidAlive)).toEqual([false, true]);
    expect(readRuntimeState(root).processes['intake']?.pid).toBe(second);
  });

  it('af stop does not end an af up that stays, names it and exits 1', async () => {
    const root = checkout();
    const standIn = stranger();
    writeState(root, { launcher: { name: 'af up', pid: standIn.pid, startedAt: new Date().toISOString(), osStart: readStartTimes([standIn.pid]).get(standIn.pid) } });

    const said: string[] = [];
    const code = await runStop({ rootDir: root, log: () => {}, errorLog: (l) => said.push(l) });

    expect(code).toBe(1);
    expect(said.join('\n')).toContain(`af up still runs (PID ${standIn.pid}`);
    expect(await stillRuns(standIn)).toBe(true);
    expect(readRuntimeState(root).launcher?.pid).toBe(standIn.pid);
  });
});
