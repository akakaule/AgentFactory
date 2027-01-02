import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { runMigrations, widenCheck } from '../src/migrate.js';
import { ATTENTION_SCHEMA_SQL } from '../src/schema.js';
import { createCore } from '../src/index.js';

const tables = (db: any) =>
  db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r: any) => r.name);

describe('runMigrations', () => {
  it('creates task, activity and link tables and is idempotent', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    expect(tables(db)).toEqual(expect.arrayContaining(['activity', 'link', 'task', 'task_dependency', 'workspace', 'app_user', 'api_token', 'agent_session', 'supervisor_heartbeat', 'app_kv', 'task_transcript', 'task_visualization', 'retry_budget', 'retry_attempt', 'attention_occurrence', 'notification_outbox']));
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    runMigrations(db); // second run is a no-op
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('slot #51 adds nullable engine and session_id to task_execution on a filled v50 database and is idempotent', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db);
    const user = core.createUser({ email: 'demo@example.com', displayName: 'Demo' });
    core.createApiToken({ label: 'worker', userId: user.id });
    const t = core.createTask({ title: 'Filled v50 task', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    const c1 = core.claimNextTask({ claimedBy: 'w1', taskKey: t.key, host: 'box-a' })!;
    core.submitResult(t.key, { summary: 'done', executionId: c1.executionId });
    core.saveTranscript(t.key, { attempt: 1, sessionId: 'legacy-sid', engine: 'claude', raw: '{"type":"assistant"}\n', executionId: c1.executionId });
    const t2 = core.createTask({ title: 'Second v50 task', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t2.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w2', taskKey: t2.key, host: 'box-b' });

    // Back to a filled database as migration #50 left it
    db.exec('ALTER TABLE task_execution DROP COLUMN engine; ALTER TABLE task_execution DROP COLUMN session_id; PRAGMA user_version = 50');

    const snapshot = () => Object.fromEntries(tables(db).map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
    const before = snapshot();
    for (const name of ['workspace', 'app_user', 'api_token', 'task', 'activity', 'task_execution', 'agent_session', 'task_transcript', 'task_submission']) {
      expect(before[name], name).not.toEqual([]);
    }

    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    const afterFirst = snapshot();
    expect(afterFirst).toEqual({
      ...before,
      task_execution: before.task_execution!.map((r) => ({ ...r, engine: null, session_id: null })),
    });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // Running migrations again (and even re-running slot #51) changes nothing
    runMigrations(db);
    db.exec('PRAGMA user_version = 50');
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(snapshot()).toEqual(afterFirst);
  });

  it('slot #50 adds retry_budget.quota_refunds (0..3) and is idempotent on a database at #49', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('ALTER TABLE retry_budget DROP COLUMN quota_refunds; PRAGMA user_version = 49');
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    const cols = (db.prepare("PRAGMA table_info('retry_budget')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('quota_refunds');
    const core = createCore(db);
    const t = core.createTask({ title: 'T', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    core.reserveRetry(t.key, { operation: 'dispatcher:implementation', maxAttempts: 2 });
    expect(() => db.exec('UPDATE retry_budget SET quota_refunds = 4')).toThrow();
    expect(() => db.exec('UPDATE retry_budget SET quota_refunds = -1')).toThrow();
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('slot #47 adds the early draft to a database at #46 and keeps every row that is in it', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const core = createCore(db, { resolveOrigin: () => 'https://github.com/acme/widgets.git' });
    const user = core.createUser({ email: 'demo@example.com', displayName: 'Demo' });
    core.createApiToken({ label: 'phone', userId: user.id });
    const handIn = (title: string) => {
      const { key } = core.createTask({ title, spec: 's', acceptanceCriteria: 'a' });
      core.updateStatus(key, 'queued', 'human');
      core.claimNextTask({ claimedBy: 'w', taskKey: key });
      core.submitResult(key, { summary: 'done', revision: { headSha: 'a'.repeat(40), baseSha: null, source: 'origin' } });
      return key;
    };
    const approved = handIn('Ship the widget');
    const s = core.getTask(approved).submission!;
    core.reviewApprove(approved, null, null, { submissionId: s.id, headSha: s.headSha });
    const waiting = handIn('Paint the widget');
    core.updateWorkspace('default', { policy: 'be kind', verifyCommand: 'npm test', baseInstallCommand: 'npm ci', targetHost: 'box-1' });
    db.exec("INSERT INTO task_execution(id,task_id,stage,operation,generation,attempt,max_attempts,owner,state,reserved_at) SELECT 'e1', id, 'implementation', 'implementation', 9, 1, 2, 'w', 'succeeded', '2026-01-01' FROM task ORDER BY id LIMIT 1");
    db.exec("INSERT INTO task_verification(task_id,execution_id,command,status,exit_code,log,truncated,started_at,finished_at,base_sha,base_outcome) SELECT task_id,'e1','npm test','failed',1,'x',0,'2026-01-01','2026-01-01','abc','failed' FROM task_execution WHERE id = 'e1'");
    db.exec("INSERT INTO attention_occurrence(event_key,event_type,reason,target,text,first_seen_at,last_seen_at) VALUES ('k','quota','quota','t','x','2026-01-01','2026-01-01')");
    // back to the schema as #46 left it
    db.exec('DROP TABLE task_early_pr; ALTER TABLE workspace DROP COLUMN draft_at_review; PRAGMA user_version = 46');

    const everything = () => Object.fromEntries(tables(db).map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all()]));
    const before = everything();
    for (const t of ['workspace', 'app_user', 'api_token', 'task', 'activity', 'task_submission', 'task_delivery', 'task_verification', 'attention_occurrence']) expect(before[t], t).not.toEqual([]);

    runMigrations(db);

    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(everything()).toEqual({ ...before, workspace: before.workspace!.map((w) => ({ ...w, draft_at_review: null })), task_early_pr: [] });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    core.updateWorkspace('default', { draftAtReview: true });
    expect(core.listEarlyPrWork()).toEqual([expect.objectContaining({ action: 'open', key: waiting })]);
  });

  it('slot #46 lets attention hold a quota alert, keeps the data of a database at #45, and is a no-op when run again', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const insert = (key: string, type: string) => db.prepare(
      "INSERT INTO attention_occurrence(event_key,event_type,reason,target,text,first_seen_at,last_seen_at) VALUES (?,?,?,'t','x','2026-01-01','2026-01-01')",
    ).run(key, type, type);
    const sql = () => (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'attention_occurrence'").get() as { sql: string }).sql;
    // back to the table as #45 left it
    const narrow = sql().replaceAll(",'quota')", ')');
    db.exec('PRAGMA foreign_keys = OFF; DROP TABLE attention_occurrence');
    db.exec(narrow);
    db.exec('PRAGMA foreign_keys = ON; PRAGMA user_version = 45');
    insert('old', 'failed');
    expect(() => insert('new', 'quota')).toThrow(/CHECK/);
    db.prepare("INSERT INTO notification_outbox(occurrence_id,destination,text,state,max_attempts,next_attempt_at,created_at,updated_at) VALUES (1,'http://hook','x','pending',5,'2026-01-01','2026-01-01','2026-01-01')").run();

    db.exec("INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','in_progress',1,1,'2026-01-01','2026-01-01')");
    db.exec("INSERT INTO task_execution(id,task_id,stage,operation,generation,attempt,max_attempts,owner,state,reserved_at) SELECT 'e1', id, 'implementation', 'implementation', 1, 1, 2, 'w', 'running', '2026-01-01' FROM task");
    db.exec("INSERT INTO task_verification(task_id,execution_id,command,status,exit_code,log,truncated,started_at,finished_at,base_sha,base_outcome) SELECT id,'e1','npm test','failed',1,'x',0,'2026-01-01','2026-01-01','abc','failed' FROM task");

    runMigrations(db);
    insert('new', 'quota');
    db.exec('PRAGMA user_version = 45');
    runMigrations(db);
    expect(db.prepare('SELECT event_key FROM attention_occurrence ORDER BY id').all()).toMatchObject([{ event_key: 'old' }, { event_key: 'new' }]);
    expect(db.prepare('SELECT occurrence_id FROM notification_outbox').all()).toMatchObject([{ occurrence_id: 1 }]);
    expect(db.prepare('SELECT base_sha, base_outcome FROM task_verification').all()).toMatchObject([{ base_sha: 'abc', base_outcome: 'failed' }]);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('slot #48 adds nullable model_profile on task_execution and is a no-op when already present', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('ALTER TABLE task_execution DROP COLUMN model_profile');
    db.exec("INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','in_progress',1,1,'2026-01-01','2026-01-01')");
    db.exec("INSERT INTO task_execution(id,task_id,stage,operation,generation,attempt,max_attempts,owner,state,reserved_at) SELECT 'e1', id, 'implementation', 'dispatcher:implementation', 1, 1, 2, 'w', 'running', '2026-01-01' FROM task");
    db.exec('PRAGMA user_version = 46');
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(createCore(db).getTask('AF-1').authorModels).toEqual({ models: [], hasUnknown: true });
    db.exec('PRAGMA user_version = 46');
    expect(() => runMigrations(db)).not.toThrow();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('slot #45 adds the base result columns, keeps a stored verification, and is a no-op when already present', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('DROP INDEX idx_task_verification_base');
    for (const c of ['base_sha', 'base_install_command', 'base_setup', 'base_outcome', 'base_reason', 'base_exit_code', 'base_log']) db.exec(`ALTER TABLE task_verification DROP COLUMN ${c}`);
    db.exec('ALTER TABLE workspace DROP COLUMN base_install_command');
    db.exec("INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','in_progress',1,1,'2026-01-01','2026-01-01')");
    db.exec("INSERT INTO task_execution(id,task_id,stage,operation,generation,attempt,max_attempts,owner,state,reserved_at) SELECT 'e1', id, 'implementation', 'implementation', 1, 1, 2, 'w', 'running', '2026-01-01' FROM task");
    db.exec("INSERT INTO task_verification(task_id,execution_id,command,status,exit_code,log,truncated,started_at,finished_at) SELECT id,'e1','npm test','failed',1,'x',0,'2026-01-01','2026-01-01' FROM task");
    db.exec('PRAGMA user_version = 44');
    runMigrations(db);
    db.exec('PRAGMA user_version = 44');
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(createCore(db).latestVerification('AF-1', 'e1')).toMatchObject({ status: 'failed', base: null });
    expect(createCore(db).listWorkspaces()[0]).toMatchObject({ baseInstallCommand: null });
  });

  it('slot #44 adds a nullable execution_id to agent_session, keeping pre-existing sessions null, and is a no-op when already present', () => {
    const cols = (db: any, t: string) => (db.prepare(`PRAGMA table_info('${t}')`).all() as Array<{ name: string }>).map((c) => c.name);
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('ALTER TABLE agent_session DROP COLUMN execution_id');
    db.exec('PRAGMA user_version = 43');
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','in_progress',1,1,'2026-01-01','2026-01-01')",
    ).run();
    const tid = (db.prepare("SELECT id FROM task WHERE key='AF-1'").get() as { id: number }).id;
    db.prepare(
      "INSERT INTO agent_session(task_id,label,workspace,stage,started_at,heartbeat_at) VALUES (?,'legacy','default','implementation','2026-01-01','2026-01-01')",
    ).run(tid);

    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(cols(db, 'agent_session')).toContain('execution_id');
    expect(db.prepare("SELECT execution_id FROM agent_session WHERE label = 'legacy'").get()).toMatchObject({ execution_id: null });
    // A fenced session end does not close a pre-migration session without an execution_id.
    const core = createCore(db);
    core.endAgentSession('AF-1', 'exec-old');
    expect(core.listLiveAgents().map((a) => a.label)).toEqual(['legacy']);

    // A fresh claim populates execution_id on its live session.
    const t2 = core.createTask({ title: 'T2', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t2.key, 'queued', 'human');
    const claim = core.claimNextTask({ taskKey: t2.key, claimedBy: 'worker-new' })!;
    expect(db.prepare("SELECT execution_id FROM agent_session WHERE label = 'worker-new'").get()).toMatchObject({ execution_id: claim.executionId });

    // Re-running with column already present is a no-op.
    db.exec('PRAGMA user_version = 43');
    expect(() => runMigrations(db)).not.toThrow();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('slot #43 adds a nullable worker host to task and workspace and is a no-op when already present', () => {
    const cols = (db: any, t: string) => (db.prepare(`PRAGMA table_info('${t}')`).all() as Array<{ name: string }>).map((c) => c.name);
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('ALTER TABLE task DROP COLUMN target_host');
    db.exec('ALTER TABLE workspace DROP COLUMN target_host');
    db.exec('PRAGMA user_version = 42');
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(cols(db, 'task')).toContain('target_host');
    expect(cols(db, 'workspace')).toContain('target_host');
    expect(createCore(db).getWorkspace('default').targetHost).toBeNull();
    db.exec('PRAGMA user_version = 42');
    expect(() => runMigrations(db)).not.toThrow();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('slot #42 adds nullable publish_verification_status to workspace and is a no-op when already present', () => {
    const cols = (db: any, t: string) => (db.prepare(`PRAGMA table_info('${t}')`).all() as Array<{ name: string }>).map((c) => c.name);
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('ALTER TABLE workspace DROP COLUMN publish_verification_status');
    db.exec('PRAGMA user_version = 41');
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(cols(db, 'workspace')).toContain('publish_verification_status');
    expect(createCore(db).getWorkspace('default').publishVerificationStatus).toBeNull();
    // Re-running with column already present is a no-op
    db.exec('PRAGMA user_version = 41');
    expect(() => runMigrations(db)).not.toThrow();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('slot #41 adds nullable stakeholder_summary to task and is a no-op when already present', () => {
    const cols = (db: any, t: string) => (db.prepare(`PRAGMA table_info('${t}')`).all() as Array<{ name: string }>).map((c) => c.name);
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('ALTER TABLE task DROP COLUMN stakeholder_summary');
    db.exec('PRAGMA user_version = 40');
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(cols(db, 'task')).toContain('stakeholder_summary');
    db.exec('PRAGMA user_version = 40');
    expect(() => runMigrations(db)).not.toThrow();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('slot #39 adds the performance indexes for agent_session, task_visualization and task_submission', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const names = ['idx_agent_session_task', 'idx_task_visualization_updated', 'idx_task_submission_task_stage'];
    for (const n of names) db.exec(`DROP INDEX ${n}`);
    db.exec('PRAGMA user_version = 38');
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    const have = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(have).toEqual(expect.arrayContaining(names));
  });

  it('slot #38 adds a nullable host to supervisor_heartbeat and agent_session, keeping existing rows', () => {
    const cols = (db: any, t: string) => (db.prepare(`PRAGMA table_info('${t}')`).all() as Array<{ name: string }>).map((c) => c.name);
    const db = openDb(':memory:');
    runMigrations(db);
    // Rewind to #37: drop the columns the new slot owns, keeping a heartbeat row across the upgrade.
    db.exec('ALTER TABLE supervisor_heartbeat DROP COLUMN host; ALTER TABLE agent_session DROP COLUMN host');
    db.prepare("INSERT INTO supervisor_heartbeat (name, kind, started_at, last_seen_at) VALUES ('dispatcher', 'dispatcher', 'x', 'x')").run();
    db.exec('PRAGMA user_version = 37');
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(cols(db, 'supervisor_heartbeat')).toContain('host');
    expect(cols(db, 'agent_session')).toContain('host');
    expect(db.prepare("SELECT host FROM supervisor_heartbeat WHERE name = 'dispatcher'").get()).toMatchObject({ host: null });
  });

  it('slot #38 is a no-op when a reordered branch already added the host columns', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('PRAGMA user_version = 37'); // columns still present, as if another branch's #38 ran first
    expect(() => runMigrations(db)).not.toThrow();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('slot #37 adds the getVersion indexes to a database at the previous head', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const names = ['idx_metric_created', 'idx_attention_first_seen', 'idx_attention_resolved', 'idx_outbox_updated'];
    for (const n of names) db.exec(`DROP INDEX ${n}`);
    db.exec('PRAGMA user_version = 36');
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    const have = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(have).toEqual(expect.arrayContaining(names));
  });

  it('slot #36 adds a nullable task_metric.role restricted to the supervisor roles; existing rows stay unattributed', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('ALTER TABLE task_metric DROP COLUMN role');
    db.exec('PRAGMA user_version = 35');
    const core = createCore(db);
    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    db.prepare("INSERT INTO task_metric(task_id, tokens_in, created_at) VALUES (?, 5, '2026-11-01T00:00:00.000Z')").run(t.id);
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(db.prepare('SELECT role FROM task_metric').get()).toEqual({ role: null });
    const insert = (role: string) => db.prepare("INSERT INTO task_metric(task_id, tokens_in, role, created_at) VALUES (?, 1, ?, 'x')").run(t.id, role);
    for (const role of ['worker', 'review', 'visualization', 'feedback']) expect(() => insert(role)).not.toThrow();
    expect(() => insert('intern')).toThrow(/CHECK/);
  });

  it('slot #34 adds a nullable workspace.create_pull_requests; an existing workspace follows the watcher config (null)', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('ALTER TABLE workspace DROP COLUMN create_pull_requests');
    db.exec('PRAGMA user_version = 33');
    runMigrations(db);
    const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('create_pull_requests');
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(createCore(db).getWorkspace('default').createPullRequests).toBeNull();
  });

  it('slot #33 adds an empty task_verification table to a database at the previous head', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('DROP TABLE task_verification');
    db.exec('PRAGMA user_version = 32');
    runMigrations(db);
    expect(tables(db)).toContain('task_verification');
    expect(db.prepare('SELECT COUNT(*) AS n FROM task_verification').get()).toEqual({ n: 0 });
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('slot #32 widens an existing attention schema and preserves its outbox', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('DROP TABLE notification_outbox; DROP TABLE attention_occurrence');
    db.exec(ATTENTION_SCHEMA_SQL);
    db.prepare("INSERT INTO attention_occurrence(event_key,event_type,reason,target,text,first_seen_at,last_seen_at) VALUES ('old','in_review','review_ready','AF-1','hello','t','t')").run();
    db.prepare("INSERT INTO notification_outbox(occurrence_id,destination,text,state,max_attempts,next_attempt_at,created_at,updated_at) VALUES (1,'https://example.com/hook','hello','succeeded',5,'t','t','t')").run();
    db.exec('PRAGMA user_version = 31');

    runMigrations(db);

    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(db.prepare("SELECT event_key FROM attention_occurrence WHERE id=1").get()).toMatchObject({ event_key: 'old' });
    expect(db.prepare('SELECT state FROM notification_outbox WHERE occurrence_id=1').get()).toMatchObject({ state: 'succeeded' });
    expect(() => db.prepare("INSERT INTO attention_occurrence(event_key,event_type,reason,target,text,first_seen_at,last_seen_at) VALUES ('new','blocked','blocked','AF-1','hello','t','t')").run()).not.toThrow();
  });

  it('slot #32 restores execution ownership skipped by an AF-147 version-29 database', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('DROP TABLE task_execution; PRAGMA user_version = 29');

    runMigrations(db);

    expect(tables(db)).toContain('task_execution');
    expect(tables(db)).toContain('attention_occurrence');
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('migration #6 adds a nullable branch column (legacy rows stay NULL)', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const cols = (db.prepare("PRAGMA table_info('task')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('branch');
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','queued',1,1,'2026-01-01','2026-01-01')"
    ).run();
    expect(db.prepare('SELECT branch FROM task WHERE key = ?').get('AF-1')).toMatchObject({ branch: null });
  });

  it('migration #7 adds stage (default implementation) and a nullable plan column', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const cols = (db.prepare("PRAGMA table_info('task')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('stage');
    expect(cols).toContain('plan');
    // a legacy-style insert that names neither column behaves as an implementation-stage task
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','queued',1,1,'2026-01-01','2026-01-01')"
    ).run();
    expect(db.prepare('SELECT stage, plan FROM task WHERE key = ?').get('AF-1')).toMatchObject({ stage: 'implementation', plan: null });
  });

  it('migration #8 adds a nullable archived_at column (legacy rows backfill active)', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const cols = (db.prepare("PRAGMA table_info('task')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('archived_at');
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','done',1,1,'2026-01-01','2026-01-01')"
    ).run();
    expect(db.prepare('SELECT archived_at FROM task WHERE key = ?').get('AF-1')).toMatchObject({ archived_at: null });
  });

  it('migration #9 adds app_user + api_token, the actor_user_id column, and seeds the system user', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    expect(tables(db)).toEqual(expect.arrayContaining(['app_user', 'api_token']));
    const actCols = (db.prepare("PRAGMA table_info('activity')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(actCols).toContain('actor_user_id');
    const sys = db.prepare('SELECT id, email, is_system FROM app_user WHERE id = 1').get() as { id: number; email: string; is_system: number };
    expect(sys).toMatchObject({ id: 1, email: 'system@localhost', is_system: 1 });
  });

  it('migration #10 adds agent_session with a partial-unique live index (one live row per task)', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    expect(tables(db)).toEqual(expect.arrayContaining(['agent_session']));
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','in_progress',1,1,'2026-01-01','2026-01-01')"
    ).run();
    const tid = (db.prepare("SELECT id FROM task WHERE key='AF-1'").get() as { id: number }).id;
    const ins = "INSERT INTO agent_session(task_id, workspace, stage, started_at, heartbeat_at) VALUES (?, 'default', 'implementation', '2026-01-01', '2026-01-01')";
    db.prepare(ins).run(tid);
    expect(() => db.prepare(ins).run(tid)).toThrow(); // a second LIVE row for the task is rejected
    db.prepare("UPDATE agent_session SET ended_at='2026-01-02' WHERE task_id=?").run(tid);
    expect(() => db.prepare(ins).run(tid)).not.toThrow(); // ending the first frees the slot
  });

  it('migration #11 adds nullable original_spec / original_acceptance_criteria columns', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const cols = (db.prepare("PRAGMA table_info('task')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('original_spec');
    expect(cols).toContain('original_acceptance_criteria');
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','queued',1,1,'2026-01-01','2026-01-01')"
    ).run();
    expect(db.prepare('SELECT original_spec, original_acceptance_criteria FROM task WHERE key = ?').get('AF-1'))
      .toMatchObject({ original_spec: null, original_acceptance_criteria: null });
  });

  it('migration #13 adds supervisor_heartbeat (name PK, kind CHECK) and app_kv', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    expect(tables(db)).toEqual(expect.arrayContaining(['supervisor_heartbeat', 'app_kv']));
    db.prepare(
      "INSERT INTO supervisor_heartbeat(name,kind,workspaces,in_flight,capacity,started_at,last_seen_at) VALUES ('d','dispatcher','default',0,1,'2026-01-01','2026-01-01')"
    ).run();
    // the kind CHECK rejects anything but dispatcher/reviewer
    expect(() => db.prepare(
      "INSERT INTO supervisor_heartbeat(name,kind,started_at,last_seen_at) VALUES ('x','nonsense','2026-01-01','2026-01-01')"
    ).run()).toThrow();
    // app_kv is a simple key/value store
    db.prepare("INSERT INTO app_kv(key,value) VALUES ('notify_cursor','42')").run();
    expect(db.prepare("SELECT value FROM app_kv WHERE key='notify_cursor'").get()).toMatchObject({ value: '42' });
  });

  it('migration #14 re-adds original_spec columns on a DB that diverged past migration #11', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    // Simulate a DB that was migrated by a parallel branch whose #11 added a different column:
    // the original_spec columns are absent, yet user_version already advanced past 11. Migration
    // #14 must re-add them idempotently rather than skip (user_version is already >= 11).
    db.exec('ALTER TABLE task DROP COLUMN original_spec');
    db.exec('ALTER TABLE task DROP COLUMN original_acceptance_criteria');
    db.exec('PRAGMA user_version = 13');
    runMigrations(db);
    const cols = (db.prepare("PRAGMA table_info('task')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('original_spec');
    expect(cols).toContain('original_acceptance_criteria');
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('migration #15 adds task_transcript with a unique (task_id, attempt) index and a state CHECK', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    expect(tables(db)).toEqual(expect.arrayContaining(['task_transcript']));
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','in_progress',1,1,'2026-01-01','2026-01-01')"
    ).run();
    const tid = (db.prepare("SELECT id FROM task WHERE key='AF-1'").get() as { id: number }).id;
    const ins = "INSERT INTO task_transcript(task_id, attempt, started_at, updated_at) VALUES (?, 1, '2026-01-01', '2026-01-01')";
    db.prepare(ins).run(tid);
    expect(() => db.prepare(ins).run(tid)).toThrow(); // a second row for the same (task, attempt) is rejected
    expect(() => db.prepare(
      "INSERT INTO task_transcript(task_id, attempt, state, started_at, updated_at) VALUES (?, 2, 'nonsense', '2026-01-01', '2026-01-01')"
    ).run(tid)).toThrow(); // the state CHECK rejects anything but live/final
  });

  it('migration #16 adds task_visualization with a unique task_id index', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    expect(tables(db)).toEqual(expect.arrayContaining(['task_visualization']));
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','in_review',1,1,'2026-01-01','2026-01-01')"
    ).run();
    const tid = (db.prepare("SELECT id FROM task WHERE key='AF-1'").get() as { id: number }).id;
    const ins = "INSERT INTO task_visualization(task_id, html_gz, bytes, generated_at, updated_at) VALUES (?, x'00', 1, '2026-01-01', '2026-01-01')";
    db.prepare(ins).run(tid);
    expect(() => db.prepare(ins).run(tid)).toThrow(); // a second row for the same task is rejected (unique task_id)
  });

  it('migration #17 adds task.kind defaulting to code with a CHECK', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    const cols = (db.prepare("PRAGMA table_info('task')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('kind');
    // a legacy-style insert that names no kind backfills 'code'
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','backlog',1,1,'2026-01-01','2026-01-01')"
    ).run();
    expect(db.prepare("SELECT kind FROM task WHERE key='AF-1'").get()).toMatchObject({ kind: 'code' });
    // the CHECK rejects anything but code/pr-review
    expect(() => db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,kind,seq,workspace_id,created_at,updated_at) VALUES ('AF-2','t','s','a','backlog','nonsense',2,1,'2026-01-01','2026-01-01')"
    ).run()).toThrow();
  });

  it('migration #18 widens the status + supervisor kind CHECKs and adds task_delivery', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    expect(tables(db)).toEqual(expect.arrayContaining(['task_delivery']));
    // the widened status CHECK accepts delivering...
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','delivering',1,1,'2026-01-01','2026-01-01')"
    ).run();
    // ...and still rejects nonsense
    expect(() => db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-2','t','s','a','nonsense',2,1,'2026-01-01','2026-01-01')"
    ).run()).toThrow();
    // the heartbeat kind CHECK accepts the watcher and intake supervisor
    db.prepare(
      "INSERT INTO supervisor_heartbeat(name,kind,workspaces,in_flight,capacity,started_at,last_seen_at) VALUES ('w','watcher','default',0,0,'2026-01-01','2026-01-01')"
    ).run();
    db.prepare(
      "INSERT INTO supervisor_heartbeat(name,kind,workspaces,in_flight,capacity,started_at,last_seen_at) VALUES ('i','intake','default',0,0,'2026-01-01','2026-01-01')"
    ).run();
    // the four task indexes survived the rebuild
    const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='task' AND sql IS NOT NULL").all() as Array<{ name: string }>).map((r) => r.name);
    expect(idx.sort()).toEqual(['idx_task_archived', 'idx_task_status_seq', 'idx_task_updated', 'idx_task_workspace']);
    // task_delivery cascades with its task
    const tid = (db.prepare("SELECT id FROM task WHERE key='AF-1'").get() as { id: number }).id;
    db.prepare(
      "INSERT INTO task_delivery(task_id,provider,branch,state_changed_at,created_at,updated_at) VALUES (?,'github','feature/x','2026-01-01','2026-01-01','2026-01-01')"
    ).run(tid);
    db.prepare('DELETE FROM task WHERE id=?').run(tid);
    expect(db.prepare('SELECT count(*) c FROM task_delivery').get()).toMatchObject({ c: 0 });
  });

  it('migration #18 rebuild preserves task rows, children, unknown columns and AUTOINCREMENT (data-driven widenCheck)', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    // Build a task table in the pre-#18 shape carrying (a) data, (b) children behind ON DELETE
    // CASCADE, (c) a column this repo's history does not know (a diverged branch's `priority`) —
    // then run the widen directly, the way migration #18 does under fkOff.
    db.exec('ALTER TABLE task ADD COLUMN priority INTEGER');
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at,priority) VALUES ('AF-1','t','s','a','done',1,1,'2026-01-01','2026-01-01',2)"
    ).run();
    const tid = (db.prepare("SELECT id FROM task WHERE key='AF-1'").get() as { id: number }).id;
    db.prepare("INSERT INTO activity(task_id,type,actor,body,created_at) VALUES (?,'comment','human','kept','2026-01-01')").run(tid);
    db.prepare("INSERT INTO link(task_id,kind,label,url) VALUES (?,'pr','#1','https://x/pull/1')").run(tid);

    db.exec('PRAGMA foreign_keys = OFF');
    // widen back FROM the already-widened list to a wider one to exercise the rebuild with data
    widenCheck(
      db,
      'task',
      "('backlog','queued','in_progress','in_review','delivering','done','blocked','cancelled')",
      "('backlog','queued','in_progress','in_review','delivering','done','blocked','cancelled','zz_test')",
    );
    expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
    db.exec('PRAGMA foreign_keys = ON');

    // data, children and the unknown column survived
    expect(db.prepare("SELECT status, priority FROM task WHERE key='AF-1'").get()).toMatchObject({ status: 'done', priority: 2 });
    expect(db.prepare('SELECT body FROM activity WHERE task_id=?').get(tid)).toMatchObject({ body: 'kept' });
    expect(db.prepare('SELECT url FROM link WHERE task_id=?').get(tid)).toMatchObject({ url: 'https://x/pull/1' });
    // ON DELETE CASCADE still points at the rebuilt table
    db.prepare('DELETE FROM task WHERE id=?').run(tid);
    expect(db.prepare('SELECT count(*) c FROM activity WHERE task_id=?').get(tid)).toMatchObject({ c: 0 });
    // AUTOINCREMENT continues past the copied ids (sqlite_sequence carried over)
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-2','t','s','a','zz_test',2,1,'2026-01-01','2026-01-01')"
    ).run();
    expect((db.prepare("SELECT id FROM task WHERE key='AF-2'").get() as { id: number }).id).toBeGreaterThan(tid);
    // idempotency: re-running with the same target list is a no-op
    db.exec('PRAGMA foreign_keys = OFF');
    widenCheck(db, 'task', 'irrelevant-old-list', "('backlog','queued','in_progress','in_review','delivering','done','blocked','cancelled','zz_test')");
    db.exec('PRAGMA foreign_keys = ON');
    // an unexpected shape fails loudly instead of guessing
    expect(() => widenCheck(db, 'task', 'no-such-list', 'another-list')).toThrow(/neither/);
  });

  it('migration #21 adds a directed task_dependency table with integrity constraints and cascade deletion', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','one','s','a','backlog',1,1,'2026-01-01','2026-01-01')"
    ).run();
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-2','two','s','a','backlog',2,1,'2026-01-01','2026-01-01')"
    ).run();
    const first = (db.prepare("SELECT id FROM task WHERE key='AF-1'").get() as { id: number }).id;
    const second = (db.prepare("SELECT id FROM task WHERE key='AF-2'").get() as { id: number }).id;

    db.prepare("INSERT INTO task_dependency(task_id,depends_on_task_id,created_at) VALUES (?,?,'2026-01-01')").run(second, first);
    expect(() => db.prepare(
      "INSERT INTO task_dependency(task_id,depends_on_task_id,created_at) VALUES (?,?,'2026-01-01')"
    ).run(second, first)).toThrow();
    expect(() => db.prepare(
      "INSERT INTO task_dependency(task_id,depends_on_task_id,created_at) VALUES (?,?,'2026-01-01')"
    ).run(first, first)).toThrow();
    const indexes = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='task_dependency'"
    ).all() as Array<{ name: string }>).map((row) => row.name);
    expect(indexes).toContain('idx_task_dependency_reverse');

    db.prepare('DELETE FROM task WHERE id=?').run(first);
    expect(db.prepare('SELECT count(*) c FROM task_dependency').get()).toMatchObject({ c: 0 });
  });

  it('migration #22 reconciles a version-21 database that is missing task_dependency', () => {
    const db = openDb(':memory:');
    runMigrations(db);

    // Simulate a deployed database that consumed migration slot #21 on a divergent branch. Its
    // unknown column must survive, while the missing dependency schema is restored in the next
    // positional migration slot.
    db.exec('DROP TABLE task_dependency');
    db.exec('ALTER TABLE task ADD COLUMN auto_review_enabled INTEGER');
    db.exec('PRAGMA user_version = 21');

    runMigrations(db);

    expect(tables(db)).toContain('task_dependency');
    const taskColumns = (db.prepare("PRAGMA table_info('task')").all() as Array<{ name: string }>).map((column) => column.name);
    expect(taskColumns).toContain('auto_review_enabled');
    const indexes = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='task_dependency'"
    ).all() as Array<{ name: string }>).map((row) => row.name);
    expect(indexes).toContain('idx_task_dependency_reverse');
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('migration #28 adds task_execution to a main-line version-27 database', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('DROP TABLE task_execution');
    db.exec('PRAGMA user_version = 27');

    runMigrations(db);

    expect(tables(db)).toContain('task_execution');
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('migration #28 reconciles a database whose slot #26 was consumed by the pre-merge execution branch', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    // That branch's #26 created task_execution but never widened the heartbeat kind for intake,
    // and it predates main's #27 ado_sync column.
    db.exec('PRAGMA foreign_keys = OFF');
    widenCheck(db, 'supervisor_heartbeat', "('dispatcher','reviewer','watcher','intake')", "('dispatcher','reviewer','watcher')");
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('ALTER TABLE workspace DROP COLUMN ado_sync');
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','in_progress',1,1,'2026-01-01','2026-01-01')"
    ).run();
    const tid = (db.prepare("SELECT id FROM task WHERE key='AF-1'").get() as { id: number }).id;
    db.prepare(
      "INSERT INTO task_execution(id,task_id,stage,operation,generation,attempt,max_attempts,state,reserved_at) VALUES ('e1',?,'implementation','dispatcher:implementation',1,1,2,'running','2026-01-01')"
    ).run(tid);
    db.exec('PRAGMA user_version = 26');

    runMigrations(db);

    expect(() => db.prepare(
      "INSERT INTO supervisor_heartbeat(name,kind,workspaces,in_flight,capacity,started_at,last_seen_at) VALUES ('i','intake','default',0,0,'2026-01-01','2026-01-01')"
    ).run()).not.toThrow();
    const workspaceColumns = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(workspaceColumns).toContain('ado_sync');
    expect(db.prepare("SELECT state FROM task_execution WHERE id='e1'").get()).toMatchObject({ state: 'running' });
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('migration #28 reconciles a database whose slot #27 was consumed by the pre-merge execution branch', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    // That branch's #27 created task_execution (and replayed the intake widening), so main's #27
    // ado_sync column was skipped; #28 must add it without disturbing existing executions.
    db.exec('ALTER TABLE workspace DROP COLUMN ado_sync');
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','in_progress',1,1,'2026-01-01','2026-01-01')"
    ).run();
    const tid = (db.prepare("SELECT id FROM task WHERE key='AF-1'").get() as { id: number }).id;
    db.prepare(
      "INSERT INTO task_execution(id,task_id,stage,operation,generation,attempt,max_attempts,state,reserved_at) VALUES ('e1',?,'implementation','dispatcher:implementation',1,1,2,'running','2026-01-01')"
    ).run(tid);
    db.exec('PRAGMA user_version = 27');

    runMigrations(db);

    const workspaceColumns = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(workspaceColumns).toContain('ado_sync');
    expect(db.prepare("SELECT state FROM task_execution WHERE id='e1'").get()).toMatchObject({ state: 'running' });
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('enforces the stage CHECK constraint', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    expect(() => db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,stage,seq,workspace_id,created_at,updated_at) VALUES ('X','t','s','a','queued','nonsense',1,1,'2026-01-01','2026-01-01')"
    ).run()).toThrow();
  });

  it('enforces the status CHECK constraint', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    expect(() => db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,created_at,updated_at) VALUES ('X','t','s','a','nonsense',1,'2026-01-01','2026-01-01')"
    ).run()).toThrow();
  });
});

describe('migration #30 revision-bound submissions', () => {
  const cols = (db: any, t: string) => (db.prepare(`PRAGMA table_info('${t}')`).all() as Array<{ name: string }>).map((c) => c.name);
  const STATUS_29 = "('backlog','queued','in_progress','in_review','delivering','done','blocked','cancelled')";
  const STATUS_18 = "('backlog','queued','in_progress','in_review','delivering','done','blocked')";
  const dropRevisionSchema = (db: any) => {
    db.exec('DROP TABLE task_submission');
    db.exec('ALTER TABLE task_visualization DROP COLUMN submission_id');
    db.exec('ALTER TABLE task_visualization DROP COLUMN head_sha');
    for (const c of ['submission_id', 'approved_head_sha', 'head_sha']) db.exec(`ALTER TABLE task_delivery DROP COLUMN ${c}`);
  };
  // widenCheck can't narrow (a list the DDL extends reads as applied), so rebuild task by hand
  // to reproduce a database whose status CHECK predates cancelled.
  const narrowStatus = (db: any) => {
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='task'").get() as { sql: string };
    const indexes = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='task' AND sql IS NOT NULL").all() as Array<{ sql: string }>).map((r) => r.sql);
    const names = cols(db, 'task').map((c) => `"${c}"`).join(', ');
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(sql.replace(STATUS_29, STATUS_18).replace(/^CREATE TABLE (?:IF NOT EXISTS )?["'`]?task["'`]?/i, 'CREATE TABLE task_old'));
    db.exec(`INSERT INTO task_old (${names}) SELECT ${names} FROM task`);
    db.exec('DROP TABLE task');
    db.exec('ALTER TABLE task_old RENAME TO task');
    for (const i of indexes) db.exec(i);
    db.exec('PRAGMA foreign_keys = ON');
    expect(() => insertCancelled(db, 'AF-99')).toThrow();
  };
  const insertCancelled = (db: any, key: string) => db.prepare(
    "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES (?,'t','s','a','cancelled',?,1,'2026-01-01','2026-01-01')",
  ).run(key, Number(key.slice(3)));

  it('adds task_submission and the revision columns to a version-28 database, keeping its rows', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    dropRevisionSchema(db);
    narrowStatus(db);
    db.exec('PRAGMA user_version = 28');
    runMigrations(db);
    expect(tables(db)).toContain('task_submission');
    expect(cols(db, 'task_visualization')).toEqual(expect.arrayContaining(['submission_id', 'head_sha']));
    expect(cols(db, 'task_delivery')).toEqual(expect.arrayContaining(['submission_id', 'approved_head_sha', 'head_sha']));
    expect(() => insertCancelled(db, 'AF-1')).not.toThrow();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it("upgrades main's version-29 (cancelled) history: the revision schema it never had is added", () => {
    const db = openDb(':memory:');
    runMigrations(db);
    dropRevisionSchema(db);
    insertCancelled(db, 'AF-1');
    db.exec('PRAGMA user_version = 29');
    runMigrations(db);
    expect(tables(db)).toContain('task_submission');
    expect(cols(db, 'task_visualization')).toEqual(expect.arrayContaining(['submission_id', 'head_sha']));
    expect(cols(db, 'task_delivery')).toEqual(expect.arrayContaining(['submission_id', 'approved_head_sha', 'head_sha']));
    expect(db.prepare("SELECT status FROM task WHERE key='AF-1'").get()).toEqual({ status: 'cancelled' });
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('upgrades the pre-merge AF-148 version-29 history: cancelled is added, submissions are kept', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    narrowStatus(db);
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,workspace_id,created_at,updated_at) VALUES ('AF-1','t','s','a','in_review',1,1,'2026-01-01','2026-01-01')",
    ).run();
    db.prepare(
      "INSERT INTO task_submission(task_id,stage,revision_source,observed_at,created_at,head_sha) VALUES ((SELECT id FROM task WHERE key='AF-1'),'implementation','origin','2026-01-01','2026-01-01','abc')",
    ).run();
    db.exec('ALTER TABLE task_submission DROP COLUMN read_ticket_seq'); // the pre-merge table predates the read tickets
    db.exec('ALTER TABLE task_submission DROP COLUMN last_recorded_ticket');
    db.exec('PRAGMA user_version = 29');
    runMigrations(db);
    expect(() => insertCancelled(db, 'AF-2')).not.toThrow();
    expect(db.prepare("SELECT head_sha, read_ticket_seq, last_recorded_ticket FROM task_submission WHERE task_id = (SELECT id FROM task WHERE key='AF-1')").get()).toEqual({ head_sha: 'abc', read_ticket_seq: 0, last_recorded_ticket: 0 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });

  it('is a no-op on a version-29 database that already carries both schemas', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('PRAGMA user_version = 29');
    expect(() => runMigrations(db)).not.toThrow();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
  });
});

describe('migration #52 (the record of the merge commit\'s named checks)', () => {
  it('adds both columns and leaves deliveries that were already done without a record', () => {
    const db = openDb(':memory:');
    runMigrations(db);
    db.exec('ALTER TABLE workspace DROP COLUMN verify_merge; ALTER TABLE task_delivery DROP COLUMN post_merge; PRAGMA user_version = 51');
    db.exec(`INSERT INTO task (key, title, spec, acceptance_criteria, status, seq, workspace_id, created_at, updated_at) VALUES ('AF-9','t','s','a','done',9,1,'2026-01-01','2026-01-01')`);
    db.exec(`INSERT INTO task_delivery (task_id, provider, branch, pr_state, checks_state, state_changed_at, created_at, updated_at)
      SELECT id, 'github', 'b', 'merged', 'passing', '2026-01-01', '2026-01-01', '2026-01-01' FROM task WHERE key = 'AF-9'`);
    const before = db.prepare('SELECT * FROM task_delivery').get();
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 52 });
    expect(db.prepare('SELECT * FROM task_delivery').get()).toEqual({ ...before!, post_merge: null });
    expect(db.prepare('SELECT verify_merge FROM workspace').get()).toEqual({ verify_merge: null });
    expect(() => runMigrations(db)).not.toThrow();
  });
});
