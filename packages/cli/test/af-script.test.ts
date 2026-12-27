import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLI_CALL, decide, launch, look, readCliCall } from '../scripts/af.mjs';

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const NEVER_BUILT = { output: false, core: false, cli: false, stamp: false, cliCall: null };
const FINISHED = { output: true, core: true, cli: true, stamp: true, cliCall: CLI_CALL };
const NO_STAMP = { ...FINISHED, stamp: false };
const NO_CLI = { ...FINISHED, cli: false, cliCall: null };
// core is compiled first and the CLI last
const FIRST_BUILD_AT_WORK = { ...NO_CLI, stamp: false };
// the stamp lies in core's dist, so it goes with it
const NO_CORE = { ...FINISHED, core: false, stamp: false };
const WEB_ONLY = { ...NEVER_BUILT, output: true };
const NO_CALL = { ...FINISHED, cliCall: null };
const OTHER_CALL = { ...FINISHED, cliCall: CLI_CALL + 1 };

describe('decide', () => {
  it.each([
    ['nothing compiled at all', NEVER_BUILT, 'build', 'build'],
    ['a finished compile', FINISHED, 'run', 'run'],
    ['no stamp', NO_STAMP, 'noStamp', 'run'],
    ['no CLI', NO_CLI, 'incomplete', 'incomplete'],
    ['no CLI yet in a first build', FIRST_BUILD_AT_WORK, 'incomplete', 'incomplete'],
    ['no core, with the CLI and the web output there', NO_CORE, 'incomplete', 'run'],
    ['no core and no CLI, with the web output there', WEB_ONLY, 'incomplete', 'incomplete'],
    ['a CLI that names no call', NO_CALL, 'otherCall', 'run'],
    ['a CLI that names another call', OTHER_CALL, 'otherCall', 'run'],
  ])('%s', (_name, state, rest, stopAndLogs) => {
    // status opens the database, and opening it migrates it: it is not one of the exceptions
    for (const command of ['up', 'status', 'doctor', 'init', 'restart', '--version']) expect(decide([command], state)).toBe(rest);
    for (const command of ['stop', 'logs']) expect(decide([command], state)).toBe(stopAndLogs);
    const refused = (next: string) => (next === 'build' ? 'noBuild' : next);
    expect(decide(['up', '--no-build'], state)).toBe(refused(rest));
    expect(decide(['logs', '--no-build'], state)).toBe(refused(stopAndLogs));
  });

  // What follows a stop is read by the compiled CLI, and an older one may read it differently: one
  // that does not know --version ignores it and stops everything. A bare stop means the same to all.
  it.each([
    ['stop', 'web'], ['stop', '--only', 'web'], ['stop', '--version'], ['stop', '-Vv'], ['stop', '--no-build'],
    ['stop', 'web', '--db', '-v2.db'], ['--only', 'web', 'stop'], ['--db', 'stop', 'start'],
  ])('tries a stop with anything beside it only on a confirmed build: %s %s', (...argv) => {
    expect(decide(argv, FINISHED)).toBe('run');
    expect(decide(argv, NO_STAMP)).toBe('noStamp');
    expect(decide(argv, NO_CALL)).toBe('otherCall');
    expect(decide(argv, OTHER_CALL)).toBe('otherCall');
    expect(decide(argv, NO_CORE)).toBe('incomplete');
  });

  it.each([['-f'], ['web', '-n', '20'], ['--version'], ['--no-build']])('tries logs with any arguments, it only reads: %s', (...rest) => {
    for (const state of [FINISHED, NO_STAMP, NO_CALL, OTHER_CALL, NO_CORE]) expect(decide(['logs', ...rest], state)).toBe('run');
  });
});

describe('launch', () => {
  function setup(states: Array<typeof FINISHED>, buildOk = true) {
    const said: string[] = [];
    const runCli = vi.fn(async (_argv: string[]) => 0);
    const deps = {
      look: vi.fn(() => (states.length > 1 ? states.shift()! : states[0]!)),
      build: vi.fn(() => buildOk),
      load: vi.fn(async () => ({ runCli })),
      say: (line: string) => { said.push(line); },
    };
    return { deps, runCli, said };
  }

  it('runs a finished compile without building, and its exit code is the exit code', async () => {
    const { deps, runCli } = setup([FINISHED]);
    runCli.mockResolvedValue(3);
    expect(await launch(['stop', '--only', 'web'], deps)).toBe(3);
    expect(runCli).toHaveBeenCalledWith(['stop', '--only', 'web']);
    expect(deps.build).not.toHaveBeenCalled();
  });

  it('builds a checkout that was never built, then runs', async () => {
    const { deps, runCli } = setup([NEVER_BUILT, FINISHED]);
    expect(await launch(['--version'], deps)).toBe(0);
    expect(deps.build).toHaveBeenCalledTimes(1);
    expect(runCli).toHaveBeenCalledWith(['--version']);
  });

  it('runs nothing when the build fails, also when it left the entry files behind', async () => {
    for (const command of ['up', 'stop']) {
      const { deps, said } = setup([NEVER_BUILT, NO_STAMP], false);
      expect(await launch([command], deps)).toBe(1);
      expect(deps.load).not.toHaveBeenCalled();
      expect(said.join('\n')).toContain('"npm run build" did not succeed');
      expect(said.join('\n')).not.toContain('--force');
    }
  });

  it.each([
    [NEVER_BUILT, true], [NEVER_BUILT, false], [WEB_ONLY, true], [NO_CLI, true], [NO_CORE, true],
  ])('names the files a build did not write and the way out: %o, npm reported success: %s', async (after, buildOk) => {
    const { deps, said } = setup([NEVER_BUILT, after], buildOk);
    expect(await launch(['stop'], deps)).toBe(1);
    expect(deps.build).toHaveBeenCalledTimes(1);
    expect(deps.load).not.toHaveBeenCalled();
    const text = said.join('\n');
    expect(text.includes('packages/core/dist/index.js')).toBe(!after.core);
    expect(text.includes('packages/cli/dist/index.js')).toBe(!after.cli);
    expect(text).toContain('npx tsc -b --force');
  });

  it.each([
    ['nothing compiled and --no-build', NEVER_BUILT, ['up', '--no-build']],
    ['no stamp', NO_STAMP, ['--only', 'web', 'stop']],
    ['no CLI', NO_CLI, ['stop']],
    ['no core', NO_CORE, ['status']],
    ['only the web output', WEB_ONLY, ['stop']],
    ['another call', OTHER_CALL, ['up']],
  ])('refuses %s: builds nothing, runs nothing, says what to run', async (_name, state, argv) => {
    const { deps, said } = setup([state]);
    expect(await launch(argv, deps)).toBe(1);
    expect(deps.build).not.toHaveBeenCalled();
    expect(deps.load).not.toHaveBeenCalled();
    const text = said.join('\n');
    expect(text).toContain('npm run build');
    const notFound = /not found: (.*)/.exec(text)?.[1] ?? '';
    if (state.output) {
      expect(notFound.includes('packages/core/dist/index.js')).toBe(!state.core);
      expect(notFound.includes('packages/cli/dist/index.js')).toBe(!state.cli);
    }
    // stop and logs are only spoken of where both entry files are there, and never promised
    expect(text.includes('"npm run stop" (with no further arguments) and "npm run logs" are still tried.')).toBe(state.core && state.cli);
  });

  it.each([
    [NO_CALL, 'No call number was found in packages/cli/dist/index.js'],
    [OTHER_CALL, `packages/cli/dist/index.js names call number ${CLI_CALL + 1}`],
  ])('reports the call numbers it found: %o', async (state, found) => {
    const { deps, said } = setup([state]);
    expect(await launch(['up'], deps)).toBe(1);
    expect(said.join('\n')).toContain(`${found}, and this script calls number ${CLI_CALL}.`);
  });

  it('says so when the compiled CLI has no runCli, as an entry file left empty has none', async () => {
    const { deps, said } = setup([NO_STAMP]);
    deps.load.mockResolvedValue({} as never);
    expect(await launch(['stop'], deps)).toBe(1);
    expect(said.join('\n')).toMatch(/could not be used: packages\/cli\/dist\/index\.js has no runCli[\s\S]*Nothing was started or stopped/);
    expect(said.join('\n')).not.toContain('is not a function');
  });

  it('says so when the compiled CLI cannot be loaded', async () => {
    const { deps, said } = setup([NO_CORE]);
    deps.load.mockRejectedValue(new Error('Unexpected token'));
    expect(await launch(['stop'], deps)).toBe(1);
    expect(said.join('\n')).toMatch(/could not be used: Unexpected token[\s\S]*npm run build[\s\S]*Nothing was started or stopped/);
  });

  it('prints an error the CLI throws and fails', async () => {
    const { deps, runCli, said } = setup([FINISHED]);
    runCli.mockRejectedValue(new Error('Unknown service "x"'));
    expect(await launch(['up', 'x'], deps)).toBe(1);
    expect(said.join('\n')).toContain('Error: Unknown service "x"');
    expect(said.join('\n')).not.toContain('could not be used');
  });

  it('passes its own ROOT on --logon and writes one line to logon.log when the build cannot run', async () => {
    const root = mkdtempSync(join(tmpdir(), 'af-script-logon-'));
    try {
      const { deps, runCli } = setup([FINISHED]);
      expect(await launch(['start', '--no-build', '--logon'], { ...deps, root })).toBe(0);
      expect(runCli).toHaveBeenCalledWith(['start', '--no-build', '--logon'], root);

      const missing = setup([NEVER_BUILT]);
      expect(await launch(['start', '--no-build', '--logon'], { ...missing.deps, root })).toBe(1);
      const broken = setup([NO_STAMP]);
      broken.deps.load.mockRejectedValue(new Error('bad module'));
      expect(await launch(['start', '--no-build', '--logon'], { ...broken.deps, root })).toBe(1);
      const logPath = join(root, '.agentfactory', 'logs', 'logon.log');
      const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ Nothing is compiled in this checkout/);
      expect(lines[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ Nothing says that the compile finished/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('look', () => {
  let root: string | undefined;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it('reads the compiled output, the entry files, the stamp and the call from a checkout', () => {
    root = mkdtempSync(join(tmpdir(), 'af-script-'));
    const write = (file: string, text = '') => {
      mkdirSync(dirname(join(root!, file)), { recursive: true });
      writeFileSync(join(root!, file), text);
    };
    write('packages/web/client/src/main.tsx');
    write('packages/core/tsconfig.tsbuildinfo');
    expect(look(root)).toEqual(NEVER_BUILT);
    write('packages/core/dist/index.js');
    expect(look(root)).toEqual(FIRST_BUILD_AT_WORK);
    write('packages/cli/dist/index.js', 'export async function runCli() {}\n');
    expect(look(root)).toEqual({ ...NO_STAMP, cliCall: null });
    write('packages/cli/dist/index.js', `export const CLI_CALL = ${CLI_CALL};\n`);
    write('packages/core/dist/build-version.json', '{}');
    expect(look(root)).toEqual(FINISHED);
    rmSync(join(root, 'packages/core/dist'), { recursive: true });
    expect(look(root)).toEqual(NO_CORE);
  });

  it.each(['packages/web/server/dist', 'packages/web/client/dist', 'packages/mcp/dist'])('counts %s alone as compiled output', (dir) => {
    root = mkdtempSync(join(tmpdir(), 'af-script-'));
    mkdirSync(join(root, dir), { recursive: true });
    expect(look(root)).toEqual(WEB_ONLY);
  });

  it('counts a look that fails as output, and does not look further where an entry file is there', () => {
    root = mkdtempSync(join(tmpdir(), 'af-script-'));
    const list = vi.fn((): string[] => { throw new Error('EACCES'); });
    expect(look(root, list)).toEqual(WEB_ONLY);
    expect(list).toHaveBeenCalledTimes(1);
    for (const pkg of ['cli', 'core']) {
      mkdirSync(join(root, 'packages', pkg, 'dist'), { recursive: true });
      writeFileSync(join(root, 'packages', pkg, 'dist/index.js'), '');
      expect(look(root, list).output).toBe(true);
      rmSync(join(root, 'packages', pkg, 'dist'), { recursive: true });
    }
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('names the same call as the CLI', () => {
    expect(readCliCall(join(PACKAGE, 'src/index.ts'))).toBe(CLI_CALL);
  });
});
