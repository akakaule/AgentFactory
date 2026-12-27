import type { DB } from '../db.js';

/** A token row joined to its owner (LEFT JOIN — service tokens have no user). */
export interface TokenAuthRow {
  id: number; user_id: number | null; label: string; is_service: number; is_supervisor: number; delegate: number;
  email: string | null; display_name: string | null; last_used_at: string | null;
}

export function insertToken(
  db: DB,
  t: { tokenHash: string; userId: number | null; label: string; isService: boolean; isSupervisor: boolean; delegate: boolean; createdAt: string },
): number {
  const r = db.prepare(
    'INSERT INTO api_token(token_hash, user_id, label, is_service, is_supervisor, delegate, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(t.tokenHash, t.userId, t.label, t.isService ? 1 : 0, t.isSupervisor ? 1 : 0, t.delegate ? 1 : 0, t.createdAt);
  return Number(r.lastInsertRowid);
}

export function findTokenByHash(db: DB, tokenHash: string): TokenAuthRow | undefined {
  return db.prepare(
    `SELECT t.id, t.user_id, t.label, t.is_service, t.is_supervisor, t.delegate, t.last_used_at, u.email, u.display_name
     FROM api_token t LEFT JOIN app_user u ON u.id = t.user_id
     WHERE t.token_hash = ?`,
  ).get(tokenHash) as TokenAuthRow | undefined;
}

/** Writes only over a time at or before `cutoff`, so two processes cannot write twice or move it back. */
export function touchToken(db: DB, id: number, ts: string, cutoff: string): void {
  db.prepare('UPDATE api_token SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)').run(ts, id, cutoff);
}
