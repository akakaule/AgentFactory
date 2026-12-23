// How the root package.json starts `af`: it runs the compiled CLI, so the CLI and the core it loads
// come from one build. A checkout with nothing compiled in it is built first. Once anything compiled
// is there this script never builds: a board may be running from it, or a build may be at work on
// it. A plain script, because nothing is compiled yet when it first runs.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI_ENTRY = 'packages/cli/dist/index.js';
const CORE_ENTRY = 'packages/core/dist/index.js';
const STAMP = 'packages/core/dist/build-version.json';

/** How this script calls the CLI. The CLI names the same number (src/index.ts); change both together. */
export const CLI_CALL = 1;

/** The number in a CLI entry file, or null for one that names none. Read as text: nothing is loaded. */
export function readCliCall(file) {
  const found = /^export const CLI_CALL = (\d+);/m.exec(readFileSync(file, 'utf8'));
  return found ? Number(found[1]) : null;
}

/** Whether any package has a folder with compiled output, the board's server and web client included. */
function hasOutput(root) {
  const packages = join(root, 'packages');
  if (!existsSync(packages)) return false;
  return readdirSync(packages).some((name) =>
    ['dist', 'server/dist', 'client/dist'].some((dir) => existsSync(join(packages, name, dir))));
}

/**
 * What is compiled in the checkout at `root`. A compile that fails still writes its files, so the
 * entry files alone do not say that it finished. The version stamp does: `npm run build` removes it
 * first and writes it once the TypeScript compile is done. It says nothing about the web client,
 * which is built after it.
 */
export function look(root = ROOT) {
  const cli = existsSync(join(root, CLI_ENTRY));
  return {
    output: hasOutput(root),
    core: existsSync(join(root, CORE_ENTRY)),
    cli,
    stamp: existsSync(join(root, STAMP)),
    cliCall: cli ? readCliCall(join(root, CLI_ENTRY)) : null,
  };
}

/**
 * What to do with the command: `run` it, `build` first, or refuse it for one of the reasons in
 * {@link refusal}. `stop` and `logs` are tried on any compiled CLI, so a running stack can still be
 * stopped. `status` is not: it opens the database, and opening it migrates it.
 */
export function decide(argv, { output, core, cli, stamp, cliCall }) {
  if (!output) return argv.includes('--no-build') ? 'noBuild' : 'build';
  if (cli && (argv[0] === 'stop' || argv[0] === 'logs')) return 'run';
  if (!core || !cli) return 'incomplete';
  if (!stamp) return 'noStamp';
  return cliCall === CLI_CALL ? 'run' : 'otherCall';
}

const missing = ({ core, cli }) => [core ? [] : CORE_ENTRY, cli ? [] : CLI_ENTRY].flat().join(', ');

// tsc keeps its record of what it compiled beside dist/, and writes nothing when only dist/ was deleted.
const DIST_DELETED = 'If files under a dist/ folder were deleted by hand, run "npx tsc -b --force" and then "npm run build".';
const BUILD_AGAIN = 'If a build is running, wait for it. Otherwise run "npm run build".';
const NOTHING_DONE = 'Nothing was started or stopped.';
const STOP_AND_LOGS = '"npm run stop" and "npm run logs" work if the compiled CLI can be loaded.';

/** Why a command is refused. Each says what was found and leaves the cause open: it is not known. */
function refusal(why, state) {
  switch (why) {
    case 'noBuild':
      return 'Nothing is compiled in this checkout, and --no-build was passed. Run "npm run build" first.';
    case 'incomplete':
      return `The compiled code is not complete. Missing: ${missing(state)}\n${BUILD_AGAIN}\n${DIST_DELETED}\n${NOTHING_DONE}`;
    case 'noStamp':
      return `Nothing says that the compile finished: ${STAMP} is missing.\n${BUILD_AGAIN}\n${NOTHING_DONE} ${STOP_AND_LOGS}`;
    default:
      return `The compiled CLI and the script that starts it are from different versions. Run "npm run build".\n${NOTHING_DONE} ${STOP_AND_LOGS}`;
  }
}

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

const load = () => import(pathToFileURL(join(ROOT, CLI_ENTRY)).href);

/** Carry out one `af` command and return its exit code. */
export async function launch(argv, deps = { look, build, load, say: console.error }) {
  let state = deps.look();
  let next = decide(argv, state);
  if (next === 'build') {
    deps.say('Nothing is compiled in this checkout: running "npm run build"...');
    const built = deps.build();
    state = deps.look();
    const absent = missing(state);
    if (!built || absent) {
      deps.say(`"npm run build" ${built ? 'reported success' : 'did not succeed'}. Nothing was started.`);
      if (absent) deps.say(`Missing: ${absent}\n${DIST_DELETED}`);
      return 1;
    }
    next = decide(argv, state);
  }
  if (next !== 'run') {
    deps.say(refusal(next, state));
    return 1;
  }
  let cli;
  try {
    cli = await deps.load();
  } catch (err) {
    deps.say(`The compiled CLI could not be loaded: ${err.message}\n${BUILD_AGAIN}\n${DIST_DELETED}\n${NOTHING_DONE}`);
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
