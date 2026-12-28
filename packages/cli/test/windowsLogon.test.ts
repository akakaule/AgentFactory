import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runDoctor } from '../src/commands/doctor.js';
import { runStart, runStop } from '../src/commands/lifecycle.js';
import {
  MAX_RUN_COMMAND_LENGTH,
  READ_PS,
  RUN_KEY,
  RUN_VALUE,
  defaultRegExec,
  inspectLogon,
  runInstall,
  runUninstall,
  type RegExec,
} from '../src/windowsLogon.js';
import { checkout, cleanUp, copiesOf, waitForCopy } from './checkout.js';

interface FakeReg {
  value: string | null;
  kind: string;
  calls: string[][];
  exec: RegExec;
}

const b64Json = (kind: string, value: string): string =>
  Buffer.from(JSON.stringify({ kind, value }), 'utf8').toString('base64');

function makeFakeReg(initial: string | null = null, kind = 'String'): FakeReg {
  const state: FakeReg = {
    value: initial,
    kind,
    calls: [],
    exec(args: readonly string[]): string {
      state.calls.push([...args]);
      const [op] = args;
      if (op === 'read') return state.value === null ? 'absent\r\n' : `${b64Json(state.kind, state.value)}\r\n`;
      if (op === 'add') {
        const dIdx = args.indexOf('/d');
        const tIdx = args.indexOf('/t');
        state.value = dIdx >= 0 ? (args[dIdx + 1] ?? '') : '';
        state.kind = (tIdx >= 0 ? args[tIdx + 1] : 'REG_SZ') === 'REG_SZ' ? 'String' : 'ExpandString';
        return 'The operation completed successfully.\r\n';
      }
      if (op === 'delete') {
        if (state.value === null) {
          const err = new Error('not found') as Error & { status: number };
          err.status = 1;
          throw err;
        }
        state.value = null;
        return 'The operation completed successfully.\r\n';
      }
      throw new Error(`Unexpected reg op: ${args.join(' ')}`);
    },
  };
  return state;
}

const temps: string[] = [];
const startedRoots: string[] = [];

function makeBuiltCheckout(opts: { authMode?: 'none' | 'token'; prefix?: string; skipDist?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), opts.prefix ?? 'af-logon-'));
  temps.push(dir);
  const write = (rel: string, content = '// stub\n'): void => {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  };
  write('packages/cli/scripts/af.mjs', '// entry\n');
  write('agentfactory.json', JSON.stringify({ version: 1, authMode: opts.authMode ?? 'token', services: { web: { enabled: true } } }));
  if (!opts.skipDist) {
    write('packages/core/dist/index.js');
    write('packages/core/dist/build-version.json', '{}');
    write('packages/cli/dist/index.js');
    write('packages/web/server/dist/index.js');
    write('packages/web/client/dist/index.html', '<html></html>');
  }
  return dir;
}

afterEach(async () => {
  for (const root of startedRoots.splice(0)) {
    await runStop({ rootDir: root, log: () => {}, errorLog: () => {} }).catch(() => {});
  }
  await cleanUp();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 30_000);

describe('Windows logon safety guard', () => {
  it('refuses to call the real reg.exe or PowerShell registry reader inside tests and checks GetValueNames before GetValue', () => {
    expect(() => defaultRegExec(['add', RUN_KEY, '/v', RUN_VALUE])).toThrow(/reg\.exe|registry/i);
    expect(() => defaultRegExec(['read'])).toThrow(/reg\.exe|registry/i);
    expect(READ_PS.indexOf('GetValueNames()')).toBeGreaterThan(-1);
    expect(READ_PS.indexOf('GetValueNames()')).toBeLessThan(READ_PS.indexOf('GetValue('));
    expect(READ_PS).toMatch(/\$null -eq \$v\)\s*\{\s*throw\b/);
  });
});

describe('af install and af uninstall', () => {
  it('installs the Run value with both paths quoted, prints what it wrote and how to undo', () => {
    const dir = makeBuiltCheckout({ authMode: 'token' });
    const fake = makeFakeReg();
    const out: string[] = [];
    const err: string[] = [];
    const node = 'C:\\Program Files\\nodejs\\node.exe';

    const code = runInstall({
      rootDir: dir,
      platform: 'win32',
      nodePath: node,
      execReg: fake.exec,
      env: {},
      log: (l) => out.push(l),
      errorLog: (l) => err.push(l),
    });

    const expectedCmd = `"${node}" "${join(dir, 'packages', 'cli', 'scripts', 'af.mjs')}" start --no-build --logon`;
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(fake.value).toBe(expectedCmd);
    expect(fake.kind).toBe('String');
    expect(fake.calls.some((c) => c[0] === 'add' && c.includes(RUN_KEY) && c.includes(RUN_VALUE) && c.includes('REG_SZ'))).toBe(true);
    const text = out.join('\n');
    expect(text).toContain(RUN_KEY);
    expect(text).toContain(RUN_VALUE);
    expect(text).toContain(expectedCmd);
    expect(text).toContain('uninstall');
    expect(text).not.toContain('without sign-in');
  });

  it('notes in one line when authMode is not token, without changing anything', () => {
    const dir = makeBuiltCheckout({ authMode: 'none' });
    const fake = makeFakeReg();
    const out: string[] = [];

    const code = runInstall({
      rootDir: dir,
      platform: 'win32',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      execReg: fake.exec,
      env: {},
      log: (l) => out.push(l),
      errorLog: () => {},
    });

    expect(code).toBe(0);
    expect(out.some((l) => /without sign-in/i.test(l))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'agentfactory.json'), 'utf8')).authMode).toBe('none');
  });

  it('is idempotent on repeat and updates node path when the rest belongs to this checkout', () => {
    const dir = makeBuiltCheckout();
    const fake = makeFakeReg();
    const oldNode = 'C:\\nvm\\v26.1.0\\node.exe';
    const newNode = 'C:\\nvm\\v26.2.0\\node.exe';

    expect(runInstall({ rootDir: dir, platform: 'win32', nodePath: oldNode, execReg: fake.exec, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(runInstall({ rootDir: dir, platform: 'win32', nodePath: oldNode, execReg: fake.exec, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(runInstall({ rootDir: dir, platform: 'win32', nodePath: newNode, execReg: fake.exec, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(fake.value).toBe(`"${newNode}" "${join(dir, 'packages', 'cli', 'scripts', 'af.mjs')}" start --no-build --logon`);
  });

  it('round-trips paths with å, ü, spaces, and special characters without cmd.exe', () => {
    const dir = makeBuiltCheckout({ prefix: 'af åke ü (1) & ' });
    const fake = makeFakeReg();
    const node = 'C:\\Program Files\\åke ü\\node.exe';

    expect(runInstall({ rootDir: dir, platform: 'win32', nodePath: node, execReg: fake.exec, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(fake.value).toBe(`"${node}" "${join(dir, 'packages', 'cli', 'scripts', 'af.mjs')}" start --no-build --logon`);
    expect(fake.value).not.toMatch(/cmd\.exe/i);
    expect(runUninstall({ rootDir: dir, platform: 'win32', execReg: fake.exec, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(fake.value).toBeNull();
  });

  it('refuses off Windows, when dist is missing, or when the command exceeds 260 characters', () => {
    const dir = makeBuiltCheckout();
    const fake = makeFakeReg();
    const err: string[] = [];

    expect(runInstall({ rootDir: dir, platform: 'linux', execReg: fake.exec, env: {}, log: () => {}, errorLog: (l) => err.push(l) })).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(err.join('\n')).toMatch(/Windows/i);

    const unbuilt = makeBuiltCheckout({ skipDist: true });
    err.length = 0;
    expect(runInstall({ rootDir: unbuilt, platform: 'win32', nodePath: 'C:\\node.exe', execReg: fake.exec, env: {}, log: () => {}, errorLog: (l) => err.push(l) })).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(err.join('\n')).toContain('npm run build');

    const longNode = `C:\\${'a'.repeat(MAX_RUN_COMMAND_LENGTH)}\\node.exe`;
    err.length = 0;
    expect(runInstall({ rootDir: dir, platform: 'win32', nodePath: longNode, execReg: fake.exec, env: {}, log: () => {}, errorLog: (l) => err.push(l) })).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(err.join('\n')).toContain('260');
  });

  it('refuses another checkout, foreign command, non-node.exe or relative executable, and registry read failures', () => {
    const dir = makeBuiltCheckout();
    const script = join(dir, 'packages', 'cli', 'scripts', 'af.mjs');
    const foreignValues = [
      `"C:\\Program Files\\nodejs\\node.exe" "C:\\Other\\AgentFactory\\packages\\cli\\scripts\\af.mjs" start --no-build --logon`,
      '"C:\\SomeOtherApp\\app.exe" --bg',
      `"C:\\Program Files\\bun\\bun.exe" "${script}" start --no-build --logon`,
      `"node.exe" "${script}" start --no-build --logon`,
      `"C:\\tools\\notnode.exe" "${script}" start --no-build --logon`,
    ];
    for (const existing of foreignValues) {
      const fake = makeFakeReg(existing);
      const err: string[] = [];
      expect(runInstall({ rootDir: dir, platform: 'win32', nodePath: 'C:\\node.exe', execReg: fake.exec, env: {}, log: () => {}, errorLog: (l) => err.push(l) })).toBe(1);
      expect(fake.value).toBe(existing);
      expect(err.join('\n')).toContain(existing);
      expect(runUninstall({ rootDir: dir, platform: 'win32', execReg: fake.exec, log: () => {}, errorLog: () => {} })).toBe(1);
      expect(fake.value).toBe(existing);
    }

    const failingReaders: RegExec[] = [
      (args) => { if (args[0] === 'read') throw new Error('Access is denied'); throw new Error('must not mutate'); },
      (args) => { if (args[0] === 'read') return ''; throw new Error('must not mutate'); },
      (args) => { if (args[0] === 'read') return 'ERROR: unreadable value'; throw new Error('must not mutate'); },
      (args) => { if (args[0] === 'read') return 'not-valid-base64-json'; throw new Error('must not mutate'); },
    ];
    for (const badExec of failingReaders) {
      const err: string[] = [];
      expect(runInstall({ rootDir: dir, platform: 'win32', nodePath: 'C:\\node.exe', execReg: badExec, env: {}, log: () => {}, errorLog: (l) => err.push(l) })).toBe(1);
      expect(runUninstall({ rootDir: dir, platform: 'win32', execReg: badExec, log: () => {}, errorLog: (l) => err.push(l) })).toBe(1);
      expect(err.join('\n')).toMatch(/could not read/i);
    }
  });

  it('uninstall removes only our value, is harmless when absent, and refuses non-Windows', () => {
    const dir = makeBuiltCheckout();
    const ourCmd = `"C:\\Old\\node.exe" "${join(dir, 'packages', 'cli', 'scripts', 'af.mjs')}" start --no-build --logon`;

    const fake = makeFakeReg(ourCmd);
    const out: string[] = [];
    expect(runUninstall({ rootDir: dir, platform: 'win32', execReg: fake.exec, log: (l) => out.push(l), errorLog: () => {} })).toBe(0);
    expect(fake.value).toBeNull();
    expect(out.join('\n')).toContain(RUN_VALUE);

    const empty = makeFakeReg(null);
    expect(runUninstall({ rootDir: dir, platform: 'win32', execReg: empty.exec, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(empty.calls.some((c) => c[0] === 'delete')).toBe(false);

    const nonWin = makeFakeReg(ourCmd);
    expect(runUninstall({ rootDir: dir, platform: 'darwin', execReg: nonWin.exec, log: () => {}, errorLog: () => {} })).toBe(1);
    expect(nonWin.calls).toEqual([]);
  });
});

describe('af doctor logon check', () => {
  it('inspects not installed, installed (with å/ü), missing node, another checkout, bun.exe, read errors, and complete logon.log lines', () => {
    const dir = makeBuiltCheckout({ prefix: 'af-doc-å-ü ' });
    const script = join(dir, 'packages', 'cli', 'scripts', 'af.mjs');
    const node = 'C:\\Program Files\\åke ü\\node.exe';
    const ourCmd = `"${node}" "${script}" start --no-build --logon`;
    const fileExists = (p: string): boolean => p === node || existsSync(p);

    expect(inspectLogon({ rootDir: dir, execReg: makeFakeReg(null).exec, fileExists })).toMatchObject({ status: 'ok', detail: expect.stringMatching(/not installed/i) });
    expect(inspectLogon({ rootDir: dir, execReg: makeFakeReg(ourCmd).exec, fileExists })).toMatchObject({ status: 'ok', detail: expect.stringMatching(/installed/i) });

    const missingNodeCmd = `"C:\\no-such-dir-af\\node.exe" "${script}" start --no-build --logon`;
    expect(inspectLogon({ rootDir: dir, execReg: makeFakeReg(missingNodeCmd).exec, fileExists })).toMatchObject({ status: 'warn', detail: expect.stringMatching(/node/i) });

    const otherCmd = `"${node}" "C:\\OtherCheckout\\packages\\cli\\scripts\\af.mjs" start --no-build --logon`;
    expect(inspectLogon({ rootDir: dir, execReg: makeFakeReg(otherCmd).exec, fileExists })).toMatchObject({ status: 'warn', detail: expect.stringMatching(/another checkout/i) });
    expect(inspectLogon({ rootDir: dir, execReg: makeFakeReg('"C:\\Other\\tool.exe"').exec, fileExists })).toMatchObject({ status: 'warn', detail: expect.stringContaining('tool.exe') });
    expect(inspectLogon({ rootDir: dir, execReg: makeFakeReg(`"C:\\bun\\bun.exe" "${script}" start --no-build --logon`).exec, fileExists })).toMatchObject({ status: 'warn', detail: expect.stringContaining('bun.exe') });

    for (const bad of [() => { throw new Error('Access denied'); }, () => '']) {
      expect(inspectLogon({ rootDir: dir, execReg: bad, fileExists })).toMatchObject({ status: 'warn', detail: expect.stringMatching(/could not read/i) });
    }

    const logPath = join(dir, '.agentfactory', 'logs', 'logon.log');
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, '2026-12-27T08:00:00.000Z sta', 'utf8');
    expect(inspectLogon({ rootDir: dir, execReg: makeFakeReg(ourCmd).exec, fileExists })).toMatchObject({ status: 'ok' });

    const failLine = '2026-12-27T08:00:00.000Z Missing build artifacts for [web]';
    writeFileSync(logPath, `${failLine}\n`, 'utf8');
    const warn = inspectLogon({ rootDir: dir, execReg: makeFakeReg(ourCmd).exec, fileExists });
    expect(warn).toMatchObject({ status: 'warn', detail: expect.stringMatching(/last recorded start/i) });
    expect(warn.detail).toContain(failLine);

    writeFileSync(logPath, `${failLine}\n2026-12-27T08:05:00.000Z started\n2026-12-27T08:10:00.000Z sta`, 'utf8');
    expect(inspectLogon({ rootDir: dir, execReg: makeFakeReg(ourCmd).exec, fileExists })).toMatchObject({ status: 'ok' });
  });

  it('wires the logon check into runDoctor on win32 and omits it off Windows', async () => {
    const dir = makeBuiltCheckout();
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    const base = { rootDir: dir, nodeVersion: 'v26.15.1', probePort: false, env: {}, tools: { git: 'git', claude: null, codex: null, agy: null }, log: () => {} };

    const rWin = await runDoctor({ ...base, platform: 'win32', execReg: makeFakeReg(null).exec });
    expect(rWin.checks.find((c) => c.id === 'autostart')).toMatchObject({ status: 'ok', detail: expect.stringMatching(/not installed/i) });

    const rErr = await runDoctor({ ...base, platform: 'win32', execReg: () => '' });
    expect(rErr.checks.find((c) => c.id === 'autostart')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/could not read/i) });

    const fakeLinux = makeFakeReg(null);
    const rLinux = await runDoctor({ ...base, platform: 'linux', execReg: fakeLinux.exec });
    expect(rLinux.checks.find((c) => c.id === 'autostart')).toBeUndefined();
    expect(fakeLinux.calls).toEqual([]);
  });
});

describe('af start --logon outcome logging and duplicate prevention', () => {
  it('logs started, already running without starting twice, missing build, and occupied port reason', async () => {
    const root = checkout();
    startedRoots.push(root);
    const logPath = join(root, '.agentfactory', 'logs', 'logon.log');

    expect(await runStart({ rootDir: root, only: ['intake'], noBuild: true, logon: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(0);
    const pid = await waitForCopy(root, 'intake'); // it writes down its id a moment after the start
    expect(copiesOf(root, 'intake')).toEqual([pid]);

    expect(await runStart({ rootDir: root, only: ['intake'], noBuild: true, logon: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(1);
    expect(copiesOf(root, 'intake')).toEqual([pid]);

    await runStop({ rootDir: root, log: () => {}, errorLog: () => {} });

    const blocker = createServer();
    await new Promise<void>((res) => blocker.listen(0, '127.0.0.1', res));
    const port = (blocker.address() as { port: number }).port;
    try {
      expect(await runStart({ rootDir: root, only: ['web'], port, noBuild: true, logon: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(1);
    } finally {
      blocker.close();
    }

    rmSync(join(root, 'packages', 'intake', 'dist', 'index.js'));
    expect(await runStart({ rootDir: root, only: ['intake'], noBuild: true, logon: true, env: {}, log: () => {}, errorLog: () => {} })).toBe(1);

    expect(copiesOf(root, 'intake')).toEqual([pid]); // nor did a second copy write its id later
    const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ started$/);
    expect(lines[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ already running$/);
    expect(lines[2]).toContain(`Port ${port} is already in use`);
    expect(lines[3]).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ Missing build artifacts/);
  }, 30_000);
});
