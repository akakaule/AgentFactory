import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runDoctor } from '../src/commands/doctor.js';
import { runStart, runStop } from '../src/commands/lifecycle.js';
import {
  MAX_RUN_COMMAND_LENGTH,
  RUN_KEY,
  RUN_VALUE,
  defaultRegExec,
  runInstall,
  runUninstall,
  type RegExec,
} from '../src/windowsLogon.js';
import { checkout, cleanUp, copiesOf } from './checkout.js';

interface FakeReg {
  value: string | null;
  type: string;
  calls: string[][];
  exec: RegExec;
}

function makeFakeReg(initial: string | null = null, type = 'REG_SZ'): FakeReg {
  const state: FakeReg = {
    value: initial,
    type,
    calls: [],
    exec(args: readonly string[]): string {
      state.calls.push([...args]);
      const [op] = args;
      if (op === 'query') {
        if (state.value === null) {
          const err = new Error('ERROR: The system was unable to find the specified registry key or value.') as Error & { status: number };
          err.status = 1;
          throw err;
        }
        return `\r\n${RUN_KEY.replace(/^HKCU\\/, 'HKEY_CURRENT_USER\\')}\r\n    ${RUN_VALUE}    ${state.type}    ${state.value}\r\n\r\n`;
      }
      if (op === 'add') {
        const dIdx = args.indexOf('/d');
        const tIdx = args.indexOf('/t');
        state.value = dIdx >= 0 ? (args[dIdx + 1] ?? '') : '';
        state.type = tIdx >= 0 ? (args[tIdx + 1] ?? 'REG_SZ') : 'REG_SZ';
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
  it('refuses to call the real reg.exe inside tests', () => {
    expect(() => defaultRegExec(['query', RUN_KEY, '/v', RUN_VALUE])).toThrow(/reg\.exe/);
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
    expect(fake.type).toBe('REG_SZ');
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

  it('handles spaces and special characters (&()^%!) without cmd.exe', () => {
    const dir = makeBuiltCheckout({ prefix: 'af (1) & %TEMP%!' });
    const fake = makeFakeReg();
    const node = 'C:\\Program Files (x86)\\Node & Tools\\node.exe';

    const code = runInstall({ rootDir: dir, platform: 'win32', nodePath: node, execReg: fake.exec, env: {}, log: () => {}, errorLog: () => {} });
    expect(code).toBe(0);
    expect(fake.value).toBe(`"${node}" "${join(dir, 'packages', 'cli', 'scripts', 'af.mjs')}" start --no-build --logon`);
    expect(fake.value).not.toMatch(/cmd\.exe/i);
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

  it('refuses when the Run value belongs to another checkout or something foreign', () => {
    const dir = makeBuiltCheckout();
    const otherCmd = `"C:\\Program Files\\nodejs\\node.exe" "C:\\Other\\AgentFactory\\packages\\cli\\scripts\\af.mjs" start --no-build --logon`;
    for (const existing of [otherCmd, '"C:\\SomeOtherApp\\app.exe" --bg']) {
      const fake = makeFakeReg(existing);
      const err: string[] = [];
      expect(runInstall({ rootDir: dir, platform: 'win32', nodePath: 'C:\\node.exe', execReg: fake.exec, env: {}, log: () => {}, errorLog: (l) => err.push(l) })).toBe(1);
      expect(fake.value).toBe(existing);
      expect(err.join('\n')).toContain(existing);
    }
  });

  it('uninstall removes only our value, is harmless when absent, and refuses foreign values or non-Windows', () => {
    const dir = makeBuiltCheckout();
    const ourCmd = `"C:\\Old\\node.exe" "${join(dir, 'packages', 'cli', 'scripts', 'af.mjs')}" start --no-build --logon`;

    const fake = makeFakeReg(ourCmd);
    const out: string[] = [];
    expect(runUninstall({ rootDir: dir, platform: 'win32', execReg: fake.exec, log: (l) => out.push(l), errorLog: () => {} })).toBe(0);
    expect(fake.value).toBeNull();
    expect(out.join('\n')).toContain(RUN_VALUE);

    // Absent: harmless, no delete call
    const empty = makeFakeReg(null);
    expect(runUninstall({ rootDir: dir, platform: 'win32', execReg: empty.exec, log: () => {}, errorLog: () => {} })).toBe(0);
    expect(empty.calls.some((c) => c[0] === 'delete')).toBe(false);

    // Foreign: refused, untouched
    const foreign = makeFakeReg('"C:\\Foreign\\tool.exe"');
    const err: string[] = [];
    expect(runUninstall({ rootDir: dir, platform: 'win32', execReg: foreign.exec, log: () => {}, errorLog: (l) => err.push(l) })).toBe(1);
    expect(foreign.value).toBe('"C:\\Foreign\\tool.exe"');
    expect(err.join('\n')).toContain('Foreign');

    // Off Windows: refused, never calls reg
    const nonWin = makeFakeReg(ourCmd);
    expect(runUninstall({ rootDir: dir, platform: 'darwin', execReg: nonWin.exec, log: () => {}, errorLog: () => {} })).toBe(1);
    expect(nonWin.calls).toEqual([]);
  });
});

describe('af doctor logon check', () => {
  function baseDoctorOpts(dir: string, fake: FakeReg, extra: Partial<Parameters<typeof runDoctor>[0]> = {}) {
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    return {
      rootDir: dir,
      nodeVersion: 'v26.15.1',
      probePort: false,
      env: {},
      tools: { git: 'git', claude: null, codex: null, agy: null },
      platform: 'win32' as const,
      execReg: fake.exec,
      log: () => {},
      ...extra,
    };
  }

  it('reports not installed (ok), installed (ok), missing node/checkout (warn), another checkout (warn), and last logon failure (warn)', async () => {
    const dir = makeBuiltCheckout();
    const script = join(dir, 'packages', 'cli', 'scripts', 'af.mjs');
    const node = process.execPath;
    const ourCmd = `"${node}" "${script}" start --no-build --logon`;

    // 1. Not installed -> ok
    const r1 = await runDoctor(baseDoctorOpts(dir, makeFakeReg(null)));
    expect(r1.checks.find((c) => c.id === 'autostart')).toMatchObject({ status: 'ok', detail: expect.stringMatching(/not installed/i) });

    // 2. Installed -> ok
    const r2 = await runDoctor(baseDoctorOpts(dir, makeFakeReg(ourCmd)));
    expect(r2.checks.find((c) => c.id === 'autostart')).toMatchObject({ status: 'ok', detail: expect.stringMatching(/installed/i) });

    // 3. Node or checkout gone -> warn
    const missingNodeCmd = `"C:\\no-such-dir-af\\node.exe" "${script}" start --no-build --logon`;
    const r3 = await runDoctor(baseDoctorOpts(dir, makeFakeReg(missingNodeCmd)));
    expect(r3.checks.find((c) => c.id === 'autostart')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/node/i) });

    // 4. Another checkout or foreign value -> warn
    const otherCmd = `"${node}" "C:\\OtherCheckout\\packages\\cli\\scripts\\af.mjs" start --no-build --logon`;
    const r4 = await runDoctor(baseDoctorOpts(dir, makeFakeReg(otherCmd)));
    expect(r4.checks.find((c) => c.id === 'autostart')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/another checkout/i) });
    const r4b = await runDoctor(baseDoctorOpts(dir, makeFakeReg('"C:\\Other\\tool.exe"')));
    expect(r4b.checks.find((c) => c.id === 'autostart')).toMatchObject({ status: 'warn', detail: expect.stringContaining('tool.exe') });

    // 5. Last logon failed -> warn with the log line
    const logPath = join(dir, '.agentfactory', 'logs', 'logon.log');
    mkdirSync(dirname(logPath), { recursive: true });
    const failLine = '2026-12-27T08:00:00.000Z Missing build artifacts for [web]';
    writeFileSync(logPath, `${failLine}\n`, 'utf8');
    const r5 = await runDoctor(baseDoctorOpts(dir, makeFakeReg(ourCmd)));
    expect(r5.checks.find((c) => c.id === 'autostart')).toMatchObject({ status: 'warn', detail: expect.stringContaining(failLine) });

    // 6. Subsequent logon succeeded ("started" or "already running") -> ok
    writeFileSync(logPath, `${failLine}\n2026-12-27T08:05:00.000Z already running\n`, 'utf8');
    const r6 = await runDoctor(baseDoctorOpts(dir, makeFakeReg(ourCmd)));
    expect(r6.checks.find((c) => c.id === 'autostart')).toMatchObject({ status: 'ok' });

    // 7. Off Windows -> omitted, reg never called
    const fakeLinux = makeFakeReg(null);
    const r7 = await runDoctor(baseDoctorOpts(dir, fakeLinux, { platform: 'linux' }));
    expect(r7.checks.find((c) => c.id === 'autostart')).toBeUndefined();
    expect(fakeLinux.calls).toEqual([]);
  });
});

describe('af start --logon outcome logging and duplicate prevention', () => {
  it('logs started, then already running without starting twice, and logs errors', async () => {
    const root = checkout();
    startedRoots.push(root);
    const logPath = join(root, '.agentfactory', 'logs', 'logon.log');

    const c1 = await runStart({ rootDir: root, only: ['intake'], noBuild: true, logon: true, env: {}, log: () => {}, errorLog: () => {} });
    expect(c1).toBe(0);
    expect(copiesOf(root, 'intake')).toHaveLength(1);

    const c2 = await runStart({ rootDir: root, only: ['intake'], noBuild: true, logon: true, env: {}, log: () => {}, errorLog: () => {} });
    expect(c2).toBe(1);
    expect(copiesOf(root, 'intake')).toHaveLength(1);

    await runStop({ rootDir: root, log: () => {}, errorLog: () => {} });
    // Missing dist under --no-build records error in logon.log
    rmSync(join(root, 'packages', 'intake', 'dist', 'index.js'));
    const c3 = await runStart({ rootDir: root, only: ['intake'], noBuild: true, logon: true, env: {}, log: () => {}, errorLog: () => {} });
    expect(c3).toBe(1);

    expect(existsSync(logPath)).toBe(true);
    const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ started$/);
    expect(lines[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ already running$/);
    expect(lines[2]).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ Missing build artifacts/);
  }, 30_000);
});
