import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pipePrefixed, runLogs, runRestart, runStart, runStop, runUp } from '../src/commands/lifecycle.js';
import { servicePrefix } from '../src/format.js';
import { readStartTimes } from '../src/processStart.js';
import { sleep, terminatePid } from '../src/runtime.js';
import { isPidAlive, judge, readRuntimeState, serviceLogPath } from '../src/state.js';
import type { RecordedProcess } from '../src/types.js';
import { checkout, cleanUp, waitForCopy } from './checkout.js';

const mocks = vi.hoisted(() => ({
  terminate: undefined as ((args: Parameters<typeof import('../src/runtime.js').terminatePid>, real: typeof import('../src/runtime.js').terminatePid) => Promise<boolean>) | undefined,
  readStartTimes: undefined as ((pids: readonly number[], real: typeof import('../src/processStart.js').readStartTimes) => Map<number, string | null>) | undefined,
  createWriteStream: undefined as ((args: Parameters<typeof import('node:fs').createWriteStream>, real: typeof import('node:fs').createWriteStream) => WriteStream) | undefined,
}));

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  const wrapped = (...args: Parameters<typeof real.createWriteStream>): WriteStream =>
    mocks.createWriteStream ? mocks.createWriteStream(args, real.createWriteStream) : real.createWriteStream(...args);
  return { ...real, createWriteStream: wrapped, default: { ...real, createWriteStream: wrapped } };
});

vi.mock('../src/runtime.js', async (original) => {
  const real = await original<typeof import('../src/runtime.js')>();
  return {
    ...real,
    terminatePid: (...args: Parameters<typeof real.terminatePid>) =>
      mocks.terminate ? mocks.terminate(args, real.terminatePid) : real.terminatePid(...args),
  };
});

vi.mock('../src/processStart.js', async (original) => {
  const real = await original<typeof import('../src/processStart.js')>();
  return {
    ...real,
    readStartTimes: (pids: readonly number[]) =>
      mocks.readStartTimes ? mocks.readStartTimes(pids, real.readStartTimes) : real.readStartTimes(pids),
  };
});

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const ISO_LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) (.*)$/;

const temps: string[] = [];
const extraProcs: RecordedProcess[] = [];
const activeRoots: string[] = [];

afterEach(async () => {
  mocks.terminate = undefined;
  mocks.readStartTimes = undefined;
  mocks.createWriteStream = undefined;
  for (const root of activeRoots.splice(0)) {
    await runStop({ rootDir: root, log: () => {}, errorLog: () => {} }).catch(() => {});
  }
  for (const proc of extraProcs.splice(0)) {
    if (judge([proc])[0]?.verdict === 'ours') {
      await terminatePid(proc.pid, 4000, () => judge([proc])[0]?.verdict === 'ours');
    }
  }
  await cleanUp();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 30_000);

async function trackDescendant(pidFile: string): Promise<number> {
  const raw = await waitForFileContent(pidFile, (t) => /^\d+$/.test(t.trim()));
  const pid = Number(raw.trim());
  if (pid > 0) {
    const osStart = readStartTimes([pid]).get(pid);
    if (osStart) extraProcs.push({ pid, startedAt: new Date().toISOString(), osStart });
  }
  return pid;
}

function writePart(root: string, name: 'intake' | 'watcher', script: string): void {
  writeFileSync(join(root, `packages/${name}/dist/index.js`), script, 'utf8');
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

async function waitForFileContent(file: string, match: (text: string) => boolean, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8');
      if (match(text)) return text;
    }
    await sleep(50);
  }
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

function finishStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  return new Promise((done) => {
    stream.once('close', () => done());
    stream.end();
  });
}

function pipeHolderCode(descendantPidFile: string, onReady: string): string {
  return `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const helper = spawn(process.execPath, ['-e', ${JSON.stringify(`const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: tmpdir(), detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
writeFileSync(${JSON.stringify(descendantPidFile)}, String(gc.pid), 'utf8');
gc.unref();`)}], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
helper.on('exit', () => {
  ${onReady}
});`;
}

describe('pipePrefixed unit behavior', () => {
  it('timestamps every line including blank lines and multiple lines in one chunk, without adding time to terminal output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-log-unit-'));
    temps.push(dir);
    const logPath = join(dir, 'intake.log');
    const logStream = createWriteStream(logPath, { flags: 'a' });
    const stream = new PassThrough();
    const terminal: string[] = [];
    const ts = Date.parse('2026-01-01T12:00:00.000Z');

    const handle = pipePrefixed(stream, 'intake', logStream, (l) => terminal.push(stripAnsi(l)), () => ts);
    stream.write('alpha\n\nbeta\r\n');
    stream.end();
    await handle.done;
    await finishStream(logStream);

    const fileLines = readFileSync(logPath, 'utf8').split('\n');
    expect(fileLines).toEqual([
      '2026-01-01T12:00:00.000Z alpha',
      '2026-01-01T12:00:00.000Z ',
      '2026-01-01T12:00:00.000Z beta',
      '',
    ]);
    const prefix = stripAnsi(servicePrefix('intake'));
    expect(terminal).toEqual([`${prefix} alpha`, `${prefix} `, `${prefix} beta`]);
  });

  it('gives a split line one timestamp from its first piece and keeps split multi-byte UTF-8 characters intact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-log-split-'));
    temps.push(dir);
    const logPath = join(dir, 'intake.log');
    const logStream = createWriteStream(logPath, { flags: 'a' });
    const stream = new PassThrough();
    let nowMs = Date.parse('2026-01-01T12:00:00.000Z');

    const handle = pipePrefixed(stream, 'intake', logStream, undefined, () => nowMs);

    // Split plain ASCII line across two chunks at different times
    stream.write('first ');
    nowMs += 5_000;
    stream.write('second\n');

    // Split multi-byte UTF-8 characters ('é' = C3 A9, '€' = E2 82 AC) across chunks
    nowMs = Date.parse('2026-01-01T12:01:00.000Z');
    stream.write(Buffer.from([0xc3])); // first byte of 'é'
    nowMs += 2_000;
    stream.write(Buffer.from([0xa9, 0x20, 0xe2, 0x82])); // second byte of 'é' + ' ' + first 2 bytes of '€'
    nowMs += 2_000;
    stream.write(Buffer.from([0xac, 0x0a])); // last byte of '€' + '\n'

    // Trailing line without newline
    nowMs = Date.parse('2026-01-01T12:02:00.000Z');
    stream.write('no-newline');
    nowMs += 3_000;
    stream.end();

    await handle.done;
    await finishStream(logStream);

    const fileLines = readFileSync(logPath, 'utf8').split('\n');
    expect(fileLines).toEqual([
      '2026-01-01T12:00:00.000Z first second',
      '2026-01-01T12:01:00.000Z é €',
      '2026-01-01T12:02:00.000Z no-newline',
      '',
    ]);
  });

  it('buffers stdout and stderr separately so partial lines never mix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-log-sep-'));
    temps.push(dir);
    const logPath = join(dir, 'intake.log');
    const logStream = createWriteStream(logPath, { flags: 'a' });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let nowMs = Date.parse('2026-01-01T12:00:00.000Z');

    const outHandle = pipePrefixed(stdout, 'intake', logStream, undefined, () => nowMs);
    const errHandle = pipePrefixed(stderr, 'intake', logStream, undefined, () => nowMs);

    // Partial stdout interrupted by stderr
    stdout.write('out-part-1 ');
    nowMs += 1_000;
    stderr.write('err-whole\n');
    nowMs += 1_000;
    stdout.write('out-part-2\n');

    // Partial stderr interrupted by stdout
    nowMs += 1_000;
    stderr.write('err-part-1 ');
    nowMs += 1_000;
    stdout.write('out-whole\n');
    nowMs += 1_000;
    stderr.write('err-part-2\n');

    stdout.end();
    stderr.end();
    await Promise.all([outHandle.done, errHandle.done]);
    await finishStream(logStream);

    const fileLines = readFileSync(logPath, 'utf8').split('\n');
    expect(fileLines).toEqual([
      '2026-01-01T12:00:01.000Z err-whole',
      '2026-01-01T12:00:00.000Z out-part-1 out-part-2',
      '2026-01-01T12:00:04.000Z out-whole',
      '2026-01-01T12:00:03.000Z err-part-1 err-part-2',
      '',
    ]);
  });
});

describe('service log files end-to-end', { timeout: 45_000 }, () => {
  it('timestamps stdout, stderr, blank lines and last line on self-exit while keeping foreground terminal output unchanged', async () => {
    const root = checkout();
    writePart(
      root,
      'intake',
      `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
process.stdout.write('hello stdout\\n\\nmulti1\\nmulti2\\n');
process.stderr.write('hello stderr\\n');
process.stdout.write('trailing-self-exit');
process.exit(0);
`,
    );

    const termOut: string[] = [];
    const termErr: string[] = [];
    const abort = new AbortController();
    const up = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      signal: abort.signal,
      log: (l) => termOut.push(stripAnsi(l)),
      errorLog: (l) => termErr.push(stripAnsi(l)),
    });

    const logPath = serviceLogPath(root, 'intake');
    const content = await waitForFileContent(logPath, (t) => t.includes('trailing-self-exit'));
    abort.abort();
    await up;

    const lines = content.split('\n').filter((l) => l.length > 0 && !l.startsWith('--- started '));
    expect(lines.length).toBeGreaterThanOrEqual(6);
    const parsed = lines.slice(0, 6).map((l) => {
      const m = ISO_LINE.exec(l);
      expect(m, `expected ISO timestamp prefix on line: ${JSON.stringify(l)}`).not.toBeNull();
      return m![2];
    });
    expect(parsed).toEqual(
      expect.arrayContaining(['hello stdout', '', 'multi1', 'multi2', 'hello stderr', 'trailing-self-exit']),
    );

    // AC5: foreground terminal shows service prefix + text without timestamp
    const prefix = stripAnsi(servicePrefix('intake'));
    expect(termOut).toContain(`${prefix} hello stdout`);
    expect(termOut).toContain(`${prefix} multi1`);
    expect(termErr).toContain(`${prefix} hello stderr`);
    expect(termOut.some((l) => /\[intake\s*\] \d{4}-\d{2}-\d{2}T/.test(l))).toBe(false);
    expect(termErr.some((l) => /\[intake\s*\] \d{4}-\d{2}-\d{2}T/.test(l))).toBe(false);
  });

  it('writes the trailing line without newline on abort (Ctrl+C) before runUp resolves', async () => {
    const root = checkout();
    writePart(
      root,
      'intake',
      `import { appendFileSync } from 'node:fs';
process.stdout.write('before-abort-no-nl');
appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
setInterval(() => {}, 1000);
`,
    );

    const abort = new AbortController();
    const up = runUp({
      rootDir: root,
      only: ['intake'],
      noBuild: true,
      env: {},
      signal: abort.signal,
      log: () => {},
      errorLog: () => {},
    });

    await waitForCopy(root, 'intake');
    await sleep(150);
    abort.abort();
    await up;

    const content = readFileSync(serviceLogPath(root, 'intake'), 'utf8');
    const matching = content.split('\n').filter((l) => ISO_LINE.test(l) && l.endsWith(' before-abort-no-nl'));
    expect(matching).toHaveLength(1);
  });

  it('timestamps lines in background mode and flushes trailing line on stop and restart', async () => {
    const root = checkout();
    activeRoots.push(root);
    writePart(
      root,
      'intake',
      `import { appendFileSync } from 'node:fs';
process.stdout.write('bg-line\\n');
process.stdout.write('bg-trailing');
appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
setInterval(() => {}, 1000);
`,
    );

    expect(await runStart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    await waitForCopy(root, 'intake', 1);
    await sleep(150);

    // Restart should flush the first run's trailing line before starting the second run
    expect(await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    await waitForCopy(root, 'intake', 2);
    await sleep(150);

    // Stop should flush the second run's trailing line
    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);

    const content = readFileSync(serviceLogPath(root, 'intake'), 'utf8');
    const rawLines = content.split('\n');
    const headerIndices = rawLines.map((l, i) => (l.startsWith('--- started ') ? i : -1)).filter((i) => i >= 0);
    expect(headerIndices.length).toBe(2);

    const firstRun = rawLines.slice(headerIndices[0]! + 1, headerIndices[1]!);
    const secondRun = rawLines.slice(headerIndices[1]! + 1);
    expect(firstRun.some((l) => ISO_LINE.test(l) && l.endsWith(' bg-line'))).toBe(true);
    expect(firstRun.some((l) => ISO_LINE.test(l) && l.endsWith(' bg-trailing'))).toBe(true);
    expect(secondRun.some((l) => ISO_LINE.test(l) && l.endsWith(' bg-line'))).toBe(true);
    expect(secondRun.some((l) => ISO_LINE.test(l) && l.endsWith(' bg-trailing'))).toBe(true);
  });

  it('does not hang stop or restart when a descendant keeps the output pipe open', async () => {
    const root = checkout();
    activeRoots.push(root);
    const descendantPidFile = join(root, 'descendant.pid');
    writePart(
      root,
      'intake',
      `import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
  detached: true,
  stdio: ['ignore', 'inherit', 'inherit'],
  windowsHide: true,
});
writeFileSync(${JSON.stringify(descendantPidFile)}, String(child.pid), 'utf8');
child.unref();
process.stdout.write('before-descendant-stop');
appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
setInterval(() => {}, 1000);
`,
    );

    expect(await runStart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    await waitForCopy(root, 'intake', 1);
    await trackDescendant(descendantPidFile);
    await sleep(200);
    rmSync(descendantPidFile, { force: true });

    const restartStart = Date.now();
    expect(await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    const restartElapsed = Date.now() - restartStart;
    expect(restartElapsed).toBeLessThan(8_000);

    await waitForCopy(root, 'intake', 2);
    await trackDescendant(descendantPidFile);
    await sleep(200);

    const stopStart = Date.now();
    expect(await runStop({ rootDir: root, log: () => {}, errorLog: () => {} })).toBe(0);
    const stopElapsed = Date.now() - stopStart;
    expect(stopElapsed).toBeLessThan(8_000);

    const content = readFileSync(serviceLogPath(root, 'intake'), 'utf8');
    const trailingMatches = content.split('\n').filter((l) => ISO_LINE.test(l) && l.endsWith(' before-descendant-stop'));
    expect(trailingMatches.length).toBeGreaterThanOrEqual(2);
  });

  it('shows complete timestamped lines in af logs, af logs -f, and the tail after a failed restart', async () => {
    const root = checkout();
    activeRoots.push(root);
    writePart(
      root,
      'intake',
      `import { appendFileSync } from 'node:fs';
process.stdout.write('initial-log-line\\n');
appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
setInterval(() => {}, 1000);
`,
    );

    expect(await runStart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    await waitForCopy(root, 'intake', 1);
    await waitForFileContent(serviceLogPath(root, 'intake'), (t) => t.includes('initial-log-line'));

    // af logs (non-follow)
    const shown: string[] = [];
    expect(await runLogs({ rootDir: root, service: 'intake', lines: 20, log: (l) => shown.push(stripAnsi(l)) })).toBe(0);
    expect(shown.some((l) => ISO_LINE.test(l) && l.endsWith(' initial-log-line'))).toBe(true);

    // af logs -f (in a child process so we can terminate it cleanly)
    const lifecycleUrl = pathToFileURL(resolve(REPO_ROOT, 'packages/cli/src/commands/lifecycle.ts')).href;
    const followScript = `const { runLogs } = await import(${JSON.stringify(lifecycleUrl)});
await runLogs({ rootDir: ${JSON.stringify(root)}, service: 'intake', lines: 10, follow: true, log: console.log });`;
    const follower = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', followScript], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let followOut = '';
    follower.stdout.on('data', (c) => (followOut += String(c)));

    const restartErrors: string[] = [];
    try {
      // Wait for follower to print the initial line, then trigger a failed restart that writes a fatal line
      const followReadyDeadline = Date.now() + 10_000;
      while (Date.now() < followReadyDeadline && !followOut.includes('initial-log-line')) await sleep(50);

      // Replace intake script with one that prints a fatal error and exits immediately
      writePart(
        root,
        'intake',
        `process.stderr.write('fatal-restart-boom\\n');
process.exit(1);
`,
      );
      const restartCode = await runRestart({
        rootDir: root,
        only: ['intake'],
        noBuild: true,
        env: {},
        log: () => {},
        errorLog: (l) => restartErrors.push(stripAnsi(l)),
      });
      expect(restartCode).toBe(1);

      // Wait for follower to see the new line
      const followNewDeadline = Date.now() + 5_000;
      while (Date.now() < followNewDeadline && !followOut.includes('fatal-restart-boom')) await sleep(50);
    } finally {
      follower.kill();
    }

    const followLines = stripAnsi(followOut).split(/\r?\n/);
    expect(followLines.some((l) => ISO_LINE.test(l) && l.endsWith(' initial-log-line'))).toBe(true);
    expect(followLines.some((l) => ISO_LINE.test(l) && l.endsWith(' fatal-restart-boom'))).toBe(true);

    // Failed restart tail contains the timestamped fatal line
    const tailLines = restartErrors.join('\n').split(/\r?\n/).map((l) => l.trim());
    expect(tailLines.some((l) => ISO_LINE.test(l) && l.endsWith(' fatal-restart-boom'))).toBe(true);
  });

  it('waits (bounded) for the last log line on a named stop while another service runs, and starts a replacement only after that log ends', async () => {
    const root = checkout();
    activeRoots.push(root);
    const descendantPidFile = join(root, 'named-stop-desc.pid');
    const readyFlag = join(root, 'named-stop-ready.flag');
    writePart(
      root,
      'intake',
      `import { appendFileSync } from 'node:fs';
${pipeHolderCode(
  descendantPidFile,
  `process.stdout.write('before-named-stop-no-nl');
  appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
  writeFileSync(${JSON.stringify(readyFlag)}, '1', 'utf8');`,
)}
setInterval(() => {}, 1000);
`,
    );

    expect(await runStart({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    await waitForCopy(root, 'intake', 1);
    const watcherPid = await waitForCopy(root, 'watcher', 1);
    await waitForFileContent(readyFlag, (t) => t === '1');
    await trackDescendant(descendantPidFile);
    await sleep(150);
    rmSync(descendantPidFile, { force: true });
    rmSync(readyFlag, { force: true });

    // Named stop while watcher keeps running: must wait (bounded) until the last line is in the log
    const stopStart = Date.now();
    expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: () => {} })).toBe(0);
    expect(Date.now() - stopStart).toBeLessThan(8_000);
    expect(isPidAlive(watcherPid)).toBe(true);

    const afterStop = readFileSync(serviceLogPath(root, 'intake'), 'utf8');
    expect(afterStop.split('\n').some((l) => ISO_LINE.test(l) && l.endsWith(' before-named-stop-no-nl'))).toBe(true);

    // Immediate replacement after named stop: new started header comes AFTER the old run's last line
    expect(await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    await waitForCopy(root, 'intake', 2);
    await waitForFileContent(readyFlag, (t) => t === '1');
    await trackDescendant(descendantPidFile);

    const afterReplace = readFileSync(serviceLogPath(root, 'intake'), 'utf8').split('\n');
    const headers = afterReplace.map((l, i) => (l.startsWith('--- started ') ? i : -1)).filter((i) => i >= 0);
    expect(headers).toHaveLength(2);
    const run1Lines = afterReplace.slice(headers[0]! + 1, headers[1]!);
    expect(run1Lines.some((l) => ISO_LINE.test(l) && l.endsWith(' before-named-stop-no-nl'))).toBe(true);
  });

  it('waits for a draining log before starting a replacement right after a service exits on its own', async () => {
    const root = checkout();
    const descendantPidFile = join(root, 'crash-replace-desc.pid');
    const readyFlag = join(root, 'crash-replace-ready.flag');
    const crashFlag = join(root, 'crash-replace.flag');
    writePart(
      root,
      'intake',
      `import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
${pipeHolderCode(
  descendantPidFile,
  `process.stdout.write('before-crash-replace-no-nl');
  appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
  writeFileSync(${JSON.stringify(readyFlag)}, '1', 'utf8');`,
)}
setInterval(() => {
  if (existsSync(${JSON.stringify(crashFlag)})) {
    try { unlinkSync(${JSON.stringify(crashFlag)}); } catch {}
    process.exit(1);
  }
}, 20);
`,
    );

    const abort = new AbortController();
    const clock = { now: () => Date.now(), pollMs: 20 };
    const up = runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const intake1Pid = await waitForCopy(root, 'intake', 1);
      await waitForCopy(root, 'watcher', 1);
      await waitForFileContent(readyFlag, (t) => t === '1');
      await trackDescendant(descendantPidFile);
      const readyDeadline = Date.now() + 10_000;
      while (Date.now() < readyDeadline && !readRuntimeState(root).processes['intake']?.osStart) await sleep(20);
      await sleep(150);
      rmSync(descendantPidFile, { force: true });
      rmSync(readyFlag, { force: true });

      // Replace intake script for copy 2 with a simple script so it starts cleanly
      writePart(
        root,
        'intake',
        `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
setInterval(() => {}, 1000);
`,
      );

      // Crash intake1 (grandchild still holds stdout open for 500ms!), then immediately trigger a replacement
      // while the prior log is still draining (caching known start times avoids Windows WMI latency masking the race).
      const cachedStarts = new Map<number, string>();
      const curState = readRuntimeState(root);
      if (curState.launcher?.osStart) cachedStarts.set(curState.launcher.pid, curState.launcher.osStart);
      if (curState.processes['watcher']?.osStart) cachedStarts.set(curState.processes['watcher'].pid, curState.processes['watcher'].osStart);
      const fastStart = curState.launcher?.osStart ?? new Date().toISOString();
      mocks.readStartTimes = (pids) =>
        new Map(pids.map((p) => [p, p === intake1Pid || !isPidAlive(p) ? null : (cachedStarts.get(p) ?? fastStart)]));

      writeFileSync(crashFlag, '1', 'utf8');
      const exitDeadline = Date.now() + 5_000;
      while (Date.now() < exitDeadline && isPidAlive(intake1Pid)) await sleep(15);
      expect(isPidAlive(intake1Pid)).toBe(false);

      expect(await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
      await waitForCopy(root, 'intake', 2);

      const lines = readFileSync(serviceLogPath(root, 'intake'), 'utf8').split('\n');
      const headers = lines.map((l, i) => (l.startsWith('--- started ') ? i : -1)).filter((i) => i >= 0);
      expect(headers).toHaveLength(2);
      const run1Lines = lines.slice(headers[0]! + 1, headers[1]!);
      expect(run1Lines.some((l) => ISO_LINE.test(l) && l.endsWith(' before-crash-replace-no-nl'))).toBe(true);
    } finally {
      mocks.readStartTimes = undefined;
      abort.abort();
      await up;
    }
  });

  it('waits (bounded) for the log tail before reporting a restart that fails during setup', async () => {
    const root = checkout();
    const descendantPidFile = join(root, 'setup-fail-desc.pid');
    const readyFlag = join(root, 'setup-fail-ready.flag');
    writePart(
      root,
      'intake',
      `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
setInterval(() => {}, 1000);
`,
    );

    const abort = new AbortController();
    const up = runUp({ rootDir: root, only: ['intake'], noBuild: true, env: {}, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      const firstPid = await waitForCopy(root, 'intake', 1);
      const readyDeadline = Date.now() + 10_000;
      while (Date.now() < readyDeadline && !readRuntimeState(root).processes['intake']?.osStart) await sleep(25);
      expect(readRuntimeState(root).processes['intake']?.osStart).toBeDefined();

      // Replace intake with a real child whose grandchild holds stdout/stderr open and writes a trailing line without newline
      writePart(
        root,
        'intake',
        `${pipeHolderCode(
  descendantPidFile,
  `process.stderr.write('setup-failure-tail-line');
  writeFileSync(${JSON.stringify(readyFlag)}, 'ready', 'utf8');`,
)}
setInterval(() => {}, 1000);
`,
      );

      let setupFailPid = 0;
      mocks.readStartTimes = (pids, real) => {
        if (setupFailPid === 0 && pids.length === 1 && pids[0] !== process.pid && pids[0] !== firstPid) {
          setupFailPid = pids[0]!;
          throw new Error('simulated start-time failure');
        }
        return real(pids);
      };
      mocks.terminate = async (args, real) => {
        if (setupFailPid > 0 && args[0] === setupFailPid) {
          const waitReady = Date.now() + 10_000;
          while (Date.now() < waitReady && !existsSync(readyFlag)) await sleep(25);
          await trackDescendant(descendantPidFile);
          await sleep(150);
        }
        return real(...args);
      };

      const restartErrors: string[] = [];
      const restartStart = Date.now();
      const code = await runRestart({
        rootDir: root,
        only: ['intake'],
        noBuild: true,
        env: {},
        log: () => {},
        errorLog: (l) => restartErrors.push(stripAnsi(l)),
      });
      expect(code).toBe(1);
      expect(Date.now() - restartStart).toBeLessThan(8_000);
      const tailLines = restartErrors.join('\n').split(/\r?\n/).map((l) => l.trim());
      expect(tailLines.some((l) => ISO_LINE.test(l) && l.endsWith(' setup-failure-tail-line'))).toBe(true);
    } finally {
      mocks.readStartTimes = undefined;
      mocks.terminate = undefined;
      abort.abort();
      await up;
    }
  });

  it('waits for the last log line when a named stop cancels a restarting service, hides open markers from af logs, and ignores stale markers without a launcher', async () => {
    const root = checkout();
    const descendantPidFile = join(root, 'restarting-stop-desc.pid');
    const readyFlag = join(root, 'restarting-stop-ready.flag');
    const crashFlag = join(root, 'restarting-stop-crash.flag');
    writePart(
      root,
      'intake',
      `import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
${pipeHolderCode(
  descendantPidFile,
  `process.stdout.write('before-restarting-stop-no-nl');
  appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
  writeFileSync(${JSON.stringify(readyFlag)}, '1', 'utf8');`,
)}
setInterval(() => {
  if (existsSync(${JSON.stringify(crashFlag)})) {
    try { unlinkSync(${JSON.stringify(crashFlag)}); } catch {}
    process.exit(1);
  }
}, 20);
`,
    );

    const abort = new AbortController();
    const clock = { now: () => Date.now(), pollMs: 20 };
    const up = runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      await waitForCopy(root, 'intake', 1);
      await waitForCopy(root, 'watcher', 1);
      await waitForFileContent(readyFlag, (t) => t === '1');
      await trackDescendant(descendantPidFile);
      const readyDeadline = Date.now() + 10_000;
      while (Date.now() < readyDeadline && !readRuntimeState(root).processes['intake']?.osStart) await sleep(20);
      await sleep(150);

      const curState = readRuntimeState(root);
      const cachedStarts = new Map<number, string>();
      if (curState.launcher?.osStart) cachedStarts.set(curState.launcher.pid, curState.launcher.osStart);
      if (curState.processes['watcher']?.osStart) cachedStarts.set(curState.processes['watcher'].pid, curState.processes['watcher'].osStart);
      mocks.readStartTimes = (pids, real) =>
        pids.every((p) => cachedStarts.has(p)) ? new Map(pids.map((p) => [p, cachedStarts.get(p)!])) : real(pids);

      // Crash intake so the launcher marks it restarting (pid 0) while closeLog() is still draining for 500 ms
      writeFileSync(crashFlag, '1', 'utf8');
      const restartingDeadline = Date.now() + 5_000;
      while (Date.now() < restartingDeadline && readRuntimeState(root).processes['intake']?.status !== 'restarting') await sleep(15);
      expect(readRuntimeState(root).processes['intake']?.status).toBe('restarting');
      expect(readRuntimeState(root).processes['intake']?.pid).toBe(0);

      // Named stop during restarting must still wait for intake's open-log marker before returning
      expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: () => {} })).toBe(0);
      const afterStop = readFileSync(serviceLogPath(root, 'intake'), 'utf8');
      expect(afterStop.split('\n').some((l) => ISO_LINE.test(l) && l.endsWith(' before-restarting-stop-no-nl'))).toBe(true);

      // Open markers must never show up in af logs while watcher is running
      const shown: string[] = [];
      expect(await runLogs({ rootDir: root, lines: 20, log: (l) => shown.push(stripAnsi(l)) })).toBe(0);
      expect(shown.some((l) => l.includes('.open'))).toBe(false);
    } finally {
      mocks.readStartTimes = undefined;
      abort.abort();
      await up;
    }

    // A stale marker left by a crashed launcher must not hold up a stop when no launcher is alive
    writeFileSync(`${serviceLogPath(root, 'intake')}.open`, '', 'utf8');
    const staleStart = Date.now();
    expect(await runStop({ rootDir: root, services: ['intake'], log: () => {}, errorLog: () => {} })).toBe(0);
    expect(Date.now() - staleStart).toBeLessThan(1_000);
  });

  it('bounds log drain and file closure during replacement and shutdown when a log stream stalls', async () => {
    const root = checkout();
    const crashFlag = join(root, 'stalled-stream-crash.flag');
    writePart(
      root,
      'intake',
      `import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
appendFileSync(process.argv[2] + '.pids', process.pid + '\\n');
setInterval(() => {
  if (existsSync(${JSON.stringify(crashFlag)})) {
    try { unlinkSync(${JSON.stringify(crashFlag)}); } catch {}
    process.exit(1);
  }
}, 20);
`,
    );

    const makeStalledStream = (): WriteStream => {
      const s = new PassThrough() as unknown as WriteStream;
      s.end = (() => s) as unknown as WriteStream['end'];
      return s;
    };

    const intakeLog = serviceLogPath(root, 'intake');
    let intakeOpens = 0;
    mocks.createWriteStream = (args, real) => {
      if (String(args[0]) === intakeLog) {
        intakeOpens++;
        return makeStalledStream();
      }
      return real(...args);
    };

    const abort = new AbortController();
    const clock = { now: () => Date.now(), pollMs: 20 };
    const up = runUp({ rootDir: root, only: ['intake', 'watcher'], noBuild: true, env: {}, clock, signal: abort.signal, log: () => {}, errorLog: () => {} });
    try {
      await waitForCopy(root, 'intake', 1);
      await waitForCopy(root, 'watcher', 1);
      const readyDeadline = Date.now() + 10_000;
      while (Date.now() < readyDeadline && !readRuntimeState(root).processes['intake']?.osStart) await sleep(20);

      // Crash intake1 whose logStream.end() stalls forever; replacement must still proceed within the bound
      writeFileSync(crashFlag, '1', 'utf8');
      const restartingDeadline = Date.now() + 5_000;
      while (Date.now() < restartingDeadline && readRuntimeState(root).processes['intake']?.status !== 'restarting') await sleep(15);

      const replaceResult = await Promise.race([
        runRestart({ rootDir: root, only: ['intake'], noBuild: true, readyTimeoutMs: 5_000, env: {}, log: () => {}, errorLog: () => {} }),
        sleep(5_000).then(() => 'hung' as const),
      ]);
      expect(replaceResult).toBe(0);
      expect(intakeOpens).toBe(2);
      await waitForCopy(root, 'intake', 2);

      // Shutdown must also stay bounded when intake2's logStream.end() stalls forever
      abort.abort();
      const shutdownResult = await Promise.race([up, sleep(5_000).then(() => 'hung' as const)]);
      expect(shutdownResult).toBe(0);
    } finally {
      mocks.createWriteStream = undefined;
      abort.abort();
      await Promise.race([up, sleep(2_000)]);
    }
  });
});
