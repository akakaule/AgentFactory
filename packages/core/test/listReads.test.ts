import { describe, it, expect } from 'vitest';
import { createCore } from '../src/index.js';
import { listRows } from '../src/repo/tasks.js';
import type { DB } from '../src/db.js';
import { makeTestDb } from './helpers.js';

/** Records every row the statements prepared on `db` hand back to JavaScript. */
function recordReads(db: DB): { rows: unknown[]; restore: () => void } {
  const rows: unknown[] = [];
  const original = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const stmt = original(sql);
    const all = stmt.all.bind(stmt);
    stmt.all = ((...args: Parameters<typeof all>) => { const r = all(...args); rows.push(...r); return r; }) as typeof stmt.all;
    return stmt;
  }) as typeof db.prepare;
  return { rows, restore: () => { db.prepare = original as typeof db.prepare; } };
}

describe('what the task list reads', () => {
  it('never reads the text of a result, only its id, and still derives the review from it', () => {
    const db = makeTestDb();
    const { key, id } = createCore(db).createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    const add = db.prepare("INSERT INTO activity(task_id, type, actor, body, created_at) VALUES (?, ?, 'agent', ?, '2026-01-01T00:00:00Z')");
    add.run(id, 'result', 'RESULT-TEXT first');
    add.run(id, 'comment', 'ai-review/v1 - clean (codex)\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```');
    add.run(id, 'result', 'RESULT-TEXT second');
    const reads = recordReads(db);
    const [task] = listRows(db);
    reads.restore();
    expect(task).toMatchObject({ key, aiReview: { verdict: 'pending' } }); // the second result is newer than the review
    expect(JSON.stringify(reads.rows)).not.toContain('RESULT-TEXT');
  });

  it('reads the text of a marker only when nothing newer replaced it', () => {
    const db = makeTestDb();
    const { id } = createCore(db).createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    const add = db.prepare("INSERT INTO activity(task_id, type, actor, body, created_at) VALUES (?, 'comment', 'agent', ?, '2026-01-01T00:00:00Z')");
    for (const n of [1, 2, 3]) add.run(id, `ai-review/v1 - clean (codex)
\`\`\`json
{"reviewer":"codex-${n}","verdict":"clean","findings":[]}
\`\`\``);
    for (const n of [1, 2, 3]) add.run(id, `failure/v1 kind=crash
FAILURE-${n}`);
    const reads = recordReads(db);
    listRows(db);
    reads.restore();
    const read = JSON.stringify(reads.rows);
    expect(['codex-1', 'codex-2', 'codex-3', 'FAILURE-1', 'FAILURE-2', 'FAILURE-3'].filter((t) => read.includes(t)))
      .toEqual(['codex-3', 'FAILURE-2', 'FAILURE-3']); // the failure before the last one feeds its triage
  });
});
