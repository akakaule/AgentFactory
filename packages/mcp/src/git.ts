import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gitAuthEnv, type GitAuth } from '@agentfactory/core';
import { redact as redactSecrets } from './verify.js';

const execFileAsync = promisify(execFile);

/** git couldn't run at all (binary missing) — distinct from a non-zero exit. */
export class GitError extends Error { name = 'GitError'; }

// The branch is server-generated here (never agent input), but the same injection
// discipline core uses costs nothing and keeps the guard meaning one thing everywhere:
// no leading '-', no '..'/'@{', and none of the characters git forbids in a ref name
// (whitespace, control/DEL, ': ? * [ \ ^ ~'). A name that fails is treated as un-checkable
// rather than passed to git. Mirrors SAFE_REF in @agentfactory/core (packages/core/src/git.ts).
const SAFE_REF = /^(?!-)(?!.*\.\.)(?!.*@\{)[^\x00-\x20\x7f:?*[\\^~]+$/;

/** Run a git read. `ok:false` = git ran but exited non-zero (stderr is the reason, with any
 *  Authorization value redacted); throws GitError only if git is absent. */
async function runGit(repoPath: string, args: string[], opts: { timeoutMs?: number; env?: Record<string, string> } = {}): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: repoPath,
      encoding: 'utf8',
      windowsHide: true,
      // never wait on a terminal or Git Credential Manager prompt: a headless worker can't answer it
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...opts.env },
      ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
    });
    return { ok: true, code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; killed?: boolean; signal?: string | null };
    // existsSync(repoPath) ran before any spawn, so ENOENT can only mean the binary.
    if (e.code === 'ENOENT') throw new GitError('git executable not found');
    if (opts.timeoutMs !== undefined && e.killed) return { ok: false, code: null, stdout: '', stderr: `fatal: git timed out after ${Math.round(opts.timeoutMs / 1000)}s` };
    const code = typeof e.code === 'number' && !e.signal && !e.killed ? e.code : null;
    return { ok: false, code, stdout: '', stderr: redact(e.stderr ?? '') };
  }
}

/** The submit check's network read gives up on a hung origin instead of hanging submit_result. */
const REMOTE_TIMEOUT_MS = 30_000;

function redact(text: string): string {
  return redactSecrets(text, []).replace(/\b(Basic|Bearer)\s+[^\s'"]+/gi, '$1 [redacted]').trim();
}

/**
 * `GIT_CONFIG_*` env vars that authenticate a server-side git read with a resolved workspace
 * credential without exposing the secret on `git`'s argv (visible in process listings).
 * `http.<url>.extraheader` is multi-valued and the dispatcher injects the same header into the
 * worker's env (`GIT_CONFIG_*`), which this MCP server inherits — so an empty value first RESETS
 * the list, else git sends two Authorization headers and GitHub answers 400 "Duplicate header"
 * (surfacing here as "origin unreachable"). Mirrors the reset `task_git` does for the push.
 */
export function authConfigEnv(auth: GitAuth, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return gitAuthEnv(auth, baseEnv);
}

/**
 * The ref a FRESH task branch should be created from: the latest pushed default branch.
 * Returns null when it can't be determined (not a git repo, no resolvable default) so the
 * caller falls back to plain `-b <branch>` (branch from current HEAD) rather than blocking a
 * claim. Only ever returns a ref that actually exists — we hand the worker a real ref, never a
 * guess. Preference: remote-tracking `origin/<default>` (with a fetch, so the worktree starts
 * from the latest main), else local `<default>` (no origin to fetch from).
 */
/**
 * The default branch NAME for a repo: prefer origin/HEAD, else probe local main/master.
 * Returns null when none resolves or the name fails ref-safety. Shared by worktree-base
 * resolution and GitHub PR base selection.
 */
export async function resolveDefaultBranchName(repoPath: string): Promise<string | null> {
  let name: string | null = null;
  const head = await runGit(repoPath, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (head.ok && head.stdout.trim()) {
    name = head.stdout.trim().replace(/^refs\/remotes\/origin\//, '');
  } else {
    for (const cand of ['main', 'master']) {
      if ((await runGit(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', cand])).ok) { name = cand; break; }
    }
  }
  return name && SAFE_REF.test(name) ? name : null;
}

export async function resolveWorktreeBase(repoPath: string): Promise<{ ref: string; fetch: boolean } | null> {
  if (!existsSync(repoPath)) return null;
  if (!(await runGit(repoPath, ['rev-parse', '--git-dir'])).ok) return null;

  const name = await resolveDefaultBranchName(repoPath);
  if (!name) return null;

  // Prefer the freshest EXISTING base: origin/<name> (refreshed by a fetch), else local <name>.
  if ((await runGit(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `origin/${name}`])).ok) {
    return { ref: `origin/${name}`, fetch: true };
  }
  if ((await runGit(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', name])).ok) {
    return { ref: name, fetch: false };
  }
  return null;
}

/** The revision a passing guard resolved: the pushed head (origin) or the local head (no origin). */
export interface SubmitRevision { headSha: string; baseSha: string | null; source: 'origin' | 'local'; }
export interface SubmitGuardResult { ok: boolean; message?: string; revision?: SubmitRevision; }

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The merge-base of `head` with the default branch (origin's HEAD, else main/master), or null. */
export async function mergeBaseWithDefault(repoPath: string, head: string): Promise<string | null> {
  const originHead = await runGit(repoPath, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  const candidates = [...(originHead.ok ? [originHead.stdout.trim()] : []), 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'];
  for (const ref of candidates) {
    const mb = await runGit(repoPath, ['merge-base', '--end-of-options', ref, head]);
    const sha = mb.stdout.trim();
    if (mb.ok && FULL_SHA.test(sha)) return sha;
  }
  return null;
}

/** A linked worktree under <repo>/.worktrees/<key> still exists (case/sep-insensitive). */
function worktreeSurvives(porcelain: string, key: string): boolean {
  const suffix = `/.worktrees/${key.toLowerCase()}`;
  return porcelain
    .split(/\r?\n/)
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length).replace(/\\/g, '/').toLowerCase())
    .some((p) => p.endsWith(suffix));
}

function skip(reason: string): SubmitGuardResult {
  console.error(`[agentfactory-mcp] submit guardrail skipped: ${reason}`);
  return { ok: true };
}

function gitReason(stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter(Boolean);
  const diagnostic = lines.filter((l) => /^(fatal|error|remote|warning):/i.test(l));
  const joined = (diagnostic.length > 0 ? diagnostic : lines).slice(-2).join(' ');
  return joined.length > 300 ? `${joined.slice(0, 297)}...` : joined;
}

function probeFailure(cmd: string, impact: string, stderr: string, next: string): string {
  const reason = gitReason(stderr);
  return `\`${cmd}\` failed, so ${impact} — ${next}.${reason ? `\n      git said: ${reason}` : ''}`;
}

function gitEntryState(repoPath: string): 'absent' | 'present' | string {
  for (let dir = resolve(repoPath), prev = ''; dir !== prev; prev = dir, dir = dirname(dir)) {
    try { lstatSync(join(dir, '.git')); return 'present'; }
    catch (err) { const e = err as NodeJS.ErrnoException; if (e.code !== 'ENOENT') return e.message || String(err); }
  }
  return 'absent';
}

const blocked = (branch: string, failures: string[]): SubmitGuardResult => ({
  ok: false,
  message: `Submission blocked — the finish protocol is not complete for ${branch}:\n\n${failures.map((f) => `  • ${f}`).join('\n\n')}\n\nFix the above, then call submit_result again.`,
});

/**
 * Verify the finish protocol actually ran before submit_result advances the task:
 * (1) the branch exists on origin, (2) origin is not behind local, (3) the task's
 * worktree was removed. All git *reads* — the server never mutates the repo.
 *
 * Degrades safely: a null branch (task claimed before this feature), a relative or
 * missing repoPath, or git being absent skips every check; a repo with no `origin`
 * keeps the worktree check but skips the push checks. Failed git probes and an
 * unreachable origin fail *closed* — a check that could not run is not a pass.
 */
export async function checkSubmission(opts: { repoPath: string; branch: string | null; key: string; auth?: GitAuth | null; remoteTimeoutMs?: number; managedGit?: boolean }): Promise<SubmitGuardResult> {
  const { repoPath, branch, key, auth, managedGit } = opts;

  if (branch === null) return skip(`${key} has no branch (claimed before the protocol existed)`);
  if (!repoPath || !isAbsolute(repoPath)) return skip(`repoPath is not absolute (${repoPath || '<empty>'})`);
  if (!existsSync(repoPath)) return skip(`repoPath does not exist (${repoPath})`);
  if (!SAFE_REF.test(branch)) return skip(`branch ref is not checkable (${branch})`);

  let gitDir: { ok: boolean; code: number | null; stdout: string; stderr: string };
  try {
    gitDir = await runGit(repoPath, ['rev-parse', '--git-dir'], { env: { LC_ALL: 'C' } });
  } catch (err) {
    if (err instanceof GitError) return skip('git executable not found');
    throw err;
  }
  if (!gitDir.ok) {
    const entry = gitEntryState(repoPath);
    if (gitDir.code === 128 && /^fatal: not a git repository \(or any /im.test(gitDir.stderr) && entry === 'absent') return skip(`not a git repository (${repoPath})`);
    const detail = entry !== 'absent' && entry !== 'present' ? `${gitDir.stderr ? `${gitDir.stderr}\n` : ''}lstat .git: ${entry}` : gitDir.stderr;
    return blocked(branch, [probeFailure('git rev-parse --git-dir', 'the repository could not be verified', detail, 'fix the repository error (e.g. git config, .git/HEAD, or safe.directory), verify with `git rev-parse --git-dir`, then retry')]);
  }

  const worktree = `${repoPath}/.worktrees/${key}`;
  const failures: string[] = [];
  let revision: SubmitRevision | undefined;

  // (3) worktree removed
  const wt = await runGit(repoPath, ['worktree', 'list', '--porcelain']);
  if (!wt.ok) {
    failures.push(probeFailure('git worktree list --porcelain', 'leftover worktrees could not be verified', wt.stderr, `fix the git error, run \`git worktree list --porcelain\` (and \`git worktree remove ${worktree} && git worktree prune\` if it still exists), then retry`));
  } else if (worktreeSurvives(wt.stdout, key)) {
    failures.push(`the task worktree still exists — remove it:\n      git worktree remove ${worktree} && git worktree prune`);
  }

  // (1)+(2) push checks — only meaningful with an origin remote
  const remotes = await runGit(repoPath, ['remote']);
  const hasOrigin = remotes.ok && remotes.stdout.split(/\r?\n/).map((s) => s.trim()).includes('origin');
  if (!remotes.ok) {
    failures.push(probeFailure('git remote', 'whether origin is configured and pushed could not be verified', remotes.stderr, 'fix the git remote config, verify with `git remote`, then retry'));
  } else if (hasOrigin) {
    // With a resolved workspace credential, authenticate the check with `http.<origin>.extraheader`
    // via GIT_CONFIG_* env vars (never `-c` on argv) against the bare origin URL — so an expired PAT
    // embedded in the on-disk origin URL can't 401 the verify. Without one, fall back to `origin`
    // and whatever ambient credential git resolves.
    const target = auth ? auth.remoteUrl : 'origin';
    const authEnv = auth ? authConfigEnv(auth, process.env) : undefined;
    const expectedRef = `refs/heads/${branch}`;
    const ls = await runGit(repoPath, ['ls-remote', '--heads', '--end-of-options', target, expectedRef], {
      timeoutMs: opts.remoteTimeoutMs ?? REMOTE_TIMEOUT_MS,
      ...(authEnv ? { env: authEnv } : {}),
    });
    if (!ls.ok) {
      // configured but unreachable — fail closed; the push needed this same network moments ago.
      // Carry git's own reason so an auth failure (401/400) is distinguishable from an outage.
      const reason = gitReason(ls.stderr);
      failures.push(`origin is configured but unreachable, so the push could not be verified — retry submit once the remote responds.${reason ? `\n      git said: ${reason}` : ''}`);
    } else {
      const match = ls.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [sha, ref] = line.split(/\s+/);
          return { sha: sha ?? '', ref: ref ?? '' };
        })
        .find((entry) => entry.ref === expectedRef);
      if (!match) {
        failures.push(`branch ${branch} is not on origin — push it:\n      git push -u origin ${branch}`);
      } else {
        const remoteSha = match.sha;
        const local = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', expectedRef]);
        const localSha = local.stdout.trim();
        const exists = local.ok ? null : await runGit(repoPath, ['show-ref', '--exists', '--', expectedRef]);
        const localAbsent = exists !== null && (exists.code === 2 || (exists.code === 129 && local.code === 1 && local.stderr === ''));
        if ((!local.ok && !localAbsent) || (local.ok && !FULL_SHA.test(localSha))) {
          failures.push(probeFailure(`git rev-parse --verify ${expectedRef}`, 'whether origin is up to date with your local branch could not be verified', local.stderr || exists?.stderr || '', `fix the local ref/repo error, verify with \`git rev-parse --verify ${expectedRef}\` (and \`git push origin ${branch}\` if ahead), then retry`));
        } else if (local.ok && localSha !== remoteSha) {
          const [loc, rem] = [localSha.slice(0, 7), remoteSha.slice(0, 7)];
          failures.push(managedGit
            ? `local ${branch} (${loc}) and origin/${branch} (${rem}) differ — call task_git with { action: "prepare" } (if cleaned up), inspect with task_git { action: "log" }, then publish with task_git { action: "push" } and { action: "cleanup" } (never force-push; if push is rejected because origin moved ahead, report blocked).`
            : `local ${branch} (${loc}) and origin/${branch} (${rem}) differ — fetch and inspect first, then push your commits or bring in origin's commits (never force-push):\n      git fetch origin && git log --oneline --left-right ${branch}...origin/${branch}\n      git push origin ${branch}`);
        } else if (FULL_SHA.test(remoteSha)) {
          // the handed-over revision is what origin holds; its base is computable when the commit is local
          revision = { headSha: remoteSha, baseSha: local.ok ? await mergeBaseWithDefault(repoPath, remoteSha) : null, source: 'origin' };
        }
      }
    }
  } else {
    console.error(`[agentfactory-mcp] submit guardrail: no origin remote in ${repoPath} — push checks skipped`);
    const local = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${branch}^{commit}`]);
    const localSha = local.stdout.trim();
    if (local.ok && FULL_SHA.test(localSha)) revision = { headSha: localSha, baseSha: await mergeBaseWithDefault(repoPath, localSha), source: 'local' };
  }

  if (failures.length > 0) return blocked(branch, failures);
  return revision ? { ok: true, revision } : { ok: true };
}
