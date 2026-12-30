import { describe, it, expect } from 'vitest';
import { makeTestDb } from './helpers.js';
import { openDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { SCHEMA_SQL } from '../src/schema.js';
import { createWorkspace } from '../src/ops/createWorkspace.js';
import { updateWorkspace } from '../src/ops/updateWorkspace.js';
import { listWorkspaces } from '../src/ops/listWorkspaces.js';
import { getWorkspacePat, updateWorkspaceFields } from '../src/repo/workspaces.js';
import { createTask } from '../src/ops/createTask.js';
import { listTasks } from '../src/ops/listTasks.js';
import { getTask } from '../src/ops/getTask.js';
import { claimNextTask } from '../src/ops/claimNextTask.js';
import { updateStatus } from '../src/ops/updateStatus.js';
import { getVersion } from '../src/version.js';
import { NotFoundError, ValidationError } from '../src/errors.js';

const queue = (db: ReturnType<typeof makeTestDb>, key: string) => updateStatus(db, key, 'queued', 'human');

describe('migration #2: workspace table + task.workspace_id', () => {
  it('fresh DB: user_version=2, seeded default workspace with id=1 and repo_path "."', () => {
    const db = makeTestDb();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 51 });
    const rows = db.prepare('SELECT * FROM workspace').all() as Array<{ id: number; name: string; repo_path: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 1, name: 'default', repo_path: '.' });
  });

  it('v1 DB with existing tasks: migrates in place, tasks backfilled to workspace_id=1', () => {
    const db = openDb(':memory:');
    // simulate a v1 database: only migration #1 applied, one pre-existing task
    db.exec('BEGIN'); db.exec(SCHEMA_SQL); db.exec('PRAGMA user_version = 1'); db.exec('COMMIT');
    db.prepare(
      "INSERT INTO task(key,title,spec,acceptance_criteria,status,seq,created_at,updated_at) VALUES ('AF-1','t','s','a','backlog',1,'2026-01-01','2026-01-01')"
    ).run();
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 51 });
    expect(db.prepare('SELECT workspace_id FROM task WHERE key = ?').get('AF-1')).toMatchObject({ workspace_id: 1 });
  });

  it('re-running runMigrations is a no-op', () => {
    const db = makeTestDb();
    runMigrations(db);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 51 });
    expect(db.prepare('SELECT count(*) c FROM workspace').get()).toMatchObject({ c: 1 });
  });
});

describe('createWorkspace / listWorkspaces', () => {
  it('creates a workspace and lists it alongside default', () => {
    const db = makeTestDb();
    const ws = createWorkspace(db, { name: 'shopfloor', repoPath: 'c:\\Git\\Shopfloor' });
    expect(ws).toMatchObject({ name: 'shopfloor', repoPath: 'c:\\Git\\Shopfloor' });
    expect(typeof ws.id).toBe('number');
    expect(new Date(ws.createdAt).toISOString()).toBe(ws.createdAt);
    expect(listWorkspaces(db).map((w) => w.name)).toEqual(['default', 'shopfloor']);
  });

  it('rejects a duplicate name with ValidationError', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-a', repoPath: '/x' });
    expect(() => createWorkspace(db, { name: 'repo-a', repoPath: '/y' })).toThrow(ValidationError);
  });

  it.each(['My Repo', '', 'UPPER', '-leading', 'a'.repeat(65)])('rejects invalid slug %j', (name) => {
    const db = makeTestDb();
    expect(() => createWorkspace(db, { name, repoPath: '/x' })).toThrow(ValidationError);
  });

  it('rejects empty repoPath with ValidationError', () => {
    const db = makeTestDb();
    expect(() => createWorkspace(db, { name: 'ok', repoPath: '  ' })).toThrow(ValidationError);
  });

  it('a new workspace starts with no policy and no verify command', () => {
    const db = makeTestDb();
    const ws = createWorkspace(db, { name: 'fresh', repoPath: '/x' });
    expect(ws.policy).toBeNull();
    expect(ws.verifyCommand).toBeNull();
  });
});

describe('updateWorkspace — engineering discipline', () => {
  it('sets, then clears, the policy and verify command', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-a', repoPath: '/a' });

    const set = updateWorkspace(db, 'repo-a', { policy: 'TDD always', verifyCommand: 'npm test' });
    expect(set).toMatchObject({ policy: 'TDD always', verifyCommand: 'npm test' });

    // whitespace-only clears the field; absent leaves the other untouched
    const cleared = updateWorkspace(db, 'repo-a', { policy: '   ' });
    expect(cleared.policy).toBeNull();
    expect(cleared.verifyCommand).toBe('npm test');
  });

  it('rejects an empty patch and an unknown workspace', () => {
    const db = makeTestDb();
    expect(() => updateWorkspace(db, 'default', {})).toThrow(ValidationError);
    expect(() => updateWorkspace(db, 'nope', { policy: 'x' })).toThrow(NotFoundError);
  });

  it('re-points an existing workspace to a new repoPath (and rejects a blank one)', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-a', repoPath: '/old' });
    const moved = updateWorkspace(db, 'repo-a', { repoPath: '/new/location' });
    expect(moved.repoPath).toBe('/new/location');
    expect(listWorkspaces(db).find((w) => w.name === 'repo-a')?.repoPath).toBe('/new/location');
    expect(() => updateWorkspace(db, 'repo-a', { repoPath: '   ' })).toThrow(ValidationError);
  });

  it('the claimed task detail carries the workspace policy + verify command', () => {
    const db = makeTestDb();
    updateWorkspace(db, 'default', { policy: 'Follow house style', verifyCommand: 'npm run ci' });
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    const detail = getTask(db, task.key);
    expect(detail.policy).toBe('Follow house style');
    expect(detail.verifyCommand).toBe('npm run ci');
  });
});

describe('workspace git PAT (migration #19)', () => {
  it('adds a nullable pat column; re-running the migration on a rewound DB is a no-op', () => {
    const db = makeTestDb();
    const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('pat');
    // simulate a DB rewound to before #19 (diverged/reslotted) — the table_info guard must skip
    // the ADD COLUMN rather than throw "duplicate column name: pat".
    db.exec('PRAGMA user_version = 18');
    expect(() => runMigrations(db)).not.toThrow();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 51 });
  });

  it('is unset on a fresh workspace, exposed only as hasPat (raw value never serialized)', () => {
    const db = makeTestDb();
    const ws = createWorkspace(db, { name: 'repo-p', repoPath: '/p' });
    expect(ws.hasPat).toBe(false);
    expect((ws as Record<string, unknown>).pat).toBeUndefined();
    expect(getWorkspacePat(db, 'repo-p')).toBeNull();
  });

  it('sets and clears the PAT; hasPat tracks it and the raw value stays internal', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-p', repoPath: '/p' });

    const set = updateWorkspace(db, 'repo-p', { pat: 'super-secret-pat' });
    expect(set.hasPat).toBe(true);
    expect((set as Record<string, unknown>).pat).toBeUndefined();     // masked in the public shape
    expect(getWorkspacePat(db, 'repo-p')).toBe('super-secret-pat');   // stored raw, internal-only
    expect(listWorkspaces(db).find((w) => w.name === 'repo-p')?.hasPat).toBe(true);
    // listWorkspaces must not leak the raw value anywhere in its payload
    expect(JSON.stringify(listWorkspaces(db))).not.toContain('super-secret-pat');

    const cleared = updateWorkspace(db, 'repo-p', { pat: '   ' }); // whitespace-only clears it
    expect(cleared.hasPat).toBe(false);
    expect(getWorkspacePat(db, 'repo-p')).toBeNull();
  });

  it('pat alone satisfies the ≥1-field patch and leaves policy untouched', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-p', repoPath: '/p' });
    updateWorkspace(db, 'repo-p', { policy: 'keep me' });
    const r = updateWorkspace(db, 'repo-p', { pat: 'tok' });
    expect(r.policy).toBe('keep me');
    expect(r.hasPat).toBe(true);
  });
});

describe('createTask with workspace', () => {
  it('defaults to the default workspace; payload carries workspace slug', () => {
    const db = makeTestDb();
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    expect(task.workspace).toBe('default');
  });

  it('honors an explicit workspace', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-b', repoPath: '/b' });
    const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A', workspace: 'repo-b' });
    expect(task.workspace).toBe('repo-b');
  });

  it('rejects an unknown workspace slug with NotFoundError and writes nothing', () => {
    const db = makeTestDb();
    expect(() => createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A', workspace: 'nope' })).toThrow(NotFoundError);
    expect(db.prepare('SELECT count(*) c FROM task').get()).toMatchObject({ c: 0 });
  });
});

describe('scoped claiming + filtered listing', () => {
  function seedTwoWorkspaces(db: ReturnType<typeof makeTestDb>) {
    createWorkspace(db, { name: 'a', repoPath: '/a' });
    createWorkspace(db, { name: 'b', repoPath: '/b' });
    const a1 = createTask(db, { title: 'A1', spec: 's', acceptanceCriteria: 'a', workspace: 'a' });
    const b1 = createTask(db, { title: 'B1', spec: 's', acceptanceCriteria: 'a', workspace: 'b' });
    const a2 = createTask(db, { title: 'A2', spec: 's', acceptanceCriteria: 'a', workspace: 'a' });
    queue(db, a1.key); queue(db, b1.key); queue(db, a2.key);
    return { a1, b1, a2 };
  }

  it('claim scoped to a workspace receives only its tasks, FIFO', () => {
    const db = makeTestDb();
    const { a1, a2 } = seedTwoWorkspaces(db);
    expect(claimNextTask(db, { workspace: 'a' })?.key).toBe(a1.key);
    expect(claimNextTask(db, { workspace: 'a' })?.key).toBe(a2.key);
    expect(claimNextTask(db, { workspace: 'a' })).toBeNull(); // b1 still queued, never claimed by 'a'
  });

  it('unscoped claim stays global FIFO', () => {
    const db = makeTestDb();
    const { a1 } = seedTwoWorkspaces(db);
    expect(claimNextTask(db)?.key).toBe(a1.key);
  });

  it('claim with empty scoped queue returns null even though other workspaces have work', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'a', repoPath: '/a' });
    createWorkspace(db, { name: 'b', repoPath: '/b' });
    const b1 = createTask(db, { title: 'B1', spec: 's', acceptanceCriteria: 'a', workspace: 'b' });
    queue(db, b1.key);
    expect(claimNextTask(db, { workspace: 'a' })).toBeNull();
  });

  it('claim and list with an unknown slug throw NotFoundError', () => {
    const db = makeTestDb();
    expect(() => claimNextTask(db, { workspace: 'nope' })).toThrow(NotFoundError);
    expect(() => listTasks(db, { workspace: 'nope' })).toThrow(NotFoundError);
  });

  it('listTasks filters by workspace, composable with status', () => {
    const db = makeTestDb();
    const { a1, b1, a2 } = seedTwoWorkspaces(db);
    expect(listTasks(db, { workspace: 'a' }).map((t) => t.key)).toEqual([a1.key, a2.key]);
    expect(listTasks(db, { workspace: 'b' }).map((t) => t.key)).toEqual([b1.key]);
    claimNextTask(db, { workspace: 'a' });
    expect(listTasks(db, { workspace: 'a', status: 'queued' }).map((t) => t.key)).toEqual([a2.key]);
    expect(listTasks(db).map((t) => t.key)).toEqual([a1.key, b1.key, a2.key]);
  });
});

describe('TaskDetail.repoPath + version', () => {
  it('claimed and fetched detail carry workspace + repoPath', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-c', repoPath: '/c' });
    const t = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A', workspace: 'repo-c' });
    queue(db, t.key);
    const claimed = claimNextTask(db, { workspace: 'repo-c' });
    expect(claimed).toMatchObject({ key: t.key, workspace: 'repo-c', repoPath: '/c', status: 'in_progress' });
    expect(getTask(db, t.key)).toMatchObject({ workspace: 'repo-c', repoPath: '/c' });
  });

  it('default workspace detail has repoPath "."', () => {
    const db = makeTestDb();
    const t = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    expect(getTask(db, t.key).repoPath).toBe('.');
  });

  it('creating a workspace bumps getVersion()', () => {
    const db = makeTestDb();
    const before = getVersion(db);
    createWorkspace(db, { name: 'bump', repoPath: '/x' }, () => '9999-01-01T00:00:00.000Z');
    const after = getVersion(db);
    expect(after).not.toBe(before);
    expect(after > before).toBe(true);
  });
});

describe('workspace ADO work-item import settings (migration #27)', () => {
  it('adds a nullable ado_sync column; re-running on a rewound DB is a no-op', () => {
    const db = makeTestDb();
    const cols = (db.prepare("PRAGMA table_info('workspace')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('ado_sync');
    db.exec('PRAGMA user_version = 26');
    expect(() => runMigrations(db)).not.toThrow();
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 51 });
  });

  it('is null on a fresh workspace', () => {
    const db = makeTestDb();
    expect(createWorkspace(db, { name: 'repo-a', repoPath: '/a' }).adoSync).toBeNull();
    expect(listWorkspaces(db).find((w) => w.name === 'repo-a')?.adoSync).toBeNull();
  });

  it('stores normalized settings with defaults filled, and null clears them', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-a', repoPath: '/a' });
    const set = updateWorkspace(db, 'repo-a', { adoSync: { enabled: true, areaPath: 'DIS/Integration', requiredTag: 'ai-agent' } });
    expect(set.adoSync).toMatchObject({ enabled: true, areaPath: 'DIS\\Integration', requiredTag: 'ai-agent', closeState: 'Closed', stage: 'description' });
    expect(listWorkspaces(db).find((w) => w.name === 'repo-a')?.adoSync?.enabled).toBe(true);
    expect(updateWorkspace(db, 'repo-a', { adoSync: null }).adoSync).toBeNull();
  });

  it('rejects invalid settings with ValidationError and leaves other fields alone', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-a', repoPath: '/a' });
    updateWorkspace(db, 'repo-a', { policy: 'keep me' });
    expect(() => updateWorkspace(db, 'repo-a', { adoSync: { requiredTag: 'agentfactory' } })).toThrow(ValidationError);
    const r = updateWorkspace(db, 'repo-a', { adoSync: { enabled: false } });
    expect(r.policy).toBe('keep me');
  });

  it('a corrupt stored value reads as null (import off)', () => {
    const db = makeTestDb();
    createWorkspace(db, { name: 'repo-a', repoPath: '/a' });
    db.prepare("UPDATE workspace SET ado_sync = '{broken' WHERE name = 'repo-a'").run();
    expect(listWorkspaces(db).find((w) => w.name === 'repo-a')?.adoSync).toBeNull();
  });

  it('updateWorkspaceFields ignores explicit undefined values and only clears columns on explicit null', () => {
    const db = makeTestDb();
    const ws = createWorkspace(db, { name: 'repo-u', repoPath: '/u' });
    updateWorkspace(db, 'repo-u', {
      policy: 'strict',
      verifyCommand: 'npm test',
      pat: 'secret-pat',
      baseBranch: 'develop',
      requiredChecks: ['build', 'lint'],
      ciMode: 'required',
      createPullRequests: true,
      publishVerificationStatus: true,
      draftAtReview: true,
    });

    // Passing explicit undefined must NOT wipe any existing column.
    updateWorkspaceFields(db, ws.id, {
      repoPath: undefined,
      policy: undefined,
      verifyCommand: undefined,
      pat: undefined,
      promptOverrides: undefined,
      adoSync: undefined,
      baseBranch: undefined,
      requiredChecks: undefined,
      ciMode: undefined,
      createPullRequests: undefined,
      publishVerificationStatus: undefined,
      draftAtReview: undefined,
    }, '2026-06-01T00:00:00.000Z');

    const after = listWorkspaces(db).find((w) => w.name === 'repo-u')!;
    expect(after).toMatchObject({
      repoPath: '/u',
      policy: 'strict',
      verifyCommand: 'npm test',
      hasPat: true,
      baseBranch: 'develop',
      requiredChecks: ['build', 'lint'],
      ciMode: 'required',
      createPullRequests: true,
      publishVerificationStatus: true,
      draftAtReview: true,
    });
    expect(getWorkspacePat(db, 'repo-u')).toBe('secret-pat');

    // Passing explicit null DOES clear nullable columns.
    updateWorkspaceFields(db, ws.id, {
      policy: null,
      verifyCommand: null,
      pat: null,
      baseBranch: null,
      requiredChecks: null,
      ciMode: null,
      createPullRequests: null,
      publishVerificationStatus: null,
      draftAtReview: null,
    }, '2026-06-02T00:00:00.000Z');

    const cleared = listWorkspaces(db).find((w) => w.name === 'repo-u')!;
    expect(cleared).toMatchObject({
      policy: null,
      verifyCommand: null,
      hasPat: false,
      baseBranch: null,
      requiredChecks: null,
      ciMode: null,
      createPullRequests: null,
      publishVerificationStatus: null,
      draftAtReview: null,
    });
  });
});
