import type { DB } from '../db.js';
import type { Link, LinkInput } from '../types.js';
import { isSpentPr } from './delivery.js';

/** Insert links, skipping exact (kind, label, url) duplicates — every re-submission resends the
 *  same branch/pr links, and the identical rows accumulated forever (the drawer had to dedupe). */
export function insertLinks(db: DB, taskId: number, links: LinkInput[]): void {
  const stmt = db.prepare(
    `INSERT INTO link(task_id,kind,label,url) SELECT ?,?,?,?
     WHERE NOT EXISTS (SELECT 1 FROM link WHERE task_id=? AND kind=? AND label=? AND url=?)`
  );
  for (const l of links) stmt.run(taskId, l.kind, l.label, l.url, taskId, l.kind, l.label, l.url);
}
/** The newest unspent 'pr'-kind link's URL (the finish protocol attaches one on submit), or null. */
export function latestPrLinkUrl(db: DB, taskId: number, spent?: readonly string[]): string | null {
  const rows = db.prepare("SELECT url FROM link WHERE task_id = ? AND kind = 'pr' ORDER BY id DESC").all(taskId) as Array<{ url: string }>;
  return rows.find((r) => !isSpentPr(spent, { url: r.url }))?.url ?? null;
}
export function linksFor(db: DB, taskId: number): Link[] {
  const rows = db.prepare('SELECT * FROM link WHERE task_id = ? ORDER BY id ASC').all(taskId) as Array<{
    id: number; task_id: number; kind: Link['kind']; label: string; url: string;
  }>;
  return rows.map(r => ({ id: r.id, taskId: r.task_id, kind: r.kind, label: r.label, url: r.url }));
}
