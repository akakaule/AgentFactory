import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * Resolve the shared git common directory (`<repo>/.git` for normal clones, or the resolved
 * common dir for worktrees/submodules/bare repos) purely via filesystem reads — no subprocess.
 * Returns null if `repoPath` is not directly a git repository root (caller can fall back to git).
 */
export async function findGitCommonDir(repoPath: string): Promise<string | null> {
  const dotGit = join(repoPath, '.git');
  let gitDir: string | null = null;
  try {
    const st = await stat(dotGit);
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else if (st.isFile()) {
      const content = await readFile(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(content);
      if (m?.[1]) gitDir = resolve(repoPath, m[1]);
    }
  } catch {
    // Check for bare repo directly at repoPath (HEAD + config).
    try {
      const [h, c] = await Promise.all([stat(join(repoPath, 'HEAD')), stat(join(repoPath, 'config'))]);
      if (h.isFile() && c.isFile()) return repoPath;
    } catch {
      return null;
    }
    return null;
  }
  if (!gitDir) return null;
  try {
    const commonRel = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim();
    if (commonRel) return resolve(gitDir, commonRel);
  } catch {
    // Normal repo (no commondir file) — gitDir is itself the common dir.
  }
  return gitDir;
}

/**
 * Fast filesystem read of `remote.origin.url` from `<commonDir>/config`.
 * Returns:
 * - `{ resolved: true, url: string | null }` when the config was parsed unambiguously (no includes / url rewrites),
 * - `{ resolved: false }` when the caller should fall back to `git remote get-url origin`.
 */
export async function readOriginUrlFast(repoPath: string): Promise<{ resolved: true; url: string | null } | { resolved: false }> {
  const commonDir = await findGitCommonDir(repoPath);
  if (!commonDir) return { resolved: false };
  let config: string;
  try {
    config = await readFile(join(commonDir, 'config'), 'utf8');
  } catch {
    return { resolved: false };
  }
  // If the repo config uses conditional includes or URL rewrites, let git resolve it authoritatively.
  if (/^\s*\[(?:include|includeif|url)\b/im.test(config)) return { resolved: false };

  let inOrigin = false;
  let url: string | null = null;
  for (const rawLine of config.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      const sec = /^\[\s*remote\s+"([^"]+)"\s*\]$/i.exec(line);
      inOrigin = sec !== null && sec[1] === 'origin';
      continue;
    }
    if (!inOrigin) continue;
    const kv = /^url\s*=\s*(.+)$/i.exec(line);
    if (kv?.[1]) {
      // Strip inline comment only outside quotes; standard git remote URLs are unquoted or double-quoted.
      let val = kv[1].trim();
      if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
        val = val.slice(1, -1).replace(/\\(.)/g, '$1');
      } else {
        const hashIdx = val.search(/\s+[#;]/);
        if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
      }
      if (val) url = val;
    }
  }
  return { resolved: true, url };
}

/**
 * Fast filesystem resolution of the repository's default base ref (`origin/<branch>`, `main`, or `master`).
 * Returns the ref string when resolved unambiguously via loose refs / `packed-refs`, or `null` to
 * signal the caller to fall back to `git`.
 */
export async function readBaseRefFast(repoPath: string): Promise<string | null> {
  const commonDir = await findGitCommonDir(repoPath);
  if (!commonDir) return null;

  // 1. refs/remotes/origin/HEAD (symbolic ref)
  try {
    const sym = (await readFile(join(commonDir, 'refs', 'remotes', 'origin', 'HEAD'), 'utf8')).trim();
    const m = /^ref:\s*refs\/remotes\/(.+)$/.exec(sym);
    if (m?.[1]) return m[1].trim();
  } catch {
    // No loose origin/HEAD — check local main/master next.
  }

  // 2. Local main or master branch (loose ref first, then packed-refs)
  for (const name of ['main', 'master']) {
    try {
      const st = await stat(join(commonDir, 'refs', 'heads', name));
      if (st.isFile()) return name;
    } catch {
      // not a loose ref
    }
  }
  try {
    const packed = await readFile(join(commonDir, 'packed-refs'), 'utf8');
    const refs = new Set<string>();
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const space = line.indexOf(' ');
      if (space !== -1) refs.add(line.slice(space + 1).trim());
    }
    if (refs.has('refs/heads/main')) return 'main';
    if (refs.has('refs/heads/master')) return 'master';
  } catch {
    // no packed-refs
  }

  return null;
}
