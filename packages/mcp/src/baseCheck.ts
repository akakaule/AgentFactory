import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative } from 'node:path';
import type { RecordBaseCheckInput } from '@agentfactory/core';
import { runVerifyCommand, type VerifyRun, type VerifyRunOptions } from './verify.js';

type Git = (cwd: string, args: string[]) => Promise<string>;
export type BaseRun = Pick<RecordBaseCheckInput, 'outcome' | 'log'> & { reason: string | null; exitCode: number | null };

export const BASE_DIR_PREFIX = 'af-base-';
export const INSTALL_TIMEOUT_MS = 15 * 60_000;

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
 * Run the workspace's commands in `dir`, a new checkout of the base commit. A pass counts as it is:
 * nothing old can help it. A failure counts only when the commands made everything in `setup`
 * themselves; otherwise, or when the branch had no setup (null) and nothing was installed here, missing
 * setup may be the cause and nothing is shown. `timeoutMs` is for the verify command alone: the install has its own limit.
 */
export async function runOnBase(o: Omit<VerifyRunOptions, 'cwd'> & { dir: string; installCommand: string | null; installTimeoutMs?: number;
  setup: string[] | null; git: Git; baseSha: string; headSha: string }): Promise<BaseRun> {
  const notRun = (reason: string, r: VerifyRun): BaseRun => ({ outcome: 'not_run', reason, exitCode: r.exitCode, log: r.log });
  const ending = (r: VerifyRun) => r.status === 'timed_out' ? 'ran out of time' : r.status === 'errored' ? 'could not be started' : `failed with exit code ${r.exitCode}`;
  if (o.installCommand) {
    const installed = await runVerifyCommand({ ...o, command: o.installCommand, cwd: o.dir, timeoutMs: o.installTimeoutMs ?? INSTALL_TIMEOUT_MS });
    if (installed.status !== 'passed') return notRun(`the install command ${ending(installed)}`, installed);
  }
  const r = await runVerifyCommand({ ...o, cwd: o.dir });
  if (r.status === 'passed') return { outcome: 'passed', reason: null, exitCode: r.exitCode, log: r.log };
  if (r.status !== 'failed') return notRun(`the verify command ${ending(r)}`, r);
  if (!o.setup && !o.installCommand) return notRun('nothing is installed or built in the task folder, so setup may be missing', r);
  if (existsSync(join(o.dir, '.gitmodules'))) return notRun('submodules are not checked out in the base folder', r);
  const foldersOf = async (sha: string) => new Set((await o.git(o.dir, ['ls-tree', '-r', '-d', '--name-only', '-z', sha])).split('\0'));
  const [inBase, inHead] = [await foldersOf(o.baseSha), await foldersOf(o.headSha)];
  // A folder of a package that only the branch has is no part of the base's setup.
  const onlyInHead = (folder: string) => inHead.has(folder) && !inBase.has(folder);
  const missing = (o.setup ?? []).filter((path) => !existsSync(join(o.dir, path)) && !onlyInHead(posix.dirname(path)));
  return missing.length ? notRun(`missing in the base folder: ${missing.slice(0, 5).join(', ')}`, r)
    : { outcome: 'failed', reason: null, exitCode: r.exitCode, log: r.log };
}

/** Remove base folders whose process is gone, which a crash leaves behind: only our own name and layout. */
export function removeAbandoned(): void {
  for (const name of readdirSync(tmpdir())) {
    const pid = Number(/^af-base-(\d+)-[A-Za-z0-9]{6}$/.exec(name)?.[1]);
    if (!pid) continue;
    try { process.kill(pid, 0); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      try { if (readdirSync(join(tmpdir(), name)).every((entry) => entry === 'tree')) rmSync(join(tmpdir(), name), { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }
}
