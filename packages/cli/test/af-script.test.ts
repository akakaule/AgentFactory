import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLI_CALL, decide, launch, look, readCliCall } from '../scripts/af.mjs';

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const NEVER_BUILT = { core: false, cli: false, compiled: false, cliCall: null };
const FINISHED = { core: true, cli: true, compiled: true, cliCall: CLI_CALL };
const UNFINISHED = { ...FINISHED, compiled: false };
// core is compiled first and the CLI last: a first build at work, or a CLI that was deleted
const NO_CLI = { core: true, cli: false, compiled: false, cliCall: null };
const NO_CLI_STAMPED = { ...NO_CLI, compiled: true };
const OLDER = { ...FINISHED, cliCall: null };
const OTHER = { ...FINISHED, cliCall: CLI_CALL + 1 };

describe('decide', () => {
  it.each([
    ['never built', NEVER_BUILT, 'build', 'missing'],
    ['a finished compile', FINISHED, 'run', 'run'],
    ['a compile that is running or did not finish', UNFINISHED, 'unfinished', 'unfinished'],
    ['a first build that has not reached the CLI', NO_CLI, 'noCli', 'noCli'],
    ['a build whose compiled CLI was deleted', NO_CLI_STAMPED, 'noCli', 'noCli'],
    ['a build that names no call', OLDER, 'older', 'older'],
    ['a build that names another call', OTHER, 'older', 'older'],
  ])('%s', (_name, state, plain, noBuild) => {
    expect(decide(['up'], state)).toBe(plain);
    expect(decide(['up', '--no-build'], state)).toBe(noBuild);
  });

  it.each([UNFINISHED, OLDER, OTHER])('runs stop and logs on a build it refuses for the rest: %o', (state) => {
    for (const command of ['stop', 'logs']) {
      expect(decide([command], state)).toBe('run');
      expect(decide([command, '--no-build'], state)).toBe('run');
    }
    // status opens the database, and opening it migrates it
    for (const command of ['status', 'doctor', 'init', 'restart', '--version']) {
      expect(decide([command], state)).not.toBe('run');
      expect(decide([command], state)).not.toBe('build');
    }
  });

  it.each([NO_CLI, NO_CLI_STAMPED])('has no CLI to run stop and logs with, and does not build one: %o', (state) => {
    for (const command of ['stop', 'logs']) {
      expect(decide([command], state)).toBe('noCli');
      expect(decide([command, '--no-build'], state)).toBe('noCli');
    }
  });

  it('takes the command from the first argument only', () => {
    expect(decide(['stop', '--only', 'web'], UNFINISHED)).toBe('run');
    expect(decide(['--db', 'stop', 'start', '--no-build'], UNFINISHED)).toBe('unfinished');
    expect(decide(['--only', 'web', 'stop'], UNFINISHED)).toBe('unfinished');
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
      const { deps, said } = setup([NEVER_BUILT, UNFINISHED], false);
      expect(await launch([command], deps)).toBe(1);
      expect(deps.load).not.toHaveBeenCalled();
      expect(said.join('\n')).toContain('The build failed');
    }
  });

  it.each([true, false])('names the way out when the build wrote no core (npm reported success: %s)', async (buildOk) => {
    const { deps, said } = setup([NEVER_BUILT], buildOk);
    expect(await launch(['up'], deps)).toBe(1);
    expect(said.join('\n')).toContain('npx tsc -b --force');
    expect(deps.build).toHaveBeenCalledTimes(1);
    expect(deps.load).not.toHaveBeenCalled();
  });

  it('does not name that way out for a build that failed on the code', async () => {
    const { deps, said } = setup([NEVER_BUILT, UNFINISHED], false);
    expect(await launch(['up'], deps)).toBe(1);
    expect(said.join('\n')).not.toContain('--force');
  });

  it('refuses stop without a compiled CLI, and does not say that stop still works', async () => {
    const { deps, said } = setup([NO_CLI]);
    expect(await launch(['stop'], deps)).toBe(1);
    expect(deps.build).not.toHaveBeenCalled();
    expect(deps.load).not.toHaveBeenCalled();
    expect(said.join('\n')).toMatch(/compiled CLI is missing[\s\S]*npm run build[\s\S]*npx tsc -b --force/);
    expect(said.join('\n')).not.toContain('npm run stop');
  });

  it.each([
    ['no build and --no-build', NEVER_BUILT, ['up', '--no-build']],
    ['an unfinished compile', UNFINISHED, ['--only', 'web', 'stop']],
    ['an older build', OLDER, ['up']],
  ])('refuses %s: builds nothing, runs nothing, says what to run', async (_name, state, argv) => {
    const { deps, said } = setup([state]);
    expect(await launch(argv, deps)).toBe(1);
    expect(deps.build).not.toHaveBeenCalled();
    expect(deps.load).not.toHaveBeenCalled();
    expect(said.join('\n')).toContain('npm run build');
    if (state !== NEVER_BUILT) expect(said.join('\n')).toContain('npm run stop');
  });

  it('says so when the compiled CLI cannot be loaded', async () => {
    const { deps, said } = setup([UNFINISHED]);
    deps.load.mockRejectedValue(new Error('Unexpected token'));
    expect(await launch(['stop'], deps)).toBe(1);
    expect(said.join('\n')).toMatch(/could not be loaded: Unexpected token[\s\S]*npm run build[\s\S]*Nothing was started or stopped/);
  });

  it('prints an error the CLI throws and fails', async () => {
    const { deps, runCli, said } = setup([FINISHED]);
    runCli.mockRejectedValue(new Error('Unknown service "x"'));
    expect(await launch(['up', 'x'], deps)).toBe(1);
    expect(said.join('\n')).toContain('Error: Unknown service "x"');
    expect(said.join('\n')).not.toContain('could not be loaded');
  });
});

describe('look', () => {
  let root: string | undefined;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it('reads the entry files, the stamp and the call from a checkout', () => {
    root = mkdtempSync(join(tmpdir(), 'af-script-'));
    expect(look(root)).toEqual(NEVER_BUILT);
    for (const pkg of ['cli', 'core']) mkdirSync(join(root, 'packages', pkg, 'dist'), { recursive: true });
    writeFileSync(join(root, 'packages/core/dist/index.js'), '');
    expect(look(root)).toEqual(NO_CLI);
    writeFileSync(join(root, 'packages/cli/dist/index.js'), 'export async function runCli() {}\n');
    expect(look(root)).toEqual({ ...UNFINISHED, cliCall: null });
    writeFileSync(join(root, 'packages/cli/dist/index.js'), `export const CLI_CALL = ${CLI_CALL};\n`);
    writeFileSync(join(root, 'packages/core/dist/build-version.json'), '{}');
    expect(look(root)).toEqual(FINISHED);
  });

  it('names the same call as the CLI', () => {
    expect(readCliCall(join(PACKAGE, 'src/index.ts'))).toBe(CLI_CALL);
  });
});
