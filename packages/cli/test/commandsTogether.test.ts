import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runRestart, runStart, runStatus, runStop, runUp } from '../src/commands/lifecycle.js';
import { tryLock } from '../src/lock.js';
import { sleep } from '../src/runtime.js';
import { isPidAlive, readRuntimeState } from '../src/state.js';
import { checkout, cleanUp, copiesOf, failStateWrites, run, startOf, stillRuns, stranger, waitForCopy, writeState, type Outcome } from './checkout.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

afterEach(cleanUp);

/** Runs a command to its end in a process of its own, as a person in another terminal does. */
function inOwnProcess(command: 'runStart' | 'runRestart' | 'runUp', root: string): Promise<Outcome> {
  const lifecycle = pathToFileURL(resolve(REPO_ROOT, 'packages/cli/src/commands/lifecycle.ts')).href;
  const script = `const { ${command} } = await import(${JSON.stringify(lifecycle)});
process.exit(await ${command}({ rootDir: ${JSON.stringify(root)}, only: ['intake'], noBuild: true, env: {}, errorLog: console.log }));`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (chunk) => (said += String(chunk)));
  return new Promise((done) => child.on('close', (code) => done({ code: code ?? -1, said })));
}

function isFree(root: string): boolean {
  const lock = tryLock(root);
  lock?.release();
  return lock !== null;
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
    const intakePid = await waitForCopy(root, 'intake');
    expect(copiesOf(root, 'intake')).toEqual([intakePid]);
    expect(isPidAlive(intakePid)).toBe(true);
  });

  it('af restart intake is refused while an af up still waits for its board, which then starts the only intake', async () => {
    const root = checkout(await freePort());
    const readyGate = join(root, 'web.ready');
    writeFileSync(
      join(root, 'packages/web/server/dist/index.js'),
      `import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
createServer((_req, res) => {
  const ok = existsSync(${JSON.stringify(readyGate)});
  res.statusCode = ok ? 200 : 503;
  res.end(JSON.stringify({ ok }));
}).listen(Number(process.env.PORT), '127.0.0.1');
setInterval(() => { if (!existsSync(join(process.cwd(), 'web.config.json'))) process.exit(); }, 100);
`,
      'utf8',
    );
    void run(runUp, root);
    while (!readRuntimeState(root).processes['web']) await new Promise((r) => setTimeout(r, 20));

    const { code, said } = await inOwnProcess('runRestart', root);

    expect(code).toBe(1);
    expect(said).toContain('Another af command is at work in this checkout');
    expect(said).toContain('Nothing was done. Try again when it has finished, or press Ctrl+C there.');
    expect(copiesOf(root, 'intake')).toEqual([]);
    writeFileSync(readyGate, 'ready\n', 'utf8');
    await waitForCopy(root, 'intake');
    const deadline = Date.now() + 10_000;
    while (!isFree(root)) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for checkout lock release');
      await sleep(20);
    }
    await sleep(450);
    expect(copiesOf(root, 'intake')).toHaveLength(1);
  });

  it('af stop does nothing while another command holds the lock, and af status still answers', async () => {
    const root = checkout();
    await run(runStart, root, 'intake');
    const intakePid = await waitForCopy(root, 'intake');
    const lock = tryLock(root);

    const said: string[] = [];
    const code = await runStop({ rootDir: root, log: (l) => said.push(l), errorLog: (l) => said.push(l) });
    const rows = await runStatus({ rootDir: root, env: {}, log: () => {} });
    lock?.release();

    expect(code).toBe(1);
    expect(said.join('\n')).toContain('Another af command is at work');
    expect(isPidAlive(intakePid)).toBe(true);
    expect(rows.find((r) => r.name === 'intake')?.state).toBe('running');
  });

  it('af stop waits when the checkout lock is held briefly and stops the part once it is free', async () => {
    const root = checkout();
    expect((await run(runStart, root, 'intake')).code).toBe(0);
    const intake = await waitForCopy(root, 'intake');
    expect(isPidAlive(intake)).toBe(true);
    const lock = tryLock(root);
    expect(lock).not.toBeNull();
    let released = false;
    const releaseLock = (): void => {
      if (released) return;
      released = true;
      lock?.release();
    };
    const timer = setTimeout(releaseLock, 400);
    try {
      const said: string[] = [];
      const code = await runStop({ rootDir: root, log: (l) => said.push(l), errorLog: (l) => said.push(l) });

      expect(code).toBe(0);
      expect(isPidAlive(intake)).toBe(false);
      expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
    } finally {
      clearTimeout(timer);
      releaseLock();
    }
  });

  it('two af start that both meet a busy lock at first still start one intake between them', async () => {
    const root = checkout();
    tryLock(root)?.release();
    const reader = new DatabaseSync(join(root, '.agentfactory/lock.db'));
    reader.exec('BEGIN');
    reader.prepare('SELECT 1 FROM sqlite_master').all();
    let released = false;
    const releaseReader = (): void => {
      if (released) return;
      released = true;
      reader.exec('COMMIT');
      reader.close();
    };
    const timer = setTimeout(releaseReader, 250);
    try {
      const both = await Promise.all([run(runStart, root, 'intake'), run(runStart, root, 'intake')]);

      expect(both.map(({ code }) => code).sort()).toEqual([0, 1]);
      expect(both.find(({ code }) => code === 1)?.said).toMatch(/Another af command is at work|Already running in/);
      const intakePid = await waitForCopy(root, 'intake');
      expect(copiesOf(root, 'intake')).toEqual([intakePid]);
      expect(isPidAlive(intakePid)).toBe(true);
    } finally {
      clearTimeout(timer);
      releaseReader();
    }
  });

  it('foreground af up also waits when the checkout lock is held briefly and starts once it is free', async () => {
    const root = checkout();
    const lock = tryLock(root);
    expect(lock).not.toBeNull();
    let released = false;
    const releaseLock = (): void => {
      if (released) return;
      released = true;
      lock?.release();
    };
    const timer = setTimeout(releaseLock, 300);
    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const intake = await waitForCopy(root, 'intake');
      expect(isPidAlive(intake)).toBe(true);
    } finally {
      clearTimeout(timer);
      releaseLock();
      abort.abort();
      expect(await up).toBe(0);
    }
  });
});

describe('beside a running af up', { timeout: 60_000 }, () => {
  it('af restart starts a part that does not run, and af stop ends the parts, after which af up ends by itself', async () => {
    const root = checkout();
    const up = inOwnProcess('runUp', root);
    const intake = await waitForCopy(root, 'intake');
    while (!isFree(root)) await sleep(50); // af up holds the lock until its parts are recorded
    const launcher = readRuntimeState(root).launcher!.pid;

    expect((await run(runRestart, root, 'watcher')).code).toBe(0);
    const watcher = await waitForCopy(root, 'watcher');
    expect(isPidAlive(intake)).toBe(true);

    expect(launcher).not.toBe(process.pid);

    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);

    expect((await up).code).toBe(0);
    expect([launcher, intake, watcher].map(isPidAlive)).toEqual([false, false, false]);
    expect(readRuntimeState(root)).toEqual({ version: 1, processes: {} });
  });

  it('af restart of the part af up started replaces it under the same af up, which stays alive until af stop', async () => {
    const root = checkout();
    const up = inOwnProcess('runUp', root);
    const first = await waitForCopy(root, 'intake');
    while (!isFree(root)) await sleep(50);
    const launcher = readRuntimeState(root).launcher!.pid;

    expect((await run(runRestart, root, 'intake')).code).toBe(0);

    const second = await waitForCopy(root, 'intake', 2);
    expect([first, second, launcher].map(isPidAlive)).toEqual([false, true, true]);
    expect(readRuntimeState(root).processes['intake']?.pid).toBe(second);

    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
    expect((await up).code).toBe(0);
    expect([launcher, second].map(isPidAlive)).toEqual([false, false]);
  });

  it('the lock is free again when af up could not write that a part has ended', async () => {
    const root = checkout();
    const up = run(runUp, root, 'intake');
    await waitForCopy(root, 'intake');
    while (!isFree(root)) await sleep(50);
    failStateWrites(root);

    rmSync(join(root, 'intake.config.json')); // the part ends by itself

    expect((await up).code).toBe(0);
    expect(isFree(root)).toBe(true);
  });

  it('af stop does not end an af up that stays, names it and exits 1', async () => {
    const root = checkout();
    const standIn = stranger();
    writeState(root, { launcher: { name: 'af up', pid: standIn.pid, startedAt: new Date().toISOString(), osStart: startOf(standIn.pid) } });

    const said: string[] = [];
    const code = await runStop({ rootDir: root, log: () => {}, errorLog: (l) => said.push(l) });

    expect(code).toBe(1);
    expect(said.join('\n')).toContain(`af up still runs (PID ${standIn.pid}`);
    expect(await stillRuns(standIn)).toBe(true);
    expect(readRuntimeState(root).launcher?.pid).toBe(standIn.pid);
  });
});
