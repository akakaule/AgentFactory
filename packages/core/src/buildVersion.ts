import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The version of the AgentFactory build a process runs (docs/versioning.md). The version lives only
 * in the release tag, `vX.Y.Z`. `npm run build` asks git to describe the checkout and stamps the
 * answer next to core's compiled output; every process reads that stamp once, as it loads core, and
 * reports it for as long as it runs. So the number is the build a process actually holds: a checkout
 * that was pulled but not rebuilt, or a process that was not restarted, still reports the old one.
 *
 * Not the board's change signal (`getVersion()`), which says when the data last changed.
 */

/** What a build that was given no version reports. Shown as "unversioned build". */
export const UNVERSIONED = '0.0.0';

/** Set on the build to choose the version yourself, for example where the checkout has no git history. */
export const BUILD_VERSION_ENV = 'AGENTFACTORY_BUILD_VERSION';

/** Three numbers with an optional suffix, with or without the tag's leading `v`. */
const VERSION = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** Tags git may describe a checkout with: release tags only, so a tag of another kind is passed over. */
const RELEASE_TAGS = 'v[0-9]*.[0-9]*.[0-9]*';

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
const STAMP_FILE = MODULE_FILE === null ? null : join(dirname(MODULE_FILE), 'build-version.json');

/**
 * Turns a release tag, or what git describes a checkout as, into a version: `v0.1.0` → `0.1.0`,
 * `v0.1.0-3-gabc1234` (three commits after the tag) → `0.1.0-3-gabc1234`. Null for anything else.
 */
export function normalizeVersion(text: string | null | undefined): string | null {
  return VERSION.exec(text?.trim() ?? '')?.[1] ?? null;
}

type RunGit = (args: string[], cwd: string, env: Record<string, string | undefined>) => string;

const runGit: RunGit = (args, cwd, env) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });

/**
 * What `git describe` says about the checkout `dir` lies in, or null when it cannot say: no release
 * tag reachable (none cut yet, or a shallow clone that did not fetch it), no checkout, no git.
 */
export function describeCheckout(dir: string, env: Record<string, string | undefined> = process.env, run: RunGit = runGit): string | null {
  try {
    return run(['describe', '--tags', '--match', RELEASE_TAGS], dir, env).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The version a build made now gets: `AGENTFACTORY_BUILD_VERSION` when it holds a version, else what
 * git describes the checkout as, else {@link UNVERSIONED}. It never throws: a build goes on unversioned.
 */
export function resolveBuildVersion(opts: {
  dir?: string;
  env?: Record<string, string | undefined>;
  describe?: (dir: string) => string | null;
} = {}): string {
  const env = opts.env ?? process.env;
  const dir = opts.dir ?? (MODULE_FILE === null ? process.cwd() : dirname(MODULE_FILE));
  const describe = opts.describe ?? ((d: string) => describeCheckout(d, env));
  return normalizeVersion(env[BUILD_VERSION_ENV]) ?? normalizeVersion(describe(dir)) ?? UNVERSIONED;
}

/** Stamp a build with its version. `npm run build` does this as its last step. */
export function writeBuildStamp(version: string, file: string | null = STAMP_FILE): void {
  if (file === null) throw new Error('this build has no place for a version stamp');
  writeFileSync(file, JSON.stringify({ version }) + '\n');
}

/** The version a build was stamped with; {@link UNVERSIONED} when it was never stamped or the stamp is damaged. */
export function readBuildStamp(file: string | null = STAMP_FILE): string {
  try {
    if (file === null) return UNVERSIONED;
    const stamp = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown };
    return (typeof stamp.version === 'string' ? normalizeVersion(stamp.version) : null) ?? UNVERSIONED;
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
