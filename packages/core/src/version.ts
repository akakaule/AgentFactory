import type { DB } from './db.js';

export function getVersion(db: DB): string {
  // "<max timestamp>#<task count>" — a DELETE can never raise the max, but it always
  // changes the count, so deletions bump the version like every other mutation.
  // task_visualization is folded in (its updated_at) so attaching a change visualization bumps the
  // version and the open drawer refetches the task (picking up hasVisualization). Safe to include —
  // a viz is attached once per review, unlike the high-frequency transcript tail (deliberately out).
  // workspace contributes BOTH created_at and updated_at (#23): creation bumps via created_at,
  // and edits (policy / verify command / PAT / prompts) bump via updated_at.
  // attention_occurrence signals only on its edges — opened (first_seen_at) and resolved
  // (resolved_at). last_seen_at moves on every notifier poll while an alert is open, and
  // snoozed_until is a FUTURE instant that would pin MAX(v) until it passes; both stay out.
  const r = db.prepare(
    `SELECT MAX(v) v, (SELECT COUNT(*) FROM task) n FROM (SELECT MAX(updated_at) v FROM task UNION ALL SELECT MAX(created_at) v FROM activity UNION ALL SELECT MAX(created_at) v FROM workspace UNION ALL SELECT MAX(updated_at) v FROM workspace UNION ALL SELECT MAX(created_at) v FROM task_metric UNION ALL SELECT MAX(updated_at) v FROM task_visualization UNION ALL SELECT MAX(first_seen_at) v FROM attention_occurrence UNION ALL SELECT MAX(resolved_at) v FROM attention_occurrence UNION ALL SELECT MAX(updated_at) v FROM notification_outbox UNION ALL SELECT MAX(changed_at) v FROM submission_checks)`
  ).get() as { v: string | null; n: number };
  return `${r.v ?? ''}#${r.n}`;
}

/**
 * Ultra-fast (~0.03ms) cache invalidation token combining SQLite's `total_changes()` (every
 * write on this connection, even within the same millisecond) and `PRAGMA data_version` (every
 * committed write from any other connection/process). Never misses a DB mutation.
 */
export function getCacheStamp(db: DB): string {
  const tc = (db.prepare('SELECT total_changes() AS tc').get() as { tc: number }).tc;
  const dv = (db.prepare('PRAGMA data_version').get() as { data_version: number }).data_version;
  return `${tc}:${dv}`;
}
