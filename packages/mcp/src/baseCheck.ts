import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative } from 'node:path';
import type { RecordBaseCheckInput } from '@agentfactory/core';
import { runVerifyCommand, type VerifyRun, type VerifyRunOptions } from './verify.js';

type Git = (cwd: string, args: string[]) => Promise<string>;
export type BaseRun = Pick<RecordBaseCheckInput, 'outcome' | 'log'> & { reason: string | null; exitCode: number | null };

export const BASE_DIR_PREFIX = 'af-base-';
export const INSTALL_TIMEOUT_MS = 15 * 60_000;
const MARKER = 'agentfactory-base.json';
// npm, pnpm or bun say at the start of a line that there is no such script, or Node did not find the file it was started with.
const NOT_STARTED = /^(?:npm (?:error|ERR!) missing script: |\s*\[?ERR_PNPM_NO_SCRIPT\b|error: Script not found ")|code: 'MODULE_NOT_FOUND',\s*requireStack: \[\]/im;

/** What the branch run in `worktree` had or made that a new checkout lacks: every git-ignored file or
 *  folder, and packages in a parent folder, which Node finds from the worktree but not from temp. */
export async function setupOf(git: Git, worktree: string): Promise<string[]> {
  const ignored = await git(worktree, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z']);
  const setup = ignored.split('\0').filter((path) => path && posix.basename(path) !== '.npm-cache');
  const temp = realpathSync.native(tmpdir());
  for (let dir = dirname(worktree); dir !== dirname(dir); dir = dirname(dir)) {
    const toTemp = relative(dir, temp); // a folder above temp too serves both runs
    if ((toTemp.startsWith('..') || isAbsolute(toTemp)) && existsSync(join(dir, 'node_modules')) && !setup.includes('node_modules/')) setup.push('node_modules/');
  }
  return setup;
}

/**
 * Run the workspace's commands in `dir`, a new checkout of the base commit. The result counts only for
 * that commit as it is, and a failure only when what the command starts is there and the commands made
 * everything in `setup` themselves: otherwise something else may be the cause and nothing is shown.
 * `timeoutMs` is for the verify command alone: the install has its own limit.
 */
export async function runOnBase(o: Omit<VerifyRunOptions, 'cwd'> & { dir: string; installCommand: string; installTimeoutMs?: number;
  setup: string[]; git: Git; baseSha: string; headSha: string }): Promise<BaseRun> {
  const notRun = (reason: string, r?: VerifyRun): BaseRun => ({ outcome: 'not_run', reason, exitCode: r?.exitCode ?? null, log: r?.log ?? '' });
  const ending = (r: VerifyRun) => r.status === 'timed_out' ? 'ran out of time' : r.status === 'errored' ? 'could not be started' : `failed with exit code ${r.exitCode}`;
  const isBase = async () => realpathSync.native(o.dir) === o.dir && await o.git(o.dir, ['rev-parse', 'HEAD']) === o.baseSha
    && !await o.git(o.dir, ['status', '--porcelain', '--untracked-files=no']);
  /** Which of `paths` only the task's commit has. */
  const onlyInHead = async (paths: string[]) => {
    if (!paths.length) return [];
    const has = async (sha: string) => new Set((await o.git(o.dir, ['ls-tree', '--name-only', '-z', sha, '--', ...paths])).split('\0'));
    const [inBase, inHead] = [await has(o.baseSha), await has(o.headSha)];
    return paths.filter((path) => inHead.has(path) && !inBase.has(path));
  };
  // Only a word with a `/` or a file ending is a path: the `test` of `npm test` is not the folder `test`.
  const words = o.command.split(/[\s"'`&|;<>()=]+/).map((w) => w.replaceAll('\\', '/')).filter((w) => /\/|\.[^./]+$/.test(w))
    .map((w) => posix.normalize(w).replace(/\/$/, ''));
  const added = await onlyInHead(words.filter((w) => /^[^-/.:][^:]*$|^\.[^./:]/.test(w)));
  if (added.length) return notRun(`the verify command needs what the base does not have: ${added.join(', ')}`);

  const installed = await runVerifyCommand({ ...o, command: o.installCommand, cwd: o.dir, timeoutMs: o.installTimeoutMs ?? INSTALL_TIMEOUT_MS });
  if (installed.status !== 'passed') return notRun(`the install command ${ending(installed)}`, installed);
  if (!await isBase()) return notRun('the install command changed the base folder', installed);
  const r = await runVerifyCommand({ ...o, cwd: o.dir });
  if (r.status !== 'passed' && r.status !== 'failed') return notRun(`the verify command ${ending(r)}`, r);
  if (!await isBase()) return notRun('the verify command changed the base folder', r);
  if (r.status === 'passed') return { outcome: 'passed', reason: null, exitCode: r.exitCode, log: r.log };
  if ([126, 127, 9009].includes(r.exitCode ?? 0) || NOT_STARTED.test(r.log)) return notRun('what the verify command starts was not found', r);
  if (existsSync(join(o.dir, '.gitmodules'))) return notRun('submodules are not checked out in the base folder', r);
  const absent = o.setup.filter((path) => !existsSync(join(o.dir, path)));
  // A folder of a package that only the branch has is no part of the base's setup.
  const newFolders = new Set(await onlyInHead([...new Set(absent.map((path) => posix.dirname(path)).filter((d) => d !== '.'))]));
  const missing = absent.filter((path) => !newFolders.has(posix.dirname(path)));
  return missing.length ? notRun(`missing in the base folder: ${missing.slice(0, 5).join(', ')}`, r)
    : { outcome: 'failed', reason: null, exitCode: r.exitCode, log: r.log };
}

/** A new folder in the temp folder, with a marker file that proves later that we made it. */
export function makeOwnedDir(prefix: string): string {
  const id = randomBytes(6).toString('hex');
  const path = join(realpathSync.native(tmpdir()), prefix + id);
  mkdirSync(path, { mode: 0o700 }); // a private checkout is not for other users of the computer
  writeFileSync(join(path, MARKER), JSON.stringify({ path, id }));
  return path;
}

/** Whether `path` is a real folder with our marker for exactly this path, and holds only what we put there. */
function isOwned(path: string): boolean {
  try {
    const id = path.slice(-12);
    return lstatSync(path).isDirectory() && realpathSync.native(path) === path && lstatSync(join(path, MARKER)).isFile()
      && readFileSync(join(path, MARKER), 'utf8') === JSON.stringify({ path, id })
      && readdirSync(path).every((entry) => entry === MARKER || (entry === 'tree' && lstatSync(join(path, entry)).isDirectory()));
  } catch { return false; }
}

const named = new Set<string>();
/** Delete `path` when it is ours. Anything else stays, is named once in the log, and gives false. */
export function removeOwned(path: string): boolean {
  if (isOwned(path)) {
    try { rmSync(path, { recursive: true, force: true }); } catch { /* best-effort */ }
    return true;
  }
  if (!named.has(path)) console.error(`[agentfactory] left alone, not known as our own folder: ${path}`);
  named.add(path);
  return false;
}

/** Remove base folders of ours whose process is gone, which a crash leaves behind. */
export function removeAbandoned(): void {
  const temp = realpathSync.native(tmpdir());
  for (const name of readdirSync(temp).filter((n) => n.startsWith(BASE_DIR_PREFIX))) {
    const path = join(temp, name);
    const pid = /^af-base-(\d+)-[0-9a-f]{12}$/.exec(name)?.[1];
    try { if (pid) { process.kill(Number(pid), 0); continue; } } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
    removeOwned(path);
  }
}
