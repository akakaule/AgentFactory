import type { DB } from '../db.js';
import type { CiMode, Workspace } from '../types.js';
import { parseRequiredChecks } from '../workspaceProfile.js';
import type { AgentPrompts } from '../agentPrompts.js';
import { parseAdoSyncSettings, type AdoSyncSettings } from '../adoSync.js';
import { NotFoundError } from '../errors.js';

export interface WorkspaceRow {
  id: number; name: string; repo_path: string; created_at: string;
  updated_at: string | null; // stamped on every field edit (#23); null only pre-migration in-flight
  policy: string | null; verify_command: string | null; base_install_command: string | null;
  pat: string | null; // the git-host credential — SECRET; never leaves core (masked to hasPat below)
  prompt_overrides: string | null; // JSON map of per-workspace agent system-prompt overrides (#20)
  ado_sync: string | null; // JSON AdoSyncSettings — Azure DevOps work-item import (#27)
  // repository profile (AF-151); NULL = not configured
  base_branch: string | null; required_checks: string | null /* JSON string[] */; ci_mode: CiMode | null;
  create_pull_requests: number | null; // watcher PR creation (#34); NULL = follow the watcher config
  publish_verification_status: number | null; // watcher local-CI commit status (#42); NULL/0 = off
  draft_at_review: number | null; // watcher opens a draft PR at review (#47); NULL/0 = off
  verify_merge: number | null; // named checks on the merge commit (#52); NULL/0 = off
  target_host: string | null; // worker host default (#43); NULL = any host
}

/** Parse the stored prompt-overrides JSON (written already-cleaned by updateWorkspaceFields). */
function parseOverrides(raw: string | null): AgentPrompts {
  if (!raw) return {};
  try { const o = JSON.parse(raw); return o && typeof o === 'object' ? (o as AgentPrompts) : {}; } catch { return {}; }
}

/** Map a row to the public shape. Deliberately drops `pat`: the raw credential must never be
 *  serialized to a client — only whether one is set (`hasPat`) is exposed. */
export function toWorkspace(r: WorkspaceRow): Workspace {
  return {
    id: r.id, name: r.name, repoPath: r.repo_path, createdAt: r.created_at,
    policy: r.policy, verifyCommand: r.verify_command, baseInstallCommand: r.base_install_command ?? null,
    hasPat: r.pat != null && r.pat !== '',
    promptOverrides: parseOverrides(r.prompt_overrides),
    adoSync: parseAdoSyncSettings(r.ado_sync),
    baseBranch: r.base_branch ?? null, requiredChecks: parseRequiredChecks(r.required_checks ?? null), ciMode: r.ci_mode ?? null,
    createPullRequests: r.create_pull_requests == null ? null : r.create_pull_requests === 1,
    publishVerificationStatus: r.publish_verification_status == null ? null : r.publish_verification_status === 1,
    draftAtReview: r.draft_at_review == null ? null : r.draft_at_review === 1,
    ...(r.verify_merge === 1 ? { verifyMerge: true as const } : {}),
    targetHost: r.target_host ?? null,
  };
}
/** The raw stored PAT for a workspace, or null. Internal-only (git-auth resolution / watcher) —
 *  never route this through toWorkspace or any API response. */
export function getWorkspacePat(db: DB, name: string): string | null {
  const row = findWorkspaceByName(db, name);
  return row?.pat ?? null;
}
export function findWorkspaceByName(db: DB, name: string): WorkspaceRow | undefined {
  return db.prepare('SELECT * FROM workspace WHERE name = ?').get(name) as WorkspaceRow | undefined;
}
export function requireWorkspaceByName(db: DB, name: string): WorkspaceRow {
  const row = findWorkspaceByName(db, name);
  if (!row) throw new NotFoundError(`workspace not found: ${name}`);
  return row;
}
export function insertWorkspace(db: DB, name: string, repoPath: string, ts: string): Workspace {
  const info = db.prepare('INSERT INTO workspace(name, repo_path, created_at) VALUES (?, ?, ?)').run(name, repoPath, ts);
  return { id: Number(info.lastInsertRowid), name, repoPath, createdAt: ts, policy: null, verifyCommand: null, baseInstallCommand: null, hasPat: false, promptOverrides: {}, adoSync: null, baseBranch: null, requiredChecks: null, ciMode: null, createPullRequests: null, publishVerificationStatus: null, draftAtReview: null, targetHost: null };
}

/** Patch a workspace's editable fields: repoPath (defining, non-null), the discipline fields
 *  (policy / verify_command), the git PAT (null clears it), and/or the agent prompt overrides
 *  (a cleaned map — empty ⇒ stored NULL), and/or the ADO work-item import settings (null clears),
 *  and/or the repository profile (baseBranch / requiredChecks / ciMode; null clears),
 *  and/or the watcher PR-creation switch (createPullRequests; null follows the watcher config).
 *  Only keys present in `fields` are written.
 *  Every write stamps updated_at (#23) — getVersion() folds it in, so edits reach open clients. */
export function updateWorkspaceFields(
  db: DB,
  id: number,
  fields: {
    repoPath?: string | undefined; policy?: string | null | undefined; verifyCommand?: string | null | undefined;
    pat?: string | null | undefined; promptOverrides?: AgentPrompts | undefined;
    adoSync?: AdoSyncSettings | null | undefined;
    baseBranch?: string | null | undefined; requiredChecks?: string[] | null | undefined; ciMode?: CiMode | null | undefined;
    createPullRequests?: boolean | null | undefined;
    publishVerificationStatus?: boolean | null | undefined;
    draftAtReview?: boolean | null | undefined; verifyMerge?: boolean | null | undefined;
    targetHost?: string | null | undefined; baseInstallCommand?: string | null | undefined;
  },
  ts: string,
): void {
  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  if ('repoPath' in fields && fields.repoPath !== undefined) { sets.push('repo_path = ?'); vals.push(fields.repoPath); }
  if ('policy' in fields && fields.policy !== undefined) { sets.push('policy = ?'); vals.push(fields.policy); }
  if ('verifyCommand' in fields && fields.verifyCommand !== undefined) { sets.push('verify_command = ?'); vals.push(fields.verifyCommand); }
  if ('pat' in fields && fields.pat !== undefined) { sets.push('pat = ?'); vals.push(fields.pat); }
  if ('promptOverrides' in fields && fields.promptOverrides !== undefined) {
    const o = fields.promptOverrides;
    sets.push('prompt_overrides = ?'); vals.push(Object.keys(o).length > 0 ? JSON.stringify(o) : null);
  }
  if ('adoSync' in fields && fields.adoSync !== undefined) {
    sets.push('ado_sync = ?'); vals.push(fields.adoSync === null ? null : JSON.stringify(fields.adoSync));
  }
  if ('baseBranch' in fields && fields.baseBranch !== undefined) { sets.push('base_branch = ?'); vals.push(fields.baseBranch); }
  if ('requiredChecks' in fields && fields.requiredChecks !== undefined) {
    const c = fields.requiredChecks;
    sets.push('required_checks = ?'); vals.push(c && c.length > 0 ? JSON.stringify(c) : null);
  }
  if ('ciMode' in fields && fields.ciMode !== undefined) { sets.push('ci_mode = ?'); vals.push(fields.ciMode); }
  if ('createPullRequests' in fields && fields.createPullRequests !== undefined) {
    const v = fields.createPullRequests;
    sets.push('create_pull_requests = ?'); vals.push(v === null ? null : v ? 1 : 0);
  }
  if ('publishVerificationStatus' in fields && fields.publishVerificationStatus !== undefined) {
    const v = fields.publishVerificationStatus;
    sets.push('publish_verification_status = ?'); vals.push(v === null ? null : v ? 1 : 0);
  }
  if ('draftAtReview' in fields && fields.draftAtReview !== undefined) {
    const v = fields.draftAtReview;
    sets.push('draft_at_review = ?'); vals.push(v === null ? null : v ? 1 : 0);
  }
  if (fields.verifyMerge !== undefined) { sets.push('verify_merge = ?'); vals.push(fields.verifyMerge === null ? null : fields.verifyMerge ? 1 : 0); }
  if ('targetHost' in fields && fields.targetHost !== undefined) { sets.push('target_host = ?'); vals.push(fields.targetHost); }
  if (fields.baseInstallCommand !== undefined) { sets.push('base_install_command = ?'); vals.push(fields.baseInstallCommand); }
  if (sets.length === 0) return;
  sets.push('updated_at = ?'); vals.push(ts);
  vals.push(id);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (db.prepare(`UPDATE workspace SET ${sets.join(', ')} WHERE id = ?`).run as (...a: any[]) => unknown)(...vals);
}
export function listAllWorkspaces(db: DB): Workspace[] {
  const rows = db.prepare('SELECT * FROM workspace ORDER BY id ASC').all() as unknown as WorkspaceRow[];
  return rows.map(toWorkspace);
}
