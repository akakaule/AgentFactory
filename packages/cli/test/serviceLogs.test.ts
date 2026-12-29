import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { pipePrefixed, runLogs, runRestart, runStart, runStop, runUp } from '../src/commands/lifecycle.js';
import { servicePrefix } from '../src/format.js';
import { sleep, terminatePid } from '../src/runtime.js';
import { serviceLogPath } from '../src/state.js';
import { checkout, cleanUp, waitForCopy } from './checkout.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const ISO_LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) (.*)$/;

const temps: string[] = [];
const extraPids: number[] = [];
const activeRoots: string[] = [];

afterEach(async () => {
  for (const root of activeRoots.splice(0)) {
    await runStop({ rootDir: root, log: () => {}, errorLog: () => {} }).catch(() => {});
  }
  for (const pid of extraPids.splice(0)) {
    await terminatePid(pid, 2000).catch(() => {});
  }
  await cleanUp();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 30_000);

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
    await sleep(200);
    const descPid1 = Number(readFileSync(descendantPidFile, 'utf8').trim());
    if (descPid1 > 0) extraPids.push(descPid1);

    const restartStart = Date.now();
    expect(await runRestart({ rootDir: root, only: ['intake'], noBuild: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    const restartElapsed = Date.now() - restartStart;
    expect(restartElapsed).toBeLessThan(8_000);

    await waitForCopy(root, 'intake', 2);
    await sleep(200);
    const descPid2 = Number(readFileSync(descendantPidFile, 'utf8').trim());
    if (descPid2 > 0) extraPids.push(descPid2);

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
    const restartErrors: string[] = [];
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
    follower.kill();

    const followLines = stripAnsi(followOut).split(/\r?\n/);
    expect(followLines.some((l) => ISO_LINE.test(l) && l.endsWith(' initial-log-line'))).toBe(true);
    expect(followLines.some((l) => ISO_LINE.test(l) && l.endsWith(' fatal-restart-boom'))).toBe(true);

    // Failed restart tail contains the timestamped fatal line
    const tailLines = restartErrors.join('\n').split(/\r?\n/).map((l) => l.trim());
    expect(tailLines.some((l) => ISO_LINE.test(l) && l.endsWith(' fatal-restart-boom'))).toBe(true);
  });
});
