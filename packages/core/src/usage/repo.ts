import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseRemoteUrl } from '../remote.js';
import type { ResolvedRepo } from './types.js';

const WORKTREE_RE = /^(.+?)[\\/]\.(?:claude[\\/])?worktrees[\\/][^\\/]+(?:[\\/].*)?$/;
const isNetworkPath = (p: string): boolean => p.startsWith('\\\\') || p.startsWith('//');
const dirExists = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

export function shortFolderHint(p: string): string {
  const s = p.trim();
  const sep = s.includes('\\') ? '\\' : '/';
  const win = /^([a-zA-Z]:)[\\/]*(.*)$/.exec(s);
  const prefix = win ? `${win[1]!}${sep}` : isNetworkPath(s) ? `${sep}${sep}` : s.startsWith('/') ? '/' : '';
  const rest = win ? win[2]! : isNetworkPath(s) ? s.slice(2) : s;
  return `${prefix}${rest.split(/[\\/]+/).filter(Boolean).slice(0, 3).join(sep)}`;
}

const unknown = (reason: string, cwd?: string): ResolvedRepo => ({
  repo: cwd ? `unknown repository (${reason}: ${shortFolderHint(cwd)})` : `unknown repository (${reason})`,
  source: 'unknown',
  unknownReason: reason,
});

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
  const pathPart = m[2]!.replace(/\.git$/i, '').replace(/\/+$/, '');
  return pathPart && !pathPart.includes('@') ? `${m[1]!.toLowerCase()}/${pathPart}` : null;
}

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
  while (!dirExists(cur) && dirname(cur) !== cur) cur = dirname(cur);
  if (!dirExists(cur)) return false;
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
    const ci = repo.startsWith('github.com/') || repo.startsWith('dev.azure.com/') || (process.platform === 'win32' && repo.startsWith('local:'));
    if (!ci) return repo;
    const key = repo.toLowerCase();
    const existing = this.canonicalNames.get(key);
    if (existing !== undefined) return existing;
    this.canonicalNames.set(key, repo);
    return repo;
  }

  private inferFromDir(dir: string, rootIfNoOrigin?: string): ResolvedRepo {
    const origin = gitRun(dir, ['remote', 'get-url', 'origin']);
    if (origin) {
      const norm = normalizeRepoUrl(origin);
      return norm ? { repo: this.canonicalize(norm), source: 'inferred' } : unknown('invalid_remote_url', dir);
    }
    const top = rootIfNoOrigin ?? gitRun(dir, ['rev-parse', '--show-toplevel']);
    return top ? { repo: this.canonicalize(`local:${resolve(top)}`), source: 'inferred' } : unknown('not_a_git_repo', dir);
  }

  fromUrlOrCwd(rawUrl: string | undefined, cwd: string | undefined): ResolvedRepo {
    if (rawUrl?.trim()) {
      const norm = normalizeRepoUrl(rawUrl);
      return norm ? { repo: this.canonicalize(norm), source: 'file' } : unknown('invalid_remote_url', cwd);
    }
    return this.fromCwd(cwd);
  }

  fromCwd(cwd: string | undefined): ResolvedRepo {
    const key = cwd?.trim();
    if (!key) return unknown('missing_cwd');
    const cached = this.cwdCache.get(key);
    if (cached) return cached;
    let res: ResolvedRepo;
    if (isNetworkPath(key)) res = unknown('network_path', key);
    else if (!isAbsolute(key)) res = unknown('relative_cwd', key);
    else if (dirExists(key)) res = this.inferFromDir(key);
    else {
      const wt = WORKTREE_RE.exec(key);
      res = wt && dirExists(wt[1]!) && existsSync(join(wt[1]!, '.git'))
        ? this.inferFromDir(wt[1]!, wt[1]!)
        : unknown('missing_folder', key);
    }
    this.cwdCache.set(key, res);
    return res;
  }
}
