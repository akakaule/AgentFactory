// How the root package.json starts `af`: it runs the compiled CLI, so the CLI and the core it loads
// come from one build. A checkout with nothing compiled in it is built first. Once anything compiled
// is there this script never builds: a board may be running from it, or a build may be at work on
// it. A plain script, because nothing is compiled yet when it first runs.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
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

/**
 * Whether any package has a folder with compiled output, the board's server and web client included.
 * A look that fails counts as yes: something may be there, and an error must not start a build.
 */
function hasOutput(root, list) {
  const packages = join(root, 'packages');
  try {
    return list(packages).some((name) => ['dist', 'server/dist', 'client/dist'].some(
      (dir) => lstatSync(join(packages, name, dir), { throwIfNoEntry: false }) !== undefined));
  } catch {
    return true;
  }
}

/**
 * What is compiled in the checkout at `root`. A compile that fails still writes its files, so the
 * entry files alone do not say that it finished. The version stamp does: `npm run build` removes it
 * first and writes it once the TypeScript compile is done. It says nothing about the web client,
 * which is built after it.
 */
export function look(root = ROOT, list = readdirSync) {
  const cli = existsSync(join(root, CLI_ENTRY));
  const core = existsSync(join(root, CORE_ENTRY));
  return {
    output: cli || core || hasOutput(root, list),
    core,
    cli,
    stamp: existsSync(join(root, STAMP)),
    cliCall: cli ? readCliCall(join(root, CLI_ENTRY)) : null,
  };
}

/**
 * What to do with the command: `run` it, `build` first, or refuse it for one of the reasons in
 * {@link refusal}. A bare `stop`, and `logs`, are tried on any compiled CLI, so a running stack can
 * still be stopped. A `stop` with anything beside it is not: an older CLI ignores what it does not
 * know, such as `--version`, and would stop the whole stack. Nor is `status`: it opens the database,
 * and opening it migrates it.
 */
export function decide(argv, { output, core, cli, stamp, cliCall }) {
  if (!output) return argv.includes('--no-build') ? 'noBuild' : 'build';
  if (cli && (argv[0] === 'logs' || (argv[0] === 'stop' && argv.length === 1))) return 'run';
  if (!core || !cli) return 'incomplete';
  if (!stamp) return 'noStamp';
  return cliCall === CLI_CALL ? 'run' : 'otherCall';
}

const missing = ({ core, cli }) => [core ? [] : CORE_ENTRY, cli ? [] : CLI_ENTRY].flat().join(', ');

// tsc keeps its record of what it compiled beside dist/, and writes nothing when only dist/ was deleted.
const DIST_DELETED = 'If files under a dist/ folder were deleted by hand, run "npx tsc -b --force" and then "npm run build".';
const NOT_FOUND = 'Needed to run the CLI and not found:';
const BUILD_AGAIN = 'If a build is running, wait for it. Otherwise run "npm run build".';
const NOTHING_DONE = 'Nothing was started or stopped.';
const STOP_AND_LOGS = '"npm run stop" (with no further arguments) and "npm run logs" are still tried.';

/** Why a command is refused. Each says what was found and leaves the cause open: it is not known. */
function refusal(why, state) {
  switch (why) {
    case 'noBuild':
      return 'Nothing is compiled in this checkout, and --no-build was passed. Run "npm run build" first.';
    case 'incomplete':
      return `${NOT_FOUND} ${missing(state)}\n${BUILD_AGAIN}\n${DIST_DELETED}\n${NOTHING_DONE}`;
    case 'noStamp':
      return `Nothing says that the compile finished: ${STAMP} was not found.\n${BUILD_AGAIN}\n${NOTHING_DONE} ${STOP_AND_LOGS}`;
    default: {
      const found = state.cliCall === null ? `No call number was found in ${CLI_ENTRY}` : `${CLI_ENTRY} names call number ${state.cliCall}`;
      return `${found}, and this script calls number ${CLI_CALL}. Run "npm run build".\n${NOTHING_DONE} ${STOP_AND_LOGS}`;
    }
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
  const logon = argv.includes('--logon'), root = deps.root ?? ROOT;
  const log = (msg) => {
    if (!logon) return;
    try { mkdirSync(join(root, '.agentfactory', 'logs'), { recursive: true }); appendFileSync(join(root, '.agentfactory', 'logs', 'logon.log'), `${new Date().toISOString()} ${String(msg).split(/\r?\n/)[0].trim()}\n`, 'utf8'); } catch { /* best-effort */ }
  };
  let state = deps.look();
  let next = decide(argv, state);
  if (next === 'build') {
    deps.say('Nothing is compiled in this checkout: running "npm run build"...');
    const built = deps.build();
    state = deps.look();
    const absent = missing(state);
    if (!built || absent) {
      deps.say(`"npm run build" ${built ? 'reported success' : 'did not succeed'}. Nothing was started.`);
      if (absent) deps.say(`${NOT_FOUND} ${absent}\n${DIST_DELETED}`);
      log(`"npm run build" ${built ? 'reported success' : 'did not succeed'}.`);
      return 1;
    }
    next = decide(argv, state);
  }
  if (next !== 'run') {
    const msg = refusal(next, state);
    deps.say(msg); log(msg);
    return 1;
  }
  let cli;
  try {
    cli = await deps.load();
    if (typeof cli.runCli !== 'function') throw new Error(`${CLI_ENTRY} has no runCli`);
  } catch (err) {
    deps.say(`The compiled CLI could not be used: ${err.message}\n${BUILD_AGAIN}\n${DIST_DELETED}\n${NOTHING_DONE}`);
    log(`The compiled CLI could not be used: ${err.message}`);
    return 1;
  }
  try {
    return await (logon ? cli.runCli(argv, root) : cli.runCli(argv));
  } catch (err) {
    deps.say(`Error: ${err.message}`); log(err.message);
    return 1;
  }
}

// Only when started, not when a test imports it.
if (/[\\/]af\.mjs$/.test(process.argv[1] ?? '')) {
  const code = await launch(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
