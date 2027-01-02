import type { DB } from './db.js';
import { transaction } from './transaction.js';
import { SCHEMA_SQL, MIGRATION_2_SQL, MIGRATION_3_SQL, MIGRATION_4_SQL, MIGRATION_5_SQL, MIGRATION_6_SQL, MIGRATION_7_SQL, MIGRATION_8_SQL, MIGRATION_9_SQL, MIGRATION_10_SQL, MIGRATION_11_SQL, MIGRATION_12_SQL, MIGRATION_13_SQL, MIGRATION_15_SQL, MIGRATION_16_SQL, MIGRATION_17_SQL, MIGRATION_18_SQL, MIGRATION_19_SQL, MIGRATION_20_SQL, MIGRATION_21_SQL, MIGRATION_23_SQL, MIGRATION_24_SQL, MIGRATION_25_SQL, MIGRATION_27_SQL, MIGRATION_28_SQL, MIGRATION_30_SQL, MIGRATION_33_SQL, MIGRATION_34_SQL, MIGRATION_35_SQL, MIGRATION_36_SQL, MIGRATION_37_SQL, MIGRATION_38_SUPERVISOR_HOST_SQL, MIGRATION_38_SESSION_HOST_SQL, MIGRATION_39_SQL, MIGRATION_40_TOKEN_SQL, MIGRATION_40_ACTIVITY_SQL, MIGRATION_41_SQL, MIGRATION_42_SQL, MIGRATION_43_TASK_SQL, MIGRATION_43_WORKSPACE_SQL, MIGRATION_44_SQL, MIGRATION_45_SQL, MIGRATION_47_WORKSPACE_SQL, MIGRATION_47_TABLE_SQL, MIGRATION_48_SQL, MIGRATION_49_SQL, MIGRATION_50_SQL, MIGRATION_51_ENGINE_SQL, MIGRATION_51_SESSION_ID_SQL, MIGRATION_52_WORKSPACE_SQL, MIGRATION_52_DELIVERY_SQL, WORKSPACE_PROFILE_COLUMNS, ATTENTION_SCHEMA_SQL } from './schema.js';

/**
 * Widen a CHECK constraint by rebuilding the table (SQLite cannot ALTER a CHECK). The rebuild is
 * data-driven — the new table's DDL is the table's OWN sqlite_master sql with only the CHECK list
 * replaced, and the copy uses the live column list from table_info — so columns this repo's history
 * doesn't know about (a diverged DB, e.g. the task-priority branch's `priority`) survive intact.
 * Idempotent: a no-op when the stored DDL already contains `newList` (or a list extending it); fails loudly when it contains
 * neither list (an unexpected shape must never be "fixed" by guesswork). Secondary indexes are
 * captured and replayed (DROP TABLE takes them with it); UNIQUE/PK auto-indexes recreate themselves.
 * MUST run with foreign_keys=OFF (see the fkOff migration mode below): with FK enforcement on,
 * DROP TABLE would cascade-delete every child row, and the rename would not re-point child
 * REFERENCES clauses.
 */
export function widenCheck(db: DB, table: string, oldList: string, newList: string): void {
  const master = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?").get(table) as { sql: string } | undefined;
  if (!master) throw new Error(`widenCheck: table not found: ${table}`);
  // already widened (re-slotted/diverged DB), or widened further by a later migration that appended
  // to this list (#29 extends #18's) — no-op
  if (master.sql.includes(newList) || master.sql.includes(`${newList.slice(0, -1)},`)) return;
  if (!master.sql.includes(oldList)) throw new Error(`widenCheck: ${table} DDL contains neither the expected old nor new CHECK list`);
  const tmp = `${table}_new`;
  const createTmp = master.sql
    .replace(oldList, newList)
    .replace(new RegExp(`^CREATE TABLE (?:IF NOT EXISTS )?["'\`]?${table}["'\`]?`, 'i'), `CREATE TABLE ${tmp}`);
  const cols = (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>)
    .map((c) => `"${c.name}"`).join(', ');
  const indexSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name = ? AND sql IS NOT NULL").all(table) as Array<{ sql: string }>)
    .map((r) => r.sql);
  db.exec(createTmp);
  db.exec(`INSERT INTO ${tmp} (${cols}) SELECT ${cols} FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${tmp} RENAME TO ${table}`);
  for (const sql of indexSql) db.exec(sql);
}

const STATUS_LIST_17 = `('backlog','queued','in_progress','in_review','done','blocked')`;
const STATUS_LIST_18 = `('backlog','queued','in_progress','in_review','delivering','done','blocked')`;
const STATUS_LIST_29 = `('backlog','queued','in_progress','in_review','delivering','done','blocked','cancelled')`;
const SUPERVISOR_KIND_LIST_17 = `('dispatcher','reviewer')`;
const SUPERVISOR_KIND_LIST_18 = `('dispatcher','reviewer','watcher')`;
const SUPERVISOR_KIND_LIST_26 = `('dispatcher','reviewer','watcher','intake')`;

/** A plain migration runs inside the standard transaction; `fkOff` marks a table-rebuild
 *  migration that needs `PRAGMA foreign_keys = OFF` (which only takes effect OUTSIDE a
 *  transaction) around its transaction, plus a pre-commit foreign_key_check. */
type Migration = ((db: DB) => void) | { fkOff: true; run: (db: DB) => void };

const MIGRATIONS: Migration[] = [
  (db) => db.exec(SCHEMA_SQL),
  (db) => {
    db.exec(MIGRATION_2_SQL);
    // first insert into the fresh table inside this transaction -> id = 1, matching the
    // DEFAULT 1 that backfills pre-existing tasks. The seed is schema setup, not a user
    // mutation: a fixed epoch created_at keeps it out of getVersion()'s change signal.
    db.prepare('INSERT INTO workspace(name, repo_path, created_at) VALUES (?, ?, ?)')
      .run('default', '.', '1970-01-01T00:00:00.000Z');
  },
  (db) => db.exec(MIGRATION_3_SQL),
  (db) => db.exec(MIGRATION_4_SQL),
  (db) => db.exec(MIGRATION_5_SQL),
  (db) => db.exec(MIGRATION_6_SQL),
  (db) => db.exec(MIGRATION_7_SQL),
  (db) => db.exec(MIGRATION_8_SQL),
  (db) => {
    db.exec(MIGRATION_9_SQL);
    // first insert into the fresh table -> id = 1, the anchor every default-attributed
    // path can reference. Schema setup, not a user mutation: a fixed epoch created_at
    // mirrors the workspace seed (#2) and stays out of getVersion()'s change signal.
    db.prepare('INSERT INTO app_user(email, display_name, is_system, created_at) VALUES (?, ?, ?, ?)')
      .run('system@localhost', 'System', 1, '1970-01-01T00:00:00.000Z');
  },
  (db) => db.exec(MIGRATION_10_SQL),
  (db) => db.exec(MIGRATION_11_SQL),
  (db) => db.exec(MIGRATION_12_SQL),
  (db) => db.exec(MIGRATION_13_SQL),
  // Migration #14 — reconcile DBs that diverged past migration #11. Migrations are gated purely
  // on PRAGMA user_version, so a slot is identified by *position*, not content. Parallel feature
  // branches each appended a "migration #11" (main's #11 adds original_spec; an unmerged
  // feature/task-priority branch's #11 added a `priority` column). A DB migrated by that branch
  // first reached user_version 11 via the priority migration, so main's #11 (original_spec) was
  // silently skipped and never ran — leaving original_spec / original_acceptance_criteria absent
  // while user_version still climbed to 13. snapshotOriginal() (repo/tasks.ts) writes those
  // columns, so the description-stage submit_result then fails with "no such column: original_spec".
  // This migration re-adds them only if missing: a no-op on a correctly-migrated/fresh DB (the
  // columns already exist from #11), self-healing on a diverged one. SQLite has no
  // ADD COLUMN IF NOT EXISTS, hence the table_info guard.
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('task')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('original_spec')) db.exec('ALTER TABLE task ADD COLUMN original_spec TEXT;');
    if (!cols.includes('original_acceptance_criteria')) db.exec('ALTER TABLE task ADD COLUMN original_acceptance_criteria TEXT;');
  },
  (db) => db.exec(MIGRATION_15_SQL),
  (db) => db.exec(MIGRATION_16_SQL),
  // #17 adds task.kind via ADD COLUMN, which (unlike the CREATE TABLE IF NOT EXISTS migrations) is
  // not idempotent. Guard it with table_info so a rewound/diverged DB re-running it is a no-op —
  // same reconcile pattern as #14 (SQLite has no ADD COLUMN IF NOT EXISTS).
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('task')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('kind')) db.exec(MIGRATION_17_SQL);
  },
  // #18 — 'delivering' status + watcher heartbeat kind + task_delivery (see schema.ts). The two
  // CHECK widenings rebuild their tables, hence fkOff; each is idempotent via widenCheck's
  // already-widened guard, and task_delivery is CREATE TABLE IF NOT EXISTS.
  {
    fkOff: true,
    run: (db) => {
      widenCheck(db, 'task', STATUS_LIST_17, STATUS_LIST_18);
      const heartbeatSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='supervisor_heartbeat'").get() as { sql: string }).sql;
      if (!heartbeatSql.includes(SUPERVISOR_KIND_LIST_26))
        widenCheck(db, 'supervisor_heartbeat', SUPERVISOR_KIND_LIST_17, SUPERVISOR_KIND_LIST_18);
      db.exec(MIGRATION_18_SQL);
    },
  },
  // #19 adds workspace.pat via ADD COLUMN, which is not idempotent. Guard with table_info so a
  // rewound/diverged DB re-running it is a no-op — same reconcile pattern as #14/#17.
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('pat')) db.exec(MIGRATION_19_SQL);
  },
  // #20 adds workspace.prompt_overrides via ADD COLUMN — guard with table_info like #19.
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('prompt_overrides')) db.exec(MIGRATION_20_SQL);
  },
  (db) => db.exec(MIGRATION_21_SQL),
  // #22 reconciles databases where a divergent branch already consumed positional slot #21.
  // MIGRATION_21_SQL uses CREATE TABLE/INDEX IF NOT EXISTS, so this creates the dependency schema
  // only when missing and is a no-op for fresh or correctly migrated databases.
  (db) => db.exec(MIGRATION_21_SQL),
  // #23 adds workspace.updated_at via ADD COLUMN — guard with table_info like #19/#20.
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('updated_at')) db.exec(MIGRATION_23_SQL);
  },
  // #24 adds api_token.is_supervisor via ADD COLUMN — guard with table_info like #19/#20/#23.
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('api_token')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('is_supervisor')) db.exec(MIGRATION_24_SQL);
  },
  // #25 — retry budgets and stable attempt reservations. CREATE IF NOT EXISTS makes this safe
  // for a database that already received the schema from a coordinated/divergent deployment.
  (db) => db.exec(MIGRATION_25_SQL),
  // #26 — intake supervisor heartbeat kind. Keep the CHECK so direct DB writes remain bounded;
  // the rebuild copies every live column and preserves existing dispatcher/reviewer/watcher rows.
  {
    fkOff: true,
    run: (db) => widenCheck(db, 'supervisor_heartbeat', SUPERVISOR_KIND_LIST_18, SUPERVISOR_KIND_LIST_26),
  },
  // #27 adds workspace.ado_sync via ADD COLUMN — guard with table_info like #19/#20/#23.
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('ado_sync')) db.exec(MIGRATION_27_SQL);
  },
  // #28 — execution ownership. CREATE IF NOT EXISTS keeps the append-only migration safe for
  // databases that received the schema from a coordinated deployment. Pre-merge AF-146 builds
  // shipped this table as #26 and later #27, so a DB migrated by them skipped main's #26 intake
  // widening and/or #27 ado_sync column: replay both here (each is a no-op once applied).
  {
    fkOff: true,
    run: (db) => {
      widenCheck(db, 'supervisor_heartbeat', SUPERVISOR_KIND_LIST_18, SUPERVISOR_KIND_LIST_26);
      const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
      if (!cols.includes('ado_sync')) db.exec(MIGRATION_27_SQL);
      db.exec(MIGRATION_28_SQL);
    },
  },
  // #29 — the human-only terminal 'cancelled' status: widen task.status like #18 did (fkOff rebuild).
  { fkOff: true, run: (db) => widenCheck(db, 'task', STATUS_LIST_18, STATUS_LIST_29) },
  // #30 — revision-bound submissions: task_submission (IF NOT EXISTS) plus revision columns on
  // task_visualization/task_delivery via ADD COLUMN, each guarded with table_info like #19/#20.
  // Pre-merge AF-148 builds shipped this as #29, so a DB migrated by them sits at user_version 29
  // without main's #29 cancelled widening: replay it here (a no-op once applied). A DB at main's
  // #29 gets the revision schema; one at the pre-merge #29 already has it, and every step is guarded.
  {
    fkOff: true,
    run: (db) => {
      widenCheck(db, 'task', STATUS_LIST_18, STATUS_LIST_29);
      db.exec(MIGRATION_30_SQL);
      const addMissing = (table: string, columns: Array<[string, string]>) => {
        const have = (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map((c) => c.name);
        for (const [name, type] of columns) if (!have.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      };
      // A pre-merge table may lack the read-ticket columns (and keep an unused observation_generation).
      addMissing('task_submission', [['read_ticket_seq', 'INTEGER NOT NULL DEFAULT 0'], ['last_recorded_ticket', 'INTEGER NOT NULL DEFAULT 0']]);
      addMissing('task_visualization', [['submission_id', 'INTEGER'], ['head_sha', 'TEXT']]);
      addMissing('task_delivery', [['submission_id', 'INTEGER'], ['approved_head_sha', 'TEXT'], ['head_sha', 'TEXT']]);
    },
  },
  // #31 — workspace repository profile (base_branch / required_checks / ci_mode). Each column is
  // added only when missing: pre-merge AF-151 builds shipped this at #29, so a DB they migrated may
  // already have some or all of the columns.
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    for (const [column, ddl] of WORKSPACE_PROFILE_COLUMNS) if (!cols.includes(column)) db.exec(ddl);
  },
  // #32 — durable attention notifications. Reconcile databases migrated by older AF-147
  // builds at slots #26–#29 as well as fresh main-line #31 databases.
  { fkOff: true, run: (db) => {
    widenCheck(db, 'supervisor_heartbeat', SUPERVISOR_KIND_LIST_18, SUPERVISOR_KIND_LIST_26);
    const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('ado_sync')) db.exec(MIGRATION_27_SQL);
    db.exec(MIGRATION_28_SQL);
    widenCheck(db, 'task', STATUS_LIST_18, STATUS_LIST_29);
    db.exec(ATTENTION_SCHEMA_SQL);
    widenCheck(db, 'attention_occurrence',
      "('in_review','failed','skip_listed','supervisor_down','queue_empty')",
      "('in_review','failed','skip_listed','supervisor_down','queue_empty','blocked','setup_needed','delivery_wait','delivery_stalled')");
  } },
  // #33 — runner verification records (task_verification, CREATE IF NOT EXISTS).
  (db) => db.exec(MIGRATION_33_SQL),
  // #34 — workspace.create_pull_requests via ADD COLUMN, guarded with table_info like #19/#20/#27.
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('create_pull_requests')) db.exec(MIGRATION_34_SQL);
  },
  // #35 — task_metric.cost_estimated via ADD COLUMN, guarded like #34.
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('task_metric')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('cost_estimated')) db.exec(MIGRATION_35_SQL);
  },
  // #36 — task_metric.role via ADD COLUMN, guarded like #35.
  (db) => {
    const cols = (db.prepare("PRAGMA table_info('task_metric')").all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('role')) db.exec(MIGRATION_36_SQL);
  },
  (db) => db.exec(MIGRATION_37_SQL),
  // #38 — supervisor_heartbeat.host + agent_session.host via ADD COLUMN, each guarded like #34.
  (db) => {
    const has = (table: string) =>
      (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).some((c) => c.name === 'host');
    if (!has('supervisor_heartbeat')) db.exec(MIGRATION_38_SUPERVISOR_HOST_SQL);
    if (!has('agent_session')) db.exec(MIGRATION_38_SESSION_HOST_SQL);
  },
  // #39 — indexes for agent_session stage attribution, task_visualization MAX(updated_at), and
  // task_submission (task_id, stage, id) lookups.
  (db) => db.exec(MIGRATION_39_SQL),
  // #40 — api_token.delegate + activity.actor_delegate via ADD COLUMN, guarded like #36.
  (db) => {
    const has = (table: string, column: string) =>
      (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).some((c) => c.name === column);
    if (!has('api_token', 'delegate')) db.exec(MIGRATION_40_TOKEN_SQL);
    if (!has('activity', 'actor_delegate')) db.exec(MIGRATION_40_ACTIVITY_SQL);
  },
  // #41 — task.stakeholder_summary via ADD COLUMN, guarded like #40.
  (db) => {
    const has = (db.prepare("PRAGMA table_info('task')").all() as Array<{ name: string }>).some((c) => c.name === 'stakeholder_summary');
    if (!has) db.exec(MIGRATION_41_SQL);
  },
  // #42 — workspace.publish_verification_status via ADD COLUMN, guarded like #34/#41.
  (db) => {
    const has = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).some((c) => c.name === 'publish_verification_status');
    if (!has) db.exec(MIGRATION_42_SQL);
  },
  // #43 — task.target_host + workspace.target_host via ADD COLUMN, guarded like #40.
  (db) => {
    const has = (table: string, column: string) =>
      (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).some((c) => c.name === column);
    if (!has('task', 'target_host')) db.exec(MIGRATION_43_TASK_SQL);
    if (!has('workspace', 'target_host')) db.exec(MIGRATION_43_WORKSPACE_SQL);
  },
  // #44 — agent_session.execution_id via ADD COLUMN, guarded like #41/#42.
  (db) => {
    const has = (db.prepare("PRAGMA table_info('agent_session')").all() as Array<{ name: string }>).some((c) => c.name === 'execution_id');
    if (!has) db.exec(MIGRATION_44_SQL);
  },
  // #45 — base results on task_verification + workspace.base_install_command, guarded like #44.
  (db) => {
    const has = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).some((c) => c.name === 'base_install_command');
    if (!has) db.exec(MIGRATION_45_SQL);
  },
  // #46 — the 'quota' alert: its event type and reason join the lists attention_occurrence allows.
  { fkOff: true, run: (db) => {
    const events = "('in_review','failed','skip_listed','supervisor_down','queue_empty','blocked','setup_needed','delivery_wait','delivery_stalled')";
    const reasons = "('blocked','review_ready','attempts_exhausted','setup_needed','supervisor_unavailable','delivery_stalled','delivery_wait','failed','queue_empty')";
    for (const list of [events, reasons]) widenCheck(db, 'attention_occurrence', list, `${list.slice(0, -1)},'quota')`);
  } },
  // #47 — workspace.draft_at_review via ADD COLUMN, guarded like #42, and task_early_pr.
  (db) => {
    const has = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).some((c) => c.name === 'draft_at_review');
    if (!has) db.exec(MIGRATION_47_WORKSPACE_SQL);
    db.exec(MIGRATION_47_TABLE_SQL);
  },
  // #48 — task_execution.model_profile via ADD COLUMN, guarded with table_info.
  (db) => {
    const has = (db.prepare("PRAGMA table_info('task_execution')").all() as Array<{ name: string }>).some((c) => c.name === 'model_profile');
    if (!has) db.exec(MIGRATION_48_SQL);
  },
  // #49 — submission_checks table for pre-approval CI checks.
  (db) => {
    db.exec(MIGRATION_49_SQL);
  },
  // #50 — retry_budget.quota_refunds via guarded ADD COLUMN (base max_attempts stays immutable).
  (db) => {
    const has = (db.prepare("PRAGMA table_info('retry_budget')").all() as Array<{ name: string }>).some((c) => c.name === 'quota_refunds');
    if (!has) db.exec(MIGRATION_50_SQL);
  },
  // #51 — task_execution.engine + task_execution.session_id via guarded ADD COLUMN.
  (db) => {
    const has = (col: string) =>
      (db.prepare("PRAGMA table_info('task_execution')").all() as Array<{ name: string }>).some((c) => c.name === col);
    if (!has('engine')) db.exec(MIGRATION_51_ENGINE_SQL);
    if (!has('session_id')) db.exec(MIGRATION_51_SESSION_ID_SQL);
  },
  // #52 — workspace.verify_merge + task_delivery.post_merge via guarded ADD COLUMN.
  (db) => {
    const has = (table: string, col: string) =>
      (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).some((c) => c.name === col);
    if (!has('workspace', 'verify_merge')) db.exec(MIGRATION_52_WORKSPACE_SQL);
    if (!has('task_delivery', 'post_merge')) db.exec(MIGRATION_52_DELIVERY_SQL);
  },
];

export function runMigrations(db: DB): void {
  const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = user_version; v < MIGRATIONS.length; v++) {
    const m = MIGRATIONS[v]!;
    if (typeof m === 'object') {
      // Table-rebuild migration: FK enforcement must be off for DROP-old/RENAME-new to preserve
      // child rows and REFERENCES targets. The pragma only takes effect outside a transaction, so
      // toggle around it; foreign_key_check before commit proves the rebuild left no orphans.
      db.exec('PRAGMA foreign_keys = OFF');
      try {
        transaction(db, () => {
          const cur = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
          if (cur > v) return;
          m.run(db);
          const bad = db.prepare('PRAGMA foreign_key_check').all();
          if (bad.length > 0) throw new Error(`migration ${v + 1}: foreign_key_check failed (${bad.length} rows)`);
          db.exec(`PRAGMA user_version = ${v + 1}`);
        });
      } finally {
        db.exec('PRAGMA foreign_keys = ON');
      }
    } else {
      transaction(db, () => {
        const cur = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
        if (cur > v) return;
        m(db);
        db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }
}
