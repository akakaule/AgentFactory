import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The version of the AgentFactory build a process runs (docs/versioning.md). The version lives only
 * in the release tag, `vX.Y.Z`. `npm run build` asks git to describe the checkout and stamps the
 * answer next to core's compiled output; every process reads that stamp once, as it loads core, and
 * reports it for as long as it runs. So the number is the build a process actually holds: a checkout
 * that was pulled but not rebuilt, or a process that was not restarted, still reports the old one.
 *
 * Versions are compared as text (is this supervisor on the board's build?), so the same commit must
 * read the same on every machine, and a build that is not exactly a commit must not read like one.
 *
 * Not the board's change signal (`getVersion()`), which says when the data last changed.
 */

/** What a build that was given no version reports. Shown as "unversioned build". */
export const UNVERSIONED = '0.0.0';

/** Set on the build to choose the version yourself, for example where the checkout has no git history. */
export const BUILD_VERSION_ENV = 'AGENTFACTORY_BUILD_VERSION';

/** The stamp's file name, beside core's compiled output. */
export const STAMP_NAME = 'build-version.json';

/** Three numbers with an optional suffix, with or without the tag's leading `v`. */
const VERSION = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/**
 * Which tags git may describe a checkout from: release tags only, exactly `vX.Y.Z`. The first
 * pattern takes every tag that begins like one. The excluded ones hold something other than digits
 * and dots (`v0.2.0rc1`, `v0.2.0-rc.1`) or a fourth part (`v0.1.0.1`). A tag that is passed over
 * leaves the nearest release tag behind it to describe the checkout.
 */
const RELEASE_TAGS = ['--match', 'v[0-9]*.[0-9]*.[0-9]*', '--exclude', 'v*[!0-9.]*', '--exclude', 'v*.*.*.*'];

/**
 * Digits of the commit id in the version of a build made after a tag. Left to itself git chooses the
 * length from the number of objects a clone holds and from `core.abbrev`, so two machines would name
 * one commit differently. Twelve is never ambiguous in practice, so git does not lengthen it either.
 */
const COMMIT_DIGITS = 12;

/** Variables that point git at another repository than the one the folder it runs in belongs to. */
const GIT_REPOSITORY_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'];

/**
 * This module's own file, or null where it has none: a test runner that emulates a browser loads
 * it from a URL that is not a file. Loading core must never fail over the version.
 */
function moduleFile(): string | null {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return null;
  }
}

const MODULE_FILE = moduleFile();

/** The stamp of the build this module belongs to: beside core's compiled output. */
const STAMP_FILE = MODULE_FILE === null ? null : join(dirname(MODULE_FILE), STAMP_NAME);

/**
 * The checkout this build belongs to. This module lies at `<checkout>/packages/core/dist/` (or
 * `src/`, when a test loads the source). Null where the module is no file.
 */
export function checkoutRoot(): string | null {
  return MODULE_FILE === null ? null : resolve(dirname(MODULE_FILE), '..', '..', '..');
}

/**
 * Turns a release tag, or what git describes a checkout as, into a version: `v0.1.0` → `0.1.0`,
 * `v0.1.0-3-g1a2b3c4d5e6f` (three commits after the tag) → `0.1.0-3-g1a2b3c4d5e6f`, and either with
 * `-dirty` for a checkout with uncommitted changes. Null for anything else.
 */
export function normalizeVersion(text: string | null | undefined): string | null {
  return VERSION.exec(text?.trim() ?? '')?.[1] ?? null;
}

type RunGit = (args: string[], cwd: string, env: Record<string, string | undefined>) => string;

const runGit: RunGit = (args, cwd, env) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });

/** Whether two paths name the same folder, whatever their spelling (links, short names, letter case). */
function samePath(a: string, b: string): boolean {
  const real = (path: string): string => {
    try {
      return realpathSync.native(path);
    } catch {
      return resolve(path);
    }
  };
  return process.platform === 'win32' ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b);
}

/**
 * What `git describe` says about the checkout whose top folder is `root`, or null when it cannot
 * say: no release tag reachable (none cut yet, or a shallow clone that did not fetch it), no git,
 * or `root` is not the top of a checkout of its own. Git looks upward for a repository, and the
 * environment can point it at another one: neither may lend this build a version, so a source tree
 * without history that lies inside some other repository stays unversioned.
 *
 * `--dirty` marks a checkout with uncommitted changes to tracked files; files git does not track,
 * such as the local config files, do not count.
 */
export function describeCheckout(root: string, env: Record<string, string | undefined> = process.env, run: RunGit = runGit): string | null {
  try {
    const own = { ...env };
    for (const key of Object.keys(own)) if (GIT_REPOSITORY_ENV.includes(key.toUpperCase())) delete own[key];
    if (!samePath(run(['rev-parse', '--show-toplevel'], root, own).trim(), root)) return null;
    return run(['describe', '--tags', `--abbrev=${COMMIT_DIGITS}`, '--dirty', ...RELEASE_TAGS], root, own).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The version a build made now gets: `AGENTFACTORY_BUILD_VERSION` when it holds a version, else what
 * git describes the checkout as, else {@link UNVERSIONED}. It never throws: a build goes on unversioned.
 */
export function resolveBuildVersion(opts: {
  root?: string;
  env?: Record<string, string | undefined>;
  describe?: (root: string) => string | null;
} = {}): string {
  const env = opts.env ?? process.env;
  const root = opts.root ?? checkoutRoot();
  const describe = opts.describe ?? ((r: string) => describeCheckout(r, env));
  return normalizeVersion(env[BUILD_VERSION_ENV]) ?? (root === null ? null : normalizeVersion(describe(root))) ?? UNVERSIONED;
}

/**
 * The folders that hold a build's compiled code in the checkout at `root`: each package's `dist`,
 * and the board's `web/server/dist`. The client bundle (`web/client/dist`) is not among them: it is
 * built after the stamp, and no process runs it.
 */
export function compiledDirs(root: string | null = checkoutRoot()): string[] {
  if (root === null) return [];
  const packages = join(root, 'packages');
  try {
    return readdirSync(packages).flatMap((name) => [join(packages, name, 'dist'), join(packages, name, 'server', 'dist')]);
  } catch {
    return [];
  }
}

/** Whether a compiled file under one of `dirs` was written after `since`. A folder that is missing holds none. */
function compiledAfter(since: number, dirs: readonly string[]): boolean {
  const pending = [...dirs];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.name.endsWith('.js')) {
        try {
          if (statSync(path).mtimeMs > since) return true;
        } catch {
          // removed meanwhile
        }
      }
    }
  }
  return false;
}

/** Stamp a build with its version. `npm run build` does this as soon as the code is compiled. */
export function writeBuildStamp(version: string, file: string | null = STAMP_FILE): void {
  if (file === null) throw new Error('this build has no place for a version stamp');
  writeFileSync(file, JSON.stringify({ version }) + '\n');
}

/**
 * The version a build was stamped with. {@link UNVERSIONED} when it was never stamped, the stamp is
 * damaged, or code in `compiled` was compiled after the stamp was written: only `npm run build`
 * stamps, so after `tsc -b` alone the stamp would name a build that is no longer the code beside it.
 */
export function readBuildStamp(
  file: string | null = STAMP_FILE,
  compiled: readonly string[] = file !== null && file === STAMP_FILE ? compiledDirs() : [],
): string {
  try {
    if (file === null) return UNVERSIONED;
    const stamp = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown };
    const version = typeof stamp.version === 'string' ? normalizeVersion(stamp.version) : null;
    if (version === null || compiledAfter(statSync(file).mtimeMs, compiled)) return UNVERSIONED;
    return version;
  } catch {
    return UNVERSIONED;
  }
}

// Read once, as the process loads this build, and never again: a later rebuild must not change what
// a process that still runs the old code says about itself.
const LOADED = readBuildStamp();

/** The version of the build this process runs. */
export function buildVersion(): string {
  return LOADED;
}

/** A version as people read it: the placeholder of an unversioned build is named, not shown. */
export function versionLabel(version: string): string {
  return version === UNVERSIONED ? 'unversioned build' : version;
}

/**
 * One line for a supervisor's startup log when it and the board are different builds. Null when
 * they are the same build, or the board did not say (a board from before it reported one).
 */
export function buildMismatchNote(board: string | null | undefined, own: string = buildVersion()): string | null {
  if (!board || board === own) return null;
  return `this build is ${versionLabel(own)} and the board is ${versionLabel(board)}: pull, rebuild and restart whichever is behind`;
}
