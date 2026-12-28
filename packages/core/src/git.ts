import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NotFoundError, ValidationError } from './errors.js';
import { gitAuthEnv, type GitAuth } from './gitAuth.js';
import { killProcessTree } from './supervisorRuntime.js';

/** Environment/repo problems the human must fix (mapped to 422), as opposed to bad input. */
export class GitError extends Error { name = 'GitError'; }
/** Git was stopped because its time ran out: says nothing about what it was asked. */
export class GitTimeoutError extends GitError {}

export interface BranchDiff { baseRef: string; diff: string; commits: number; headSha?: string; baseSha?: string; }

// Branch refs arrive as agent-submitted link labels — untrusted. They're passed to git
// as a single argv token (execFile, no shell) and interpolated into a '+<ref>:refs/...'
// refspec, so the guard rejects exactly what would break that or inject: a leading '-'
// (option injection), '..'/'@{' (revision ranges / reflog peel), and the characters git
// itself forbids in a ref name — whitespace, control/DEL, and ': ? * [ \ ^ ~'. Everything
// else git permits passes, so real-world branches with '&', '(', ')', or non-ASCII letters
// (e.g. 'mængder') diff correctly instead of stranding on a too-narrow ASCII allowlist.
const SAFE_REF = /^(?!-)(?!.*\.\.)(?!.*@\{)[^\x00-\x20\x7f:?*[\\^~]+$/;

/** Whether `ref` passes the SAFE_REF guard (safe as one git argv token / refspec component). */
export function isSafeRef(ref: string): boolean {
  return SAFE_REF.test(ref);
}

/**
 * A branch-kind link's label is the display string an agent submits. By convention it
 * starts with the bare branch ref, but agents sometimes decorate it with a trailing
 * annotation, e.g. `feature/AF-18-... (PR 4703 source — conflict fix pushed here)`. The
 * whole label must never reach git as a ref (it fails SAFE_REF and strands the diff /
 * auto-review). Recover the leading whitespace-delimited token, returning it only if it
 * is a safe ref; else null (callers decide whether to surface the bad label or skip).
 */
export function refFromLabel(label: string): string | null {
  const head = label.trim().split(/\s+/)[0] ?? '';
  return SAFE_REF.test(head) ? head : null;
}

// The 32 MiB output cap makes oversized diffs return HTTP 422; GIT_OPTIONAL_LOCKS=0 disables optional Git locking.
const MAX_DIFF_BYTES = 32 * 1024 * 1024;

interface RunGitOptions {
  /** End git and everything it started after this many ms (result: `timedOut`). Unset = no limit, as for local-only calls. */
  timeoutMs?: number;
  /** Extra environment, e.g. to forbid credential prompts on a network call. */
  env?: Record<string, string>;
}

/** Network git calls on a request path must never wait on a human: no terminal or GCM prompts. */
const NON_INTERACTIVE_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const REMOTE_HEAD_TIMEOUT_MS = 15_000;
/** A fetch moves objects, so it gets longer than ls-remote — but never forever. */
const FETCH_TIMEOUT_MS = 120_000;

function runGit(repoPath: string, args: string[], opts: RunGitOptions = {}): Promise<{ ok: boolean; stdout: string; timedOut?: boolean; stderr?: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: repoPath, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      detached: opts.timeoutMs !== undefined && process.platform !== 'win32', // its own process group, which killProcessTree ends
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...opts.env },
    });
    const out: Buffer[] = [], err: Buffer[] = [];
    const end = (settle: () => void) => { clearTimeout(timer); settle(); };
    const stop = (settle: () => void) => { killProcessTree(child, 'SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); end(settle); };
    const timer = opts.timeoutMs === undefined ? undefined
      : setTimeout(() => stop(() => resolve({ ok: false, stdout: '', timedOut: true })), opts.timeoutMs);
    const collect = (into: Buffer[], full: () => void) => {
      let size = 0;
      return (chunk: Buffer) => { if ((size += chunk.length) > MAX_DIFF_BYTES) full(); else into.push(chunk); };
    };
    child.stdout.on('data', collect(out, () => stop(() => reject(new GitError('diff too large to display')))));
    child.stderr.on('data', collect(err, () => {})); // messages beyond the limit are dropped, the answer still counts
    // existsSync(repoPath) ran before any spawn, so ENOENT can only mean the binary.
    child.on('error', (e: NodeJS.ErrnoException) => end(() => (e.code === 'ENOENT' ? reject(new GitError('git executable not found')) : resolve({ ok: false, stdout: '', stderr: e.message }))));
    child.on('close', (code) => end(() => resolve(code === 0 ? { ok: true, stdout: Buffer.concat(out).toString('utf8') } : { ok: false, stdout: '', stderr: Buffer.concat(err).toString('utf8') })));
  });
}

export async function resolveBaseRef(repoPath: string): Promise<string> {
  if (!existsSync(repoPath)) throw new GitError(`repository path does not exist: ${repoPath}`);
  if (!(await runGit(repoPath, ['rev-parse', '--git-dir'])).ok) {
    throw new GitError(`not a git repository: ${repoPath}`);
  }
  const originHead = await runGit(repoPath, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (originHead.ok) return originHead.stdout.trim().replace(/^refs\/remotes\//, '');
  for (const name of ['main', 'master']) {
    if ((await runGit(repoPath, ['rev-parse', '--verify', '--quiet', name])).ok) return name;
  }
  throw new GitError('cannot determine default branch (no origin/HEAD, main, or master)');
}

/**
 * Fetch one branch from origin into its remote-tracking ref (refs/remotes/origin/<ref>) so a ref
 * that isn't in the local store — a teammate's PR head — becomes resolvable for branchDiff (which is
 * then called with `origin/<ref>`). Force-updates the tracking ref (`+`) so a force-pushed PR head
 * still lands. SAFE_REF-guarded: `ref` is an untrusted, branch-link-sourced value.
 *
 * The fetch SOURCE is qualified to `refs/heads/<ref>` (a bare ref is a branch name). Without this a
 * pseudo-ref like `@` or `HEAD` would make `git fetch origin <ref>` resolve the remote's default
 * HEAD instead of the submitted PR head — the diff would then silently compare the default branch
 * against itself and report a clean review. Qualifying makes such a ref a (non-existent) branch
 * name, so the fetch fails loudly rather than reviewing the wrong thing.
 */
export async function fetchRemoteRef(repoPath: string, ref: string, opts: { timeoutMs?: number; auth?: GitAuth | null } = {}): Promise<void> {
  if (!SAFE_REF.test(ref)) throw new ValidationError(`invalid branch ref: ${ref}`);
  if (!existsSync(repoPath)) throw new GitError(`repository path does not exist: ${repoPath}`);
  const src = ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
  // A network call on the reviewer's tick and the board's diff route: it never waits on a credential
  // prompt and gives up on a hung origin, so one stalled remote can't freeze reviewing or a request.
  const r = await runGit(repoPath, ['fetch', '--quiet', 'origin', `+${src}:refs/remotes/origin/${ref}`],
    { timeoutMs: opts.timeoutMs ?? FETCH_TIMEOUT_MS, env: { ...NON_INTERACTIVE_ENV, ...(opts.auth ? gitAuthEnv(opts.auth, process.env) : {}) } });
  if (r.timedOut) throw new GitTimeoutError(`git fetch timed out for origin ${ref}`);
  if (!r.ok) throw new GitError(`git fetch failed for origin ${ref}`);
}

/** Merge-base diff of a branch against the repo's default branch. */
export async function branchDiff(repoPath: string, branch: string): Promise<BranchDiff> {
  if (!SAFE_REF.test(branch)) throw new ValidationError(`invalid branch ref: ${branch}`);
  const baseRef = await resolveBaseRef(repoPath);
  const exists = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${branch}^{commit}`]);
  if (!exists.ok) throw new NotFoundError(`branch not found in repository: ${branch}`);
  const base = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseRef}^{commit}`]);
  if (!base.ok) throw new GitError(`cannot resolve base commit: ${baseRef}`);
  const headSha = exists.stdout.trim();
  const baseSha = base.stdout.trim();
  const diff = await runGit(repoPath, [
    '-c', 'core.quotepath=false',
    'diff', '--no-color', '--no-ext-diff', '--find-renames',
    '--end-of-options', `${baseSha}...${headSha}`, '--',
  ]);
  if (!diff.ok) throw new GitError(`git diff failed for ${baseRef}...${branch}`);
  const count = await runGit(repoPath, ['rev-list', '--count', '--end-of-options', `${baseSha}..${headSha}`, '--']);
  if (!count.ok) throw new GitError(`git rev-list failed for ${baseRef}..${branch}`);
  return { baseRef, diff: diff.stdout, commits: parseInt(count.stdout.trim(), 10) || 0, headSha, baseSha };
}

/** What `remoteBranchHead` saw: the branch's head on origin, or why it could not be read. */
export interface RemoteHead { headSha: string | null; error: string | null; }

/**
 * Observe a branch's current head on origin (`git ls-remote`, nothing fetched) — the approve-time
 * refresh that tells a reviewed submission from a later push. Never throws for an unreachable or
 * misconfigured remote: the failure is returned so the board can show unknown freshness. With a
 * resolved workspace credential the bare origin URL is queried with an `http.extraheader` (the
 * inherited key is reset first so an injected header cannot be sent twice). It runs on the approve
 * request path, so it never prompts for credentials and gives up after `timeoutMs` — a hung origin
 * reads as unknown freshness instead of approving long after the client gave up.
 */
export async function remoteBranchHead(repoPath: string, branch: string, auth: { remoteUrl: string; configKey: string; configValue: string } | null = null, opts: { timeoutMs?: number } = {}): Promise<RemoteHead> {
  if (!SAFE_REF.test(branch)) return { headSha: null, error: `branch ref is not checkable: ${branch}` };
  if (!existsSync(repoPath)) return { headSha: null, error: `repository path does not exist: ${repoPath}` };
  const env = auth ? { ...NON_INTERACTIVE_ENV, ...gitAuthEnv(auth, process.env) } : NON_INTERACTIVE_ENV;
  let r: { ok: boolean; stdout: string; timedOut?: boolean };
  try {
    r = await runGit(repoPath, ['ls-remote', '--heads', '--end-of-options', auth ? auth.remoteUrl : 'origin', `refs/heads/${branch}`],
      { timeoutMs: opts.timeoutMs ?? REMOTE_HEAD_TIMEOUT_MS, env });
  } catch (err) {
    return { headSha: null, error: (err as Error).message };
  }
  if (r.timedOut) return { headSha: null, error: 'origin timed out' };
  if (!r.ok) return { headSha: null, error: 'origin unreachable' };
  const sha = r.stdout.trim().split(/\s+/)[0] ?? '';
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return { headSha: null, error: `branch ${branch} is not on origin` };
  return { headSha: sha, error: null };
}

/**
 * The diff of one recorded revision — `base..head` exactly as submitted — so the reviewed snapshot
 * stays reproducible after the branch moved or the worktree was removed. Both ids must be full SHAs
 * (they come from task_submission, never from a request). With a `deadline` (epoch ms, for all calls
 * together) a git that is still busy then is stopped: GitTimeoutError, never "not found".
 */
export async function revisionDiff(repoPath: string, baseSha: string, headSha: string, opts: { deadline?: number } = {}): Promise<BranchDiff> {
  const run = async (args: string[]) => {
    const r = await runGit(repoPath, args, opts.deadline === undefined ? {} : { timeoutMs: Math.max(1, opts.deadline - Date.now()) });
    if (r.timedOut) throw new GitTimeoutError('git took too long');
    return r;
  };
  const sha = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
  if (!sha.test(baseSha) || !sha.test(headSha)) throw new ValidationError('revision diff needs full commit SHAs');
  if (!existsSync(repoPath)) throw new GitError(`repository path does not exist: ${repoPath}`);
  for (const id of [baseSha, headSha]) {
    const has = await run(['cat-file', '-e', '--end-of-options', `${id}^{commit}`]);
    if (!has.ok) throw new NotFoundError(`commit ${id.slice(0, 7)} is not in the board's repository (fetch the branch)`);
  }
  const diff = await run(['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', '--end-of-options', `${baseSha}..${headSha}`, '--']);
  if (!diff.ok) throw new GitError(`git diff failed for ${baseSha.slice(0, 7)}..${headSha.slice(0, 7)}`);
  const count = await run(['rev-list', '--count', '--end-of-options', `${baseSha}..${headSha}`, '--']);
  return { baseRef: baseSha, diff: diff.stdout, commits: parseInt(count.stdout.trim(), 10) || 0, headSha, baseSha };
}

/** Directory names directly under `<repoPath>/.worktrees/` that are task worktrees (`AF-<n>`). */
const TASK_WORKTREE_KEY = /^AF-\d+$/;
const samePath = (a: string, b: string): boolean => {
  const normalize = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return normalize(a) === normalize(b);
};
/** Git's own reason for a refusal: its last line of stderr, bounded. */
const gitReason = (r: { stderr?: string }, fallback: string): string =>
  (r.stderr ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 300) ?? fallback;

/**
 * Finish what `git worktree remove` leaves on Windows: it will not delete through a junction (npm's
 * workspace links are junctions), so it drops the registration, exits 0 and leaves the directory
 * with the links in it. Remove those links — the link, never its target — and the directories that
 * are then empty, only when no regular file is present. Returns the count of entries remaining.
 */
export function clearLinkResidue(dir: string): number {
  const links: string[] = [];
  const dirs: string[] = [];
  const scan = (cur: string): number => {
    let files = 0;
    for (const name of readdirSync(cur)) {
      const path = join(cur, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) links.push(path);
      else if (stat.isDirectory()) files += scan(path);
      else files++;
    }
    dirs.push(cur);
    return files;
  };
  try {
    const root = lstatSync(dir);
    if (root.isSymbolicLink() || !root.isDirectory()) return 1;
    try { const files = scan(dir); if (files > 0) return files; } catch { return 1; }
  } catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 1; }
  let left = 0;
  const drop = (fn: () => void) => { try { fn(); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') left++; } };
  for (const link of links) drop(() => { if (lstatSync(link).isSymbolicLink()) unlinkSync(link); else left++; });
  for (const cur of dirs) drop(() => rmdirSync(cur));
  return left;
}

/** The task keys with a directory under `<repoPath>/.worktrees/` (other entries are ignored). */
export function listTaskWorktreeKeys(repoPath: string): string[] {
  const dir = join(repoPath, '.worktrees');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && TASK_WORKTREE_KEY.test(e.name))
    .map((e) => e.name)
    .sort();
}

/** What `removeCancelledWorktree` did with one cancelled task's worktree. */
export interface CancelledWorktreeCleanup {
  /** `removed`; left because of `uncommitted` changes or an `unpublished` head; `absent`: no
   *  registered worktree of this repository at the path (anything there is left alone). */
  outcome: 'removed' | 'uncommitted' | 'unpublished' | 'absent';
  /** The worktree's path. */
  path: string;
  /** A merge in progress was aborted (its unfinished resolution discarded). */
  mergeAborted: boolean;
}

/** The origin default branch as a remote-tracking ref: origin/HEAD's target, else origin/main,
 *  else origin/master; null when none exists. A local branch never counts. */
async function originDefaultRef(cwd: string): Promise<string | null> {
  const head = await runGit(cwd, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (head.ok && head.stdout.trim().startsWith('refs/remotes/origin/')) return head.stdout.trim();
  for (const name of ['main', 'master']) {
    const ref = `refs/remotes/origin/${name}`;
    if ((await runGit(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])).ok) return ref;
  }
  return null;
}

/** Whether `head` is published: the last-fetched tip of `origin/<branch>` for the branch checked
 *  out in the worktree, or contained in the origin default branch. Never fetches. */
async function headIsPublished(cwd: string, head: string): Promise<boolean> {
  const branch = await runGit(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
  const name = branch.ok ? branch.stdout.trim() : '';
  if (name.startsWith('refs/heads/')) {
    const tracking = await runGit(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/origin/${name.slice('refs/heads/'.length)}^{commit}`]);
    if (tracking.ok && tracking.stdout.trim() === head) return true;
  }
  const base = await originDefaultRef(cwd);
  if (!base) return false;
  return (await runGit(cwd, ['merge-base', '--is-ancestor', head, base])).ok;
}

/**
 * Remove a cancelled task's worktree at `<repoPath>/.worktrees/<key>` when nothing unpublished
 * would be lost. A merge in progress is aborted first. The worktree is then removed with a plain
 * `git worktree remove` (never `--force`) only if `git status --porcelain --untracked-files=all`
 * is empty and its HEAD is published (see `headIsPublished`); otherwise it is left and the reason
 * returned. Git-ignored files go with the worktree. No branch is deleted, nothing is fetched or
 * pushed, and no ref changes. Throws `GitError` when git fails (the message names the step).
 */
export async function removeCancelledWorktree(repoPath: string, key: string): Promise<CancelledWorktreeCleanup> {
  if (!TASK_WORKTREE_KEY.test(key)) throw new ValidationError(`invalid task key: ${key}`);
  if (!existsSync(repoPath)) throw new GitError(`repository path does not exist: ${repoPath}`);
  const path = join(realpathSync.native(repoPath), '.worktrees', key);
  const result: CancelledWorktreeCleanup = { outcome: 'absent', path, mergeAborted: false };

  const list = await runGit(repoPath, ['worktree', 'list', '--porcelain']);
  if (!list.ok) throw new GitError(`could not list worktrees: ${gitReason(list, 'git worktree list failed')}`);
  const registered = list.stdout.split(/\r?\n/).some((line) => line.startsWith('worktree ') && samePath(line.slice(9), path));
  if (!registered || !existsSync(path)) return result;

  if ((await runGit(path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).ok) {
    const aborted = await runGit(path, ['merge', '--abort']);
    if (!aborted.ok) throw new GitError(`git merge --abort failed: ${gitReason(aborted, 'git merge --abort failed')}`);
    result.mergeAborted = true;
  }

  const status = await runGit(path, ['status', '--porcelain', '--untracked-files=all']);
  if (!status.ok) throw new GitError(`git status failed: ${gitReason(status, 'git status failed')}`);
  if (status.stdout.trim() !== '') return { ...result, outcome: 'uncommitted' };

  const head = await runGit(path, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!head.ok) throw new GitError(`could not read HEAD: ${gitReason(head, 'git rev-parse HEAD failed')}`);
  if (!(await headIsPublished(path, head.stdout.trim()))) return { ...result, outcome: 'unpublished' };

  const removed = await runGit(repoPath, ['worktree', 'remove', path]);
  if (!removed.ok) throw new GitError(`git worktree remove failed: ${gitReason(removed, 'git worktree remove failed')}`);
  if (existsSync(path)) {
    const left = clearLinkResidue(path);
    if (left > 0) throw new GitError(`${left} file(s) git could not delete remain in ${path}`);
  }
  return { ...result, outcome: 'removed' };
}
