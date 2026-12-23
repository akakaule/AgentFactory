import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseRemoteUrl } from '../remote.js';
import type { RepoSource } from './types.js';

export type ResolvedRepo = { repo: string; source: RepoSource };

const WORKTREE_RE = /^(.+?)[\\/]\.(?:claude[\\/])?worktrees[\\/][^\\/]+(?:[\\/].*)?$/;
const unknown = (reason: string): ResolvedRepo => ({ repo: `unknown repository (${reason})`, source: 'unknown' });
const isNetworkPath = (p: string): boolean => p.startsWith('\\\\') || p.startsWith('//');

/** Strip query, fragment, and userinfo/credentials BEFORE any URL parsing. */
function stripSensitiveUrlParts(raw: string): string | null {
  const s = raw.trim().replace(/[?#].*$/, '');
  if (!s || /^[a-zA-Z]:[\\/]/.test(s)) return null;
  const sm = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)(\/.*)?$/i.exec(s);
  if (sm) {
    const auth = sm[2]!;
    const hostPort = auth.includes('@') ? auth.slice(auth.lastIndexOf('@') + 1) : auth;
    return hostPort ? `${sm[1]!}${hostPort}${sm[3] ?? ''}` : null;
  }
  const scp = /^(?:[^/:]+@)?([^/:@]+):(.+)$/.exec(s);
  return scp ? `ssh://${scp[1]!}/${scp[2]!.replace(/^\/+/, '')}` : null;
}

export function normalizeRepoUrl(raw: string): string | null {
  const cleaned = stripSensitiveUrlParts(raw);
  if (!cleaned) return null;
  const known = parseRemoteUrl(cleaned);
  if (known) {
    return known.provider === 'github'
      ? `github.com/${known.owner}/${known.repo}`
      : `dev.azure.com/${known.organization}/${known.project}/${known.repo}`;
  }
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/:]+)(?::\d+)?\/(.+)$/i.exec(cleaned);
  if (!m) return null;
  const host = m[1]!.toLowerCase();
  const pathPart = m[2]!.replace(/\.git$/i, '').replace(/\/+$/, '');
  return host && pathPart && !pathPart.includes('@') ? `${host}/${pathPart}` : null;
}

const dirExists = (p: string): boolean => {
  try { return statSync(p).isDirectory(); } catch { return false; }
};

function gitRun(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', timeout: 5_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

export function isInsideGitWorkTree(targetDir: string): boolean {
  const abs = resolve(targetDir);
  if (abs.split(/[\\/]/).includes('.git')) return true;
  let cur = abs;
  while (!dirExists(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  for (let w = cur; ; w = dirname(w)) {
    if (existsSync(join(w, '.git'))) return true;
    if (dirname(w) === w) break;
  }
  return gitRun(cur, ['rev-parse', '--is-inside-work-tree']) === 'true';
}

export class RepoResolver {
  private readonly cwdCache = new Map<string, ResolvedRepo>();
  private readonly canonicalNames = new Map<string, string>();

  private canonicalize(repo: string): string {
    if (!repo.startsWith('github.com/') && !repo.startsWith('dev.azure.com/')) return repo;
    const key = repo.toLowerCase();
    const existing = this.canonicalNames.get(key);
    if (existing !== undefined) return existing;
    this.canonicalNames.set(key, repo);
    return repo;
  }

  private inferFromDir(dir: string, missingOriginReason: string): ResolvedRepo {
    const origin = gitRun(dir, ['remote', 'get-url', 'origin']);
    if (!origin) return unknown(missingOriginReason);
    const norm = normalizeRepoUrl(origin);
    return norm ? { repo: this.canonicalize(norm), source: 'inferred' } : unknown('invalid_remote_url');
  }

  fromUrlOrCwd(rawUrl: string | undefined, cwd: string | undefined): ResolvedRepo {
    if (rawUrl?.trim()) {
      const norm = normalizeRepoUrl(rawUrl);
      return norm ? { repo: this.canonicalize(norm), source: 'file' } : unknown('invalid_remote_url');
    }
    return this.fromCwd(cwd);
  }

  fromCwd(cwd: string | undefined): ResolvedRepo {
    const key = cwd?.trim();
    if (!key) return unknown('missing_cwd');
    const cached = this.cwdCache.get(key);
    if (cached) return cached;
    const res = this.resolveCwd(key);
    this.cwdCache.set(key, res);
    return res;
  }

  private resolveCwd(cwd: string): ResolvedRepo {
    if (isNetworkPath(cwd)) return unknown('network_path');
    if (!isAbsolute(cwd)) return unknown('relative_cwd');
    if (dirExists(cwd)) {
      return this.inferFromDir(cwd, isInsideGitWorkTree(cwd) ? 'no_git_origin' : 'not_a_git_repo');
    }
    const wt = WORKTREE_RE.exec(cwd);
    if (wt && dirExists(wt[1]!) && existsSync(join(wt[1]!, '.git'))) {
      return this.inferFromDir(wt[1]!, 'no_git_origin');
    }
    return unknown('missing_folder');
  }
}
