import { describe, it, expect } from 'vitest';
import { createCore } from '../src/index.js';
import { blockByRows, listRows, type TaskRow } from '../src/repo/tasks.js';
import { intakeMarkerActivitiesByTaskIds, latestAiReviewComments, latestFailureNotePairs } from '../src/repo/activity.js';
import { buildFailureComment } from '../src/failure.js';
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

  it('gives every kind of marker the answer its own query gives, and reads no more texts', () => {
    const db = makeTestDb();
    const core = createCore(db);
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], maxHoldMinutes: 1_440 });
    const now = new Date().toISOString();
    const add = db.prepare('INSERT INTO activity(task_id, type, actor, to_status, body, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const review = (n: number) => `ai-review/v1 - clean (codex)\n\`\`\`json\n{"reviewer":"codex-${n}","verdict":"clean","findings":[]}\n\`\`\``;
    // every task gets the same kinds of history; only its status decides which of it the list needs
    for (const status of ['blocked', 'queued', 'backlog', 'in_review', 'done', 'done', 'cancelled']) {
      for (const restarted of [false, true]) {
        const { id } = core.createTask({ title: `${status} ${restarted}`, spec: 'S', acceptanceCriteria: 'A' });
        for (const n of [1, 2, 3]) {
          add.run(id, 'status_change', 'human', 'queued', `QUEUED ${n}`, now);
          add.run(id, 'status_change', 'agent', 'blocked', `BLOCKED ${n}`, now);
          add.run(id, 'result', 'agent', null, `RESULT ${n}`, now);
          add.run(id, 'comment', 'agent', null, review(n), now);
          add.run(id, 'comment', 'agent', null, buildFailureComment({ reason: 'crash', detail: `attempt ${n}`, source: 'dispatcher' }), now);
        }
        add.run(id, 'comment', 'agent', null, 'intake-claim/v1 {}', now);
        if (restarted) add.run(id, 'comment', 'human', null, 'restart/v1 - again', now);
        db.prepare('UPDATE task SET status = ? WHERE id = ?').run(status, id);
      }
    }
    const kindOf = (body: string) => /^(QUEUED|BLOCKED|RESULT|ai-review|failure|intake|restart)/.exec(body)?.[1] ?? 'other';
    /** How many texts of each kind `read` brings into JavaScript. */
    const texts = (read: () => unknown) => {
      const reads = recordReads(db);
      read();
      reads.restore();
      const count: Record<string, number> = { QUEUED: 0, BLOCKED: 0, RESULT: 0, 'ai-review': 0, failure: 0, intake: 0, restart: 0 };
      for (const { body } of reads.rows as Array<{ body?: string }>) if (body !== undefined) count[kindOf(body)]! += 1;
      return count;
    };

    const rows = db.prepare('SELECT id, status FROM task').all() as unknown as TaskRow[];
    const ids = rows.map((r) => r.id);
    const queued = rows.filter((r) => r.status === 'queued').map((r) => r.id);
    const single = texts(() => {
      latestAiReviewComments(db, ids);
      latestFailureNotePairs(db, ids);
      intakeMarkerActivitiesByTaskIds(db, ids);
      blockByRows(db, rows);
      db.prepare(`SELECT body FROM activity WHERE type = 'status_change' AND to_status = 'queued' AND task_id IN (${queued.join(',')})`).all();
    });
    const list = texts(() => listRows(db));
    for (const [kind, n] of Object.entries(list)) expect(n, kind).toBeLessThanOrEqual(single[kind]!);

    // one task on its own is still read with a query per kind
    for (const row of listRows(db)) {
      const alone = core.getTask(row.key);
      for (const field of ['aiReview', 'failure', 'failureTriage', 'intake', 'intakeHold', 'block', 'parked'] as const) {
        expect(row[field], `${row.title}: ${field}`).toEqual(alone[field]);
      }
    }
    const byTitle = new Map(listRows(db).map((t) => [t.title, t]));
    expect(byTitle.get('blocked false')!.block).toMatchObject({ reason: 'BLOCKED 3' });
    expect(byTitle.get('queued false')!.intakeHold).not.toBeNull();
    expect(byTitle.get('backlog false')!.failure).not.toBeNull();
    expect(byTitle.get('backlog true')!.failure).toBeNull();
    expect(byTitle.get('done false')!.aiReview).not.toBeNull();
  });

  it('lists as many tasks as one statement can name', () => {
    const db = makeTestDb();
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 32766)
      INSERT INTO task(key, title, spec, acceptance_criteria, status, seq, created_at, updated_at)
      SELECT 'AF-' || i, 'T', 'S', 'A', 'backlog', i, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z' FROM n`);
    expect(listRows(db)).toHaveLength(32_766);
  });
});
