// How the root package.json starts `af`: it runs the compiled CLI, so the CLI and the core it loads
// come from one build. A checkout that was never built is built first. While compiled code is there
// this script never builds: a board may be running from it, or a build may be at work on it. A plain
// script, because nothing is compiled yet when it first runs.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const cliEntry = (root) => join(root, 'packages/cli/dist/index.js');

/** How this script calls the CLI. The CLI names the same number (src/index.ts); change both together. */
export const CLI_CALL = 1;

/** The number in a CLI entry file, or null for one that names none. Read as text: nothing is loaded. */
export function readCliCall(file) {
  const found = /^export const CLI_CALL = (\d+);/m.exec(readFileSync(file, 'utf8'));
  return found ? Number(found[1]) : null;
}

/**
 * What is compiled in the checkout at `root`. The compiler writes core first and the CLI last, so
 * only a checkout without core was never built: core without the CLI is a first build at work, or
 * one that lost its CLI. A compile that fails still writes its files, so the entry files alone do
 * not say that it finished. The version stamp does: `npm run build` removes it first and writes it
 * once the TypeScript compile is done. It says nothing about the web client, which is built after it.
 */
export function look(root = ROOT) {
  const cli = existsSync(cliEntry(root));
  return {
    core: existsSync(join(root, 'packages/core/dist/index.js')),
    cli,
    compiled: existsSync(join(root, 'packages/core/dist/build-version.json')),
    cliCall: cli ? readCliCall(cliEntry(root)) : null,
  };
}

/**
 * What to do with the command: `run` it, `build` first, or one of the {@link REFUSALS}. `stop` and
 * `logs` run on any compiled CLI, so a running stack can still be stopped. `status` does not: it
 * opens the database, and opening it migrates it.
 */
export function decide(argv, { core, cli, compiled, cliCall }) {
  if (!core) return argv.includes('--no-build') ? 'missing' : 'build';
  if (!cli) return 'noCli';
  if (argv[0] === 'stop' || argv[0] === 'logs') return 'run';
  if (!compiled) return 'unfinished';
  return cliCall === CLI_CALL ? 'run' : 'older';
}

// tsc keeps its record of what it compiled beside dist/, and writes nothing when only dist/ was deleted.
const DIST_DELETED = 'If dist/ was deleted by hand, run "npx tsc -b --force" and then "npm run build".';
const STILL_WORK = 'Nothing was started or stopped. "npm run stop" and "npm run logs" still work.';
const REFUSALS = {
  missing: 'AgentFactory is not built, and --no-build was passed. Run "npm run build" first.',
  noCli: `The compiled CLI is missing: a build is running, or the last one did not finish. Wait for it, or run "npm run build".\n${DIST_DELETED}\nNothing was started or stopped.`,
  unfinished: `The compiled code is not complete: a build is running, or the last one did not finish. Wait for it, or run "npm run build".\n${STILL_WORK}`,
  older: `This build is older than the script that starts it. Run "npm run build".\n${STILL_WORK}`,
};

/** `npm run build`, with its output on stderr so that it does not mix into a command's `--json`. */
function build() {
  const opts = { cwd: ROOT, stdio: ['inherit', 2, 2] };
  // Under npm its own script is known. Started that way there is no npm.cmd in between, which would
  // ask whether to end the batch job on Ctrl+C.
  const npm = process.env.npm_execpath;
  const done = npm?.endsWith('npm-cli.js')
    ? spawnSync(process.execPath, [npm, 'run', 'build'], opts)
    : spawnSync('npm run build', { ...opts, shell: true });
  return done.status === 0;
}

const load = () => import(pathToFileURL(cliEntry(ROOT)).href);

/** Carry out one `af` command and return its exit code. */
export async function launch(argv, deps = { look, build, load, say: console.error }) {
  let next = decide(argv, deps.look());
  if (next === 'build') {
    deps.say('AgentFactory is not built yet: running "npm run build"...');
    const built = deps.build();
    const state = deps.look();
    if (!built || !state.core) {
      deps.say(`${built ? 'The build wrote no compiled code.' : 'The build failed.'} Nothing was started.`);
      if (!state.core) deps.say(DIST_DELETED);
      return 1;
    }
    next = decide(argv, state);
  }
  if (next !== 'run') {
    deps.say(REFUSALS[next]);
    return 1;
  }
  let cli;
  try {
    cli = await deps.load();
  } catch (err) {
    deps.say(`The compiled CLI could not be loaded: ${err.message}\nRun "npm run build". Nothing was started or stopped.`);
    return 1;
  }
  try {
    return await cli.runCli(argv);
  } catch (err) {
    deps.say(`Error: ${err.message}`);
    return 1;
  }
}

// Only when started, not when a test imports it.
if (/[\\/]af\.mjs$/.test(process.argv[1] ?? '')) {
  const code = await launch(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
