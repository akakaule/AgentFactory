import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative } from 'node:path';
import type { RecordBaseCheckInput } from '@agentfactory/core';
import { runVerifyCommand, type VerifyRun, type VerifyRunOptions } from './verify.js';

type Git = (cwd: string, args: string[]) => Promise<string>;
export type BaseRun = Pick<RecordBaseCheckInput, 'outcome' | 'log'> & { reason: string | null; exitCode: number | null };

export const BASE_DIR_PREFIX = 'af-base-';

/** What the branch run in `worktree` can lean on that a new checkout lacks: every git-ignored file or
 *  folder, and packages in a parent folder, which Node finds from the worktree but not from temp. */
export async function setupOf(git: Git, worktree: string): Promise<string[]> {
  const ignored = await git(worktree, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z']);
  const setup = ignored.split('\0').filter((path) => path && posix.basename(path) !== '.npm-cache');
  const temp = realpathSync.native(tmpdir());
  for (let dir = dirname(worktree); dir !== dirname(dir); dir = dirname(dir)) {
    const rest = relative(dir, temp);
    const sharedWithTemp = !rest.startsWith('..') && !isAbsolute(rest);
    if (!sharedWithTemp && existsSync(join(dir, 'node_modules')) && !setup.includes('node_modules/')) setup.push('node_modules/');
  }
  return setup;
}

/**
 * Run the workspace's commands in `dir`, a new checkout of the base commit. A pass counts as it is:
 * nothing old can help it. A failure counts only when the commands made everything in `setup`
 * themselves; otherwise the missing setup may be the cause and nothing is shown.
 */
export async function runOnBase(o: Omit<VerifyRunOptions, 'cwd'> & { dir: string; installCommand: string | null; deadline: number;
  setup: string[]; git: Git; baseSha: string; headSha: string }): Promise<BaseRun> {
  const run = (command: string) => runVerifyCommand({ ...o, command, cwd: o.dir, timeoutMs: Math.max(1, o.deadline - Date.now()) });
  const notRun = (reason: string, r?: VerifyRun): BaseRun => ({ outcome: 'not_run', reason, exitCode: r?.exitCode ?? null, log: r?.log ?? '' });
  const ending = (r: VerifyRun) => r.status === 'timed_out' ? 'ran out of time' : r.status === 'errored' ? 'could not be started' : `failed with exit code ${r.exitCode}`;
  if (o.installCommand) {
    const installed = await run(o.installCommand);
    if (installed.status !== 'passed') return notRun(`the install command ${ending(installed)}`, installed);
  }
  const r = await run(o.command);
  if (r.status === 'passed') return { outcome: 'passed', reason: null, exitCode: r.exitCode, log: r.log };
  if (r.status !== 'failed') return notRun(`the verify command ${ending(r)}`, r);
  if (existsSync(join(o.dir, '.gitmodules'))) return notRun('submodules are not checked out in the base folder', r);
  const has = (sha: string, path: string) => o.git(o.dir, ['cat-file', '-e', `${sha}:${path}`]).then(() => true, () => false);
  const missing: string[] = [];
  for (const path of o.setup) {
    if (existsSync(join(o.dir, path))) continue;
    const parent = posix.dirname(path);
    // A folder of a package that only the branch has is no part of the base's setup.
    if (parent === '.' || await has(o.baseSha, parent) || !await has(o.headSha, parent)) missing.push(path);
  }
  return missing.length ? notRun(`missing in the base folder: ${missing.slice(0, 5).join(', ')}`, r)
    : { outcome: 'failed', reason: null, exitCode: r.exitCode, log: r.log };
}

/** Remove base folders whose process is gone: a crash in the middle of a run leaves one behind. */
export function removeAbandoned(): void {
  for (const name of readdirSync(tmpdir())) {
    const pid = name.startsWith(BASE_DIR_PREFIX) ? Number(name.slice(BASE_DIR_PREFIX.length).split('-')[0]) : 0;
    if (!pid) continue;
    try { process.kill(pid, 0); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      try { rmSync(join(tmpdir(), name), { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }
}
