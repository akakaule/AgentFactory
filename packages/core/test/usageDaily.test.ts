import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createCore, openDb, runMigrations } from '../src/index.js';
import {
  cleanupStaleTemps,
  extractStartEventSessionId,
  getLocalUsageSettings,
  hasActiveBoardWork,
  LOCAL_USAGE_KV_KEY,
  readDaysUsage,
  readDayUsage,
  resolveProjectName,
  setLocalUsageSettings,
  wildcardMatch,
} from '../src/usage/daily.js';
import { summarizeLocalUsageMonth } from '../src/usage/report.js';

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBoardDb(filePath = ':memory:'): DatabaseSync {
  const db = openDb(filePath);
  runMigrations(db);
  openDbs.push(db);
  return db;
}

function initGitRepo(dir: string, originUrl?: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  if (originUrl) execFileSync('git', ['remote', 'add', 'origin', originUrl], { cwd: dir, stdio: 'ignore' });
}

function writeJsonl(filePath: string, lines: Record<string, unknown>[]): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}

function claudeLine(opts: {
  ts: string; cwd: string; branch: string; sessionId: string; msgId: string; reqId: string;
  model: string; input: number; cacheRead?: number; cw5?: number; cw1?: number; output: number; text?: string;
}): Record<string, unknown> {
  const cw5 = opts.cw5 ?? 0, cw1 = opts.cw1 ?? 0;
  return {
    type: 'assistant', timestamp: opts.ts, cwd: opts.cwd, gitBranch: opts.branch,
    sessionId: opts.sessionId, requestId: opts.reqId,
    message: {
      id: opts.msgId, model: opts.model, stop_reason: 'end_turn',
      content: opts.text ? [{ type: 'text', text: opts.text }] : [],
      usage: {
        input_tokens: opts.input, cache_read_input_tokens: opts.cacheRead ?? 0,
        cache_creation_input_tokens: cw5 + cw1, output_tokens: opts.output,
        ...(cw5 || cw1 ? { cache_creation: { ephemeral_5m_input_tokens: cw5, ephemeral_1h_input_tokens: cw1 } } : {}),
      },
    },
  };
}

// Minimal protobuf helpers for synthetic Antigravity conversation SQLite fixtures
function varint(n: number | bigint): Buffer {
  let v = BigInt(n);
  const bytes: number[] = [];
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v > 0n) b |= 0x80; bytes.push(b); } while (v > 0n);
  return Buffer.from(bytes);
}
const pbVarint = (f: number, v: number | bigint) => Buffer.concat([varint((f << 3) | 0), varint(v)]);
const pbBytes = (f: number, b: Buffer) => Buffer.concat([varint((f << 3) | 2), varint(b.length), b]);
const pbStr = (f: number, s: string) => pbBytes(f, Buffer.from(s, 'utf8'));
const pbMsg = (f: number, parts: Buffer[]) => pbBytes(f, Buffer.concat(parts));

function createAgyConvDb(dbPath: string, opts: {
  wal?: boolean; keepOpen?: boolean; cwd?: string; gitUrl?: string; branch?: string; parentId?: string;
  tsSec: number; model: string; respId: string; input: number; cacheRead?: number; output: number; payloadText?: string;
}): DatabaseSync | null {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  if (opts.wal) db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);');
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB, step_payload BLOB);');
  db.exec('CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY DEFAULT "main", data BLOB);');
  const trajParts: Buffer[] = [];
  if (opts.cwd || opts.gitUrl || opts.branch) {
    const ws: Buffer[] = [];
    if (opts.cwd) ws.push(pbStr(1, pathToFileURL(opts.cwd).href));
    if (opts.gitUrl) ws.push(pbMsg(3, [pbStr(2, opts.gitUrl)]));
    if (opts.branch) ws.push(pbStr(4, opts.branch));
    trajParts.push(pbMsg(1, ws));
  }
  if (opts.parentId) trajParts.push(pbStr(5, opts.parentId));
  db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', Buffer.concat(trajParts));
  const usage = Buffer.concat([
    pbVarint(2, opts.input), pbVarint(3, opts.output),
    ...(opts.cacheRead ? [pbVarint(5, opts.cacheRead)] : []),
    pbStr(7, opts.respId),
  ]);
  const genData = pbMsg(1, [pbBytes(4, usage), pbStr(19, opts.model)]);
  const stepMeta = Buffer.concat([pbMsg(1, [pbVarint(1, opts.tsSec)]), pbBytes(9, usage)]);
  db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (0, ?, 0)').run(genData);
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (1, 15, 0, ?, ?)').run(
    stepMeta, opts.payloadText ? Buffer.from(opts.payloadText, 'utf8') : null,
  );
  if (opts.keepOpen) { openDbs.push(db); return db; }
  db.close();
  return null;
}

afterEach(() => {
  while (openDbs.length > 0) try { openDbs.pop()!.close(); } catch { /* already closed */ }
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('local usage settings and wildcard rules', () => {
  it('defaults to off, validates schema/size/count/boardFolders, and falls back on corrupt app_kv', () => {
    const db = makeBoardDb();
    expect(getLocalUsageSettings(db)).toEqual({ enabled: false, since: null, nameRules: [], boardFolders: [] });

    const absDir = resolve(tmpdir(), 'demo-old-reviews');
    const saved = setLocalUsageSettings(db, {
      enabled: true, since: '2026-12-01', nameRules: [{ pattern: '*acme-old*', project: 'acme-app' }], boardFolders: [absDir],
    });
    expect(saved).toEqual({ enabled: true, since: '2026-12-01', nameRules: [{ pattern: '*acme-old*', project: 'acme-app' }], boardFolders: [absDir] });
    expect(getLocalUsageSettings(db)).toEqual(saved);

    // Rejects relative boardFolders and >10 boardFolders
    expect(() => setLocalUsageSettings(db, { enabled: true, since: null, nameRules: [], boardFolders: ['relative/logs'] })).toThrow();
    expect(() => setLocalUsageSettings(db, {
      enabled: true, since: null, nameRules: [], boardFolders: Array.from({ length: 11 }, (_, i) => resolve(tmpdir(), `f${i}`)),
    })).toThrow();

    expect(() => setLocalUsageSettings(db, { enabled: true, since: '2026-02-30', nameRules: [] })).toThrow();
    expect(() => setLocalUsageSettings(db, {
      enabled: true, since: null, nameRules: Array.from({ length: 101 }, (_, i) => ({ pattern: `p${i}`, project: 'x' })),
    })).toThrow();
    expect(() => setLocalUsageSettings(db, {
      enabled: true, since: null, nameRules: Array.from({ length: 90 }, (_, i) => ({ pattern: `p${i}-${'a'.repeat(180)}`, project: `q${i}-${'b'.repeat(180)}` })),
    })).toThrow(/32768 bytes/);

    db.prepare('UPDATE app_kv SET value = ? WHERE key = ?').run('{broken', LOCAL_USAGE_KV_KEY);
    expect(getLocalUsageSettings(db)).toEqual({ enabled: false, since: null, nameRules: [], boardFolders: [] });
  });

  it('matches plain wildcards without regex hang and sanitizes home dirs, drive letters, and non-GitHub/AzDO remotes', () => {
    expect(wildcardMatch('*acme-tmp-*', 'C:\\work\\acme-tmp-42\\sub')).toBe(true);
    expect(wildcardMatch('github.com/acme/*', 'GITHUB.COM/ACME/DEMO')).toBe(true);
    expect(wildcardMatch('*acme*', 'other-project')).toBe(false);

    const t0 = Date.now();
    expect(wildcardMatch('*'.repeat(40) + 'a', 'b'.repeat(2000))).toBe(false);
    expect(Date.now() - t0).toBeLessThan(200);

    expect(resolveProjectName({ repo: 'local:C:\\', source: 'inferred' }, undefined, [])).toBe('unknown project');
    expect(resolveProjectName({ repo: 'local:D:', source: 'inferred' }, undefined, [])).toBe('unknown project');
    expect(resolveProjectName({ repo: 'local:/', source: 'inferred' }, undefined, [])).toBe('unknown project');
    expect(resolveProjectName({ repo: 'local:C:\\Users\\alice', source: 'inferred' }, undefined, [])).toBe('unknown project');
    expect(resolveProjectName({ repo: 'local:/home/alice', source: 'inferred' }, undefined, [])).toBe('unknown project');
    expect(resolveProjectName({ repo: 'local:/srv/secret/demo-repo/', source: 'inferred' }, undefined, [])).toBe('local:demo-repo');
    expect(resolveProjectName({ repo: 'mybox.example/home/alice/app', source: 'file' }, undefined, [])).toBe('mybox.example/app');
    expect(resolveProjectName({ repo: 'buildbox/C:\\Users\\alice\\repos\\app', source: 'file' }, undefined, [])).toBe('buildbox/app');
    expect(resolveProjectName({ repo: 'alice@buildbox:8443/C:\\Users\\alice\\repos\\app', source: 'file' }, undefined, [])).toBe('buildbox/app');
    expect(resolveProjectName({ repo: 'buildbox/C:', source: 'file' }, undefined, [])).toBe('unknown project');
    expect(resolveProjectName({ repo: 'github.com/acme/alice@bad', source: 'file' }, undefined, [])).toBe('unknown project');
    expect(resolveProjectName({ repo: 'github.com/acme/C:\\bad', source: 'file' }, undefined, [])).toBe('unknown project');
    expect(resolveProjectName({ repo: 'buildbox/C:\\Users\\alice\\repos\\app', source: 'file' }, undefined, [{ pattern: '*repos/app', project: 'custom@team' }])).toBe('custom@team');
    expect(resolveProjectName({ repo: 'gitlab.example.org/team/sub/service', source: 'file' }, undefined, [])).toBe('gitlab.example.org/service');
    expect(resolveProjectName({ repo: 'github.com/acme/demo', source: 'file' }, undefined, [])).toBe('github.com/acme/demo');
    expect(resolveProjectName({ repo: 'dev.azure.com/contoso/Proj/web', source: 'file' }, undefined, [])).toBe('dev.azure.com/contoso/Proj/web');
    expect(resolveProjectName({ repo: 'unknown repository (missing_folder: C:\\secret\\dir)', source: 'unknown', unknownReason: 'missing_folder' }, 'C:\\secret\\dir', [])).toBe('unknown project');
  });
});

describe('readDayUsage privacy, attribution, transcripts, and read-only WAL', () => {
  it('leaks zero marker words (folder, branch, text, id, file) and emits only exact allowed fields', async () => {
    const base = makeTempDir('af-daily-leak-');
    const db = makeBoardDb();
    const localRepo = join(base, 'CANARY_PARENT_FOLDER_111', 'demo-local-app');
    initGitRepo(localRepo);
    const missingFolder = join(base, 'CANARY_MISSING_FOLDER_222', 'gone');
    const claudeDir = join(base, 'claude');
    const agyDir = join(base, 'agy');
    const outDir = join(base, 'out');
    const day = '2026-12-10';
    const tsSec = Math.floor(Date.parse('2026-12-10T12:00:00.000Z') / 1000);

    writeJsonl(join(claudeDir, 'CANARY_FILE_DIR_333', 'CANARY_SESSION_ID_444.jsonl'), [
      { type: 'user', message: { content: 'CANARY_USER_TEXT_555' } },
      claudeLine({
        ts: '2026-12-10T10:00:00.000Z', cwd: localRepo, branch: 'CANARY_BRANCH_666',
        sessionId: 'CANARY_SESSION_ID_444', msgId: 'm1', reqId: 'r1', model: 'demo-claude-1',
        input: 100, cacheRead: 200, cw5: 30, cw1: 20, output: 40, text: 'CANARY_ASSISTANT_TEXT_777',
      }),
      claudeLine({
        ts: '2026-12-10T10:05:00.000Z', cwd: missingFolder, branch: 'CANARY_BRANCH_888',
        sessionId: 'CANARY_SESSION_ID_999', msgId: 'm2', reqId: 'r2', model: 'demo-claude-1',
        input: 10, output: 5, text: 'CANARY_SECRET_REPLY',
      }),
    ]);

    createAgyConvDb(join(agyDir, 'conversations', 'CANARY_AGY_ID_000.db'), {
      cwd: missingFolder, branch: 'CANARY_AGY_BRANCH', tsSec, model: '/home/CANARY_MODEL_USER/models/q.gguf',
      respId: 'CANARY_RESP_ID', input: 50, cacheRead: 10, output: 15, payloadText: 'CANARY_AGY_PAYLOAD',
    });

    const doc = await readDayUsage(day, {
      db, outDir, claudeDir, codexSessionsDir: join(base, 'no-cs'), codexArchivedDir: join(base, 'no-ca'),
      antigravityDir: agyDir, now: () => '2026-12-11T02:00:00.000Z',
    });

    const rawText = readFileSync(join(outDir, `${day}.json`), 'utf8');
    expect(rawText).not.toContain('CANARY_');
    expect(Object.keys(doc).sort()).toEqual([
      'boardRunsUncertain', 'day', 'incompleteSources', 'readAt', 'rows', 'unknownProjectResponses', 'version',
    ]);
    for (const r of doc.rows) {
      expect(Object.keys(r).sort()).toEqual([
        'cacheRead', 'cacheWrite1h', 'cacheWrite5m', 'cacheWriteUnknown', 'input', 'model', 'onBoard', 'output', 'program', 'project', 'responses',
      ]);
    }
    expect(doc.rows.find((r) => r.program === 'antigravity')).toMatchObject({ model: 'other model', project: 'unknown project' });
    expect(doc.rows.find((r) => r.project === 'local:demo-local-app')).toMatchObject({
      program: 'claude', model: 'demo-claude-1', onBoard: false, input: 100, cacheRead: 200, cacheWrite5m: 30, cacheWrite1h: 20, cacheWriteUnknown: 0, output: 40, responses: 1,
    });
    expect(doc.unknownProjectResponses).toBe(2);
    expect(doc.rows.filter((r) => r.project === 'unknown project')).toHaveLength(2);
  });

  it('places unpriced Codex responses (cached > input) into "other model" so tokens count and no wrong price is made', async () => {
    const base = makeTempDir('af-daily-unpriced-');
    const db = makeBoardDb();
    const repo = join(base, 'harbour-app');
    initGitRepo(repo, 'https://github.com/acme/harbour.git');
    const codexDir = join(base, 'codex');
    const outDir = join(base, 'out');
    const day = '2026-12-10';
    writeJsonl(join(codexDir, 'rollout-1.jsonl'), [
      { timestamp: '2026-12-10T10:00:00.000Z', type: 'session_meta', payload: { id: 'cx-unpriced', cwd: repo, git: { repository_url: 'https://github.com/acme/harbour.git', branch: 'main' } } },
      { timestamp: '2026-12-10T10:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra', cwd: repo } },
      {
        timestamp: '2026-12-10T10:00:02.000Z', type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 10_000, cached_input_tokens: 12_000, output_tokens: 5_000, total_tokens: 15_000 },
            total_token_usage: { input_tokens: 10_000, cached_input_tokens: 12_000, output_tokens: 5_000, total_tokens: 15_000 },
          },
        },
      },
    ]);
    const doc = await readDayUsage(day, {
      db, outDir, claudeDir: join(base, 'no-c'), codexSessionsDir: codexDir,
      codexArchivedDir: join(base, 'no-ca'), antigravityDir: join(base, 'no-a'),
      now: () => '2026-12-11T02:00:00.000Z',
    });
    expect(doc.rows).toHaveLength(1);
    expect(doc.rows[0]).toMatchObject({ project: 'github.com/acme/harbour', program: 'codex', model: 'other model', input: 10_000, output: 5_000 });
    const summary = summarizeLocalUsageMonth([doc]);
    expect(summary.totalUsd).toBeNull();
    expect(summary.totalTokens).toBe(15_000);
    expect(summary.unpricedModels).toEqual(['other model']);
  });

  it('sorts sessions across Claude/Codex/Antigravity, subagents, reviewer log dir, nameRules, live/shortened transcripts, and boardRunsUncertain', async () => {
    const base = makeTempDir('af-daily-sort-');
    const db = makeBoardDb();
    const core = createCore(db);
    const repo = join(base, 'acme-web');
    const revLogDir = join(base, 'board-logs');
    const goneMatched = join(base, 'removed-acme-wt-9');
    initGitRepo(repo, 'https://github.com/acme/web.git');
    mkdirSync(revLogDir, { recursive: true });

    const day = '2026-12-12';
    const ts = '2026-12-12T10:00:00.000Z';
    const tsSec = Math.floor(Date.parse(ts) / 1000);

    // Seed tasks + worker transcripts (Claude, Codex final, Codex live, Codex shortened live, Agy final, Agy shortened live, and worker with no transcript)
    const mkTask = (title: string) => {
      const t = core.createTask({ title, spec: 's', acceptanceCriteria: 'a' });
      const row = db.prepare('SELECT id FROM task WHERE key = ?').get(t.key) as { id: number };
      return row.id;
    };
    const addSession = (taskId: number, label: string) => {
      db.prepare('INSERT INTO agent_session(task_id, label, workspace, stage, started_at, heartbeat_at, ended_at) VALUES (?,?,?,?,?,?,?)')
        .run(taskId, label, 'default', 'implementation', '2026-12-12T09:50:00.000Z', '2026-12-12T10:10:00.000Z', '2026-12-12T10:30:00.000Z');
    };
    const addFinalTr = (taskId: number, attempt: number, engine: string, sid: string, raw: string) => {
      db.prepare("INSERT INTO task_transcript(task_id, attempt, session_id, engine, format, raw_gz, bytes, state, started_at, updated_at) VALUES (?,?,?,?,?,?,?,'final',?,?)")
        .run(taskId, attempt, sid, engine, 'claude-jsonl-gz', gzipSync(Buffer.from(raw, 'utf8')), raw.length, '2026-12-12T09:50:00.000Z', '2026-12-12T10:30:00.000Z');
    };
    const addLiveTr = (taskId: number, attempt: number, engine: string, sid: string, liveBuf: string) => {
      db.prepare("INSERT INTO task_transcript(task_id, attempt, session_id, engine, format, live_buf, bytes, state, started_at, updated_at) VALUES (?,?,?,?,?,?,?,'live',?,?)")
        .run(taskId, attempt, sid, engine, 'claude-jsonl-gz', liveBuf, liveBuf.length, '2026-12-12T09:50:00.000Z', '2026-12-12T10:30:00.000Z');
    };

    const tClaude = mkTask('T-claude'); addSession(tClaude, 'default#AF-1-a1');
    addFinalTr(tClaude, 1, 'claude', 'claude-board-1', '{"type":"assistant"}\n');

    const tCodexFinal = mkTask('T-codex-final'); addSession(tCodexFinal, 'default#AF-2-a1');
    addFinalTr(tCodexFinal, 1, 'codex', 'disp-rand-1',
      '{"type":"thread.started","thread_id":"codex-board-final"}\n{"type":"turn.started"}\n{"type":"turn.completed","usage":{"input_tokens":50,"output_tokens":10}}\n');

    const tCodexLive = mkTask('T-codex-live'); addSession(tCodexLive, 'default#AF-3-a1');
    addLiveTr(tCodexLive, 1, 'codex', 'disp-rand-2',
      '{"type":"thread.started","thread_id":"codex-board-live"}\n{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"hi"}}\n');

    const tCodexShort = mkTask('T-codex-short'); addSession(tCodexShort, 'default#AF-4-a1');
    addLiveTr(tCodexShort, 1, 'codex', 'disp-rand-3',
      '…partial truncated middle}\n{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"after cap"}}\n');

    const tAgyFinal = mkTask('T-agy-final'); addSession(tAgyFinal, 'default#AF-5-a1');
    addFinalTr(tAgyFinal, 1, 'antigravity', 'disp-rand-4',
      '{"type":"init","sessionId":"agy-board-final","model":"demo-agy","effort":"medium","mode":"agent"}\n{"type":"result","stopReason":"end_turn"}\n');

    const tAgyShort = mkTask('T-agy-short'); addSession(tAgyShort, 'default#AF-6-a1');
    addLiveTr(tAgyShort, 1, 'antigravity', 'disp-rand-5',
      '{"type":"update","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"truncated"}}}\n');

    const tNoTr = mkTask('T-no-tr'); addSession(tNoTr, 'default#AF-7-a1'); // never stored transcript!

    const claudeDir = join(base, 'claude'), codexDir = join(base, 'codex'), agyDir = join(base, 'agy'), outDir = join(base, 'out');

    // Claude: board main + board subagent + reviewer main + reviewer subagent (different cwd!) + off-board main in removed folder matched by nameRule
    writeJsonl(join(claudeDir, 'p', 'claude-board-1.jsonl'), [
      claudeLine({ ts, cwd: repo, branch: 'main', sessionId: 'claude-board-1', msgId: 'cm1', reqId: 'cr1', model: 'demo-c', input: 100, output: 10 }),
    ]);
    writeJsonl(join(claudeDir, 'p', 'claude-board-1', 'subagents', 'agent-1.jsonl'), [
      claudeLine({ ts, cwd: repo, branch: 'main', sessionId: 'claude-board-1', msgId: 'cm2', reqId: 'cr2', model: 'demo-c', input: 50, output: 5 }),
    ]);
    writeJsonl(join(claudeDir, 'p', 'claude-rev-1.jsonl'), [
      claudeLine({ ts, cwd: revLogDir, branch: 'main', sessionId: 'claude-rev-1', msgId: 'rm1', reqId: 'rr1', model: 'demo-c', input: 40, output: 4 }),
    ]);
    writeJsonl(join(claudeDir, 'p', 'claude-rev-1', 'subagents', 'agent-rev.jsonl'), [
      claudeLine({ ts, cwd: repo, branch: 'main', sessionId: 'claude-rev-1', msgId: 'rm2', reqId: 'rr2', model: 'demo-c', input: 20, output: 2 }),
    ]);
    writeJsonl(join(claudeDir, 'p', 'claude-off-1.jsonl'), [
      claudeLine({ ts, cwd: goneMatched, branch: 'main', sessionId: 'claude-off-1', msgId: 'om1', reqId: 'or1', model: 'demo-c', input: 300, output: 30 }),
    ]);

    // Codex: final board main + subagent (thread_spawn.parent_thread_id), live board main, shortened-live (falls to off-board!)
    const codexRollout = (name: string, meta: Record<string, unknown>, rid: string, input: number) => writeJsonl(join(codexDir, name), [
      { type: 'session_meta', payload: meta },
      { type: 'token_usage_record', timestamp: ts, payload: { response_id: rid, model: 'demo-x', usage: { input_tokens: input, output_tokens: 10 } } },
    ]);
    codexRollout('rollout-1.jsonl', { session_id: 'codex-board-final', cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/web.git', branch: 'main' } }, 'xr1', 80);
    codexRollout('rollout-2.jsonl', { session_id: 'codex-sub-1', cwd: repo, source: { subagent: { thread_spawn: { parent_thread_id: 'codex-board-final' } } }, git: { repository_url: 'https://github.com/acme/web.git', branch: 'main' } }, 'xr2', 20);
    codexRollout('rollout-3.jsonl', { session_id: 'codex-board-live', cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/web.git', branch: 'main' } }, 'xr3', 60);
    codexRollout('rollout-4.jsonl', { session_id: 'codex-short-unmatched', cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/web.git', branch: 'main' } }, 'xr4', 70);

    // Antigravity: final board main + subagent (parentId) + shortened-live (falls to off-board)
    createAgyConvDb(join(agyDir, 'conversations', 'agy-board-final.db'), { gitUrl: 'https://github.com/acme/web.git', tsSec, model: 'demo-a', respId: 'ar1', input: 90, output: 9 });
    createAgyConvDb(join(agyDir, 'conversations', 'agy-sub-1.db'), { parentId: 'agy-board-final', gitUrl: 'https://github.com/acme/web.git', tsSec, model: 'demo-a', respId: 'ar2', input: 10, output: 1 });
    createAgyConvDb(join(agyDir, 'conversations', 'agy-short-unmatched.db'), { gitUrl: 'https://github.com/acme/web.git', tsSec, model: 'demo-a', respId: 'ar3', input: 45, output: 5 });

    const doc = await readDayUsage(day, {
      db, outDir, claudeDir, codexSessionsDir: codexDir, codexArchivedDir: join(base, 'no-ca'), antigravityDir: agyDir,
      reviewerLogDirs: [revLogDir], nameRules: [{ pattern: '*removed-acme-*', project: 'acme-renamed' }],
      now: () => '2026-12-13T02:00:00.000Z',
    });

    // 3 runs could not be matched: shortened Codex live, shortened Agy live, and worker with no stored transcript
    expect(doc.boardRunsUncertain).toBe(3);

    const find = (project: string, program: string, onBoard: boolean) =>
      doc.rows.find((r) => r.project === project && r.program === program && r.onBoard === onBoard);

    // Claude board: main(100) + subagent(50) + reviewer subagent in repo(20) = 170 in github.com/acme/web
    expect(find('github.com/acme/web', 'claude', true)).toMatchObject({ input: 170, responses: 3 });
    // Reviewer main ran in revLogDir (not a git repo -> unknown project, onBoard: true)
    expect(find('unknown project', 'claude', true)).toMatchObject({ input: 40, responses: 1 });
    // Off-board removed folder mapped by nameRule -> acme-renamed (NOT counted in unknownProjectResponses)
    expect(find('acme-renamed', 'claude', false)).toMatchObject({ input: 300, responses: 1 });
    expect(doc.unknownProjectResponses).toBe(1);

    // Codex board: final(80) + subagent(20) + live(60) = 160; shortened-live(70) -> off-board
    expect(find('github.com/acme/web', 'codex', true)).toMatchObject({ input: 160, responses: 3 });
    expect(find('github.com/acme/web', 'codex', false)).toMatchObject({ input: 70, responses: 1 });

    // Antigravity board: final(90) + subagent(10) = 100; shortened-live(45) -> off-board
    expect(find('github.com/acme/web', 'antigravity', true)).toMatchObject({ input: 100, responses: 2 });
    expect(find('github.com/acme/web', 'antigravity', false)).toMatchObject({ input: 45, responses: 1 });
  });

  it('reads live open WAL Antigravity DB without modifying or locking source folder, and works with zero engines installed', async () => {
    const base = makeTempDir('af-daily-wal-');
    const db = makeBoardDb();
    const agyDir = join(base, 'agy'), convDir = join(agyDir, 'conversations'), outDir = join(base, 'out');
    const tsSec = Math.floor(Date.parse('2026-12-14T11:00:00.000Z') / 1000);
    const livePath = join(convDir, 'live-open.db');
    createAgyConvDb(livePath, {
      wal: true, keepOpen: true, gitUrl: 'https://github.com/acme/wal-demo.git',
      tsSec, model: 'demo-wal-m', respId: 'wal-r1', input: 220, cacheRead: 30, output: 12,
    });
    expect(existsSync(`${livePath}-wal`)).toBe(true);
    const beforeFiles = readdirSync(convDir).sort();
    const beforeMtime = statSync(livePath).mtimeMs;

    const doc = await readDayUsage('2026-12-14', {
      db, outDir, claudeDir: join(base, 'missing-c'), codexSessionsDir: join(base, 'missing-cs'),
      codexArchivedDir: join(base, 'missing-ca'), antigravityDir: agyDir, now: () => '2026-12-15T02:00:00.000Z',
    });
    expect(doc.rows).toEqual([{
      project: 'github.com/acme/wal-demo', program: 'antigravity', model: 'demo-wal-m', onBoard: false,
      input: 220, cacheRead: 30, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, output: 12, responses: 1,
    }]);
    expect(readdirSync(convDir).sort()).toEqual(beforeFiles);
    expect(statSync(livePath).mtimeMs).toBe(beforeMtime);

    // Works cleanly with zero engines installed
    const emptyOut = join(base, 'empty-out');
    const emptyDoc = await readDayUsage('2026-12-14', {
      db, outDir: emptyOut, claudeDir: join(base, 'none-c'), codexSessionsDir: join(base, 'none-cs'),
      codexArchivedDir: join(base, 'none-ca'), antigravityDir: join(base, 'none-a'),
    });
    expect(emptyDoc.rows).toEqual([]);
    expect(emptyDoc.incompleteSources).toBe(0);
    expect(emptyDoc.unknownProjectResponses).toBe(0);
  });

  it('reads multiple days in one pass, supports boardFolders, 7d-before/1d-after transcripts, incompleteSources, and refuses unfinished days (with 1h grace)', async () => {
    const base = makeTempDir('af-daily-multi-');
    const db = makeBoardDb();
    const core = createCore(db);
    const repo = join(base, 'acme-multi');
    const oldReviewDir = join(base, 'old-reviewer-logs');
    initGitRepo(repo, 'https://github.com/acme/multi.git');
    mkdirSync(oldReviewDir, { recursive: true });

    const claudeDir = join(base, 'claude'), codexDir = join(base, 'codex'), outDir = join(base, 'out');
    // Refuses today, future, and yesterday inside the 1h grace window
    await expect(readDaysUsage(['2026-12-20'], { db, outDir, claudeDir, codexSessionsDir: codexDir, codexArchivedDir: join(base, 'no-ca'), antigravityDir: join(base, 'no-a'), now: () => '2026-12-20T12:00:00.000Z' })).rejects.toThrow();
    await expect(readDaysUsage(['2026-12-19'], { db, outDir, claudeDir, codexSessionsDir: codexDir, codexArchivedDir: join(base, 'no-ca'), antigravityDir: join(base, 'no-a'), now: () => '2026-12-20T00:59:59.000Z' })).rejects.toThrow();

    // 1. Codex transcript saved 00:01 the next day for a 23:59 response (1 day after)
    const tLate = core.createTask({ title: 'Late', spec: 's', acceptanceCriteria: 'a' });
    const tLateId = (db.prepare('SELECT id FROM task WHERE key = ?').get(tLate.key) as { id: number }).id;
    const lateRaw = '{"type":"thread.started","thread_id":"codex-late-save"}\n';
    db.prepare("INSERT INTO task_transcript(task_id, attempt, session_id, engine, format, raw_gz, bytes, state, started_at, updated_at) VALUES (?,1,'r1','codex','claude-jsonl-gz',?,?,'final',?,?)")
      .run(tLateId, gzipSync(Buffer.from(lateRaw)), lateRaw.length, '2026-12-12T00:01:00.000Z', '2026-12-12T00:02:00.000Z');

    // 2. Codex transcript from 5 days earlier resumed on Dec 11 (within 7 days before)
    const tOld = core.createTask({ title: 'Resumed', spec: 's', acceptanceCriteria: 'a' });
    const tOldId = (db.prepare('SELECT id FROM task WHERE key = ?').get(tOld.key) as { id: number }).id;
    const oldRaw = '{"type":"thread.started","thread_id":"codex-resumed-5d"}\n';
    db.prepare("INSERT INTO task_transcript(task_id, attempt, session_id, engine, format, raw_gz, bytes, state, started_at, updated_at) VALUES (?,1,'r2','codex','claude-jsonl-gz',?,?,'final',?,?)")
      .run(tOldId, gzipSync(Buffer.from(oldRaw)), oldRaw.length, '2026-12-05T10:00:00.000Z', '2026-12-05T10:30:00.000Z');

    // Sessions across Dec 10 (boardFolders) and Dec 11 (late-save + resumed-5d) + a truncated file + a mid-file bad JSON line
    writeJsonl(join(claudeDir, 'p', 'old-rev.jsonl'), [
      claudeLine({ ts: '2026-12-10T10:00:00.000Z', cwd: oldReviewDir, branch: 'main', sessionId: 'old-rev-1', msgId: 'or1', reqId: 'orr1', model: 'demo-c', input: 33, output: 3 }),
    ]);
    writeFileSync(join(claudeDir, 'p', 'broken.jsonl'), '{"type":"assistant","truncated":true', 'utf8');
    writeFileSync(
      join(claudeDir, 'p', 'bad-mid.jsonl'),
      `${JSON.stringify(claudeLine({ ts: '2026-12-10T11:00:00.000Z', cwd: repo, branch: 'main', sessionId: 'bm1', msgId: 'bm1', reqId: 'br1', model: 'demo-c', input: 5, output: 1 }))}\n{broken mid line\n${JSON.stringify(claudeLine({ ts: '2026-12-10T11:01:00.000Z', cwd: repo, branch: 'main', sessionId: 'bm1', msgId: 'bm2', reqId: 'br2', model: 'demo-c', input: 5, output: 1 }))}\n`,
      'utf8',
    );
    writeJsonl(join(codexDir, 'rollout-late.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'codex-late-save', cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/multi.git', branch: 'main' } } },
      { type: 'token_usage_record', timestamp: '2026-12-11T23:59:00.000Z', payload: { response_id: 'late-r1', model: 'demo-x', usage: { input_tokens: 44, output_tokens: 4 } } },
    ]);
    writeJsonl(join(codexDir, 'rollout-resumed.jsonl'), [
      { type: 'session_meta', payload: { session_id: 'codex-resumed-5d', cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/multi.git', branch: 'main' } } },
      { type: 'token_usage_record', timestamp: '2026-12-11T12:00:00.000Z', payload: { response_id: 'res-r1', model: 'demo-x', usage: { input_tokens: 55, output_tokens: 5 } } },
    ]);
    // Pass an existing file as codexArchivedDir so readdirSync fails with ENOTDIR -> counts in incompleteSources
    const notADir = join(base, 'not-a-dir');
    writeFileSync(notADir, 'x');

    const docs = await readDaysUsage(['2026-12-11', '2026-12-10'], {
      db, outDir, claudeDir, codexSessionsDir: codexDir, codexArchivedDir: notADir, antigravityDir: join(base, 'no-a'),
      boardFolders: [oldReviewDir], now: () => '2026-12-12T01:00:00.000Z',
    });
    expect(docs.map((d) => d.day)).toEqual(['2026-12-11', '2026-12-10']);
    expect(docs[0]!.rows).toEqual([expect.objectContaining({ project: 'github.com/acme/multi', program: 'codex', onBoard: true, input: 99, responses: 2 })]);
    expect(docs[0]!.incompleteSources).toBe(3); // truncated file + mid-file bad JSON line + unreadable dir (ENOTDIR)
    expect(docs[1]!.rows).toContainEqual(expect.objectContaining({ project: 'unknown project', program: 'claude', onBoard: true, input: 33, responses: 1 }));
    expect(existsSync(join(outDir, '2026-12-10.json'))).toBe(true);
    expect(existsSync(join(outDir, '2026-12-11.json'))).toBe(true);
  });

  it('marks runs certain only via a matching task response in window: covers shared transcripts, pre-claim exit retries, midnight runs, host filter, and boardFolders/<worktree>', async () => {
    const base = makeTempDir('af-daily-uncertain-');
    const repo = join(base, 'acme-certain');
    initGitRepo(repo, 'https://github.com/acme/certain.git');
    const empty = { claudeDir: join(base, 'no-c'), codexSessionsDir: join(base, 'no-cs'), codexArchivedDir: join(base, 'no-ca'), antigravityDir: join(base, 'no-a') };
    const outDir = join(base, 'out');
    const addRun = (db: DatabaseSync, taskId: number, label: string, startIso: string, endIso: string | null, host: string | null = 'this-box') =>
      db.prepare('INSERT INTO agent_session(task_id, label, host, workspace, stage, started_at, heartbeat_at, ended_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(taskId, label, host, 'default', 'implementation', startIso, startIso, endIso);
    const idOf = (db: DatabaseSync, key: string) => (db.prepare('SELECT id FROM task WHERE key = ?').get(key) as { id: number }).id;

    // 1. Claude + Claude sharing attempt 1 (COALESCE kept c-1): Dec 10 has c-1 response -> 0; Dec 11 has c-2 (lost) -> 1
    {
      const db = makeBoardDb(), core = createCore(db), claudeDir = join(base, 'c1');
      const t = core.createTask({ title: 'Claude twice', spec: 's', acceptanceCriteria: 'a' }), id = idOf(db, t.key);
      addRun(db, id, 'default#AF-1-a1', '2026-12-10T10:00:00.000Z', '2026-12-10T10:30:00.000Z');
      core.saveTranscript(t.key, { attempt: 1, sessionId: 'c-1', engine: 'claude', raw: '{}\n' });
      addRun(db, id, 'default#AF-1-a1', '2026-12-11T10:00:00.000Z', '2026-12-11T10:30:00.000Z');
      core.saveTranscript(t.key, { attempt: 1, sessionId: 'c-2', engine: 'claude', raw: '{}\n' });
      db.prepare('UPDATE task_transcript SET started_at = ?, updated_at = ? WHERE task_id = ?').run('2026-12-10T10:00:00.000Z', '2026-12-11T10:30:00.000Z', id);
      writeJsonl(join(claudeDir, 'p', 'c1.jsonl'), [
        claudeLine({ ts: '2026-12-10T10:15:00.000Z', cwd: repo, branch: 'main', sessionId: 'c-1', msgId: 'm1', reqId: 'r1', model: 'demo-c', input: 10, output: 1 }),
        claudeLine({ ts: '2026-12-11T10:15:00.000Z', cwd: repo, branch: 'main', sessionId: 'c-2', msgId: 'm2', reqId: 'r2', model: 'demo-c', input: 10, output: 1 }),
      ]);
      const [d11, d10] = await readDaysUsage(['2026-12-11', '2026-12-10'], { db, outDir, ...empty, claudeDir, host: 'THIS-BOX', now: () => '2026-12-12T02:00:00.000Z' });
      expect(d10!.boardRunsUncertain).toBe(0);
      expect(d11!.boardRunsUncertain).toBe(1);
    }

    // 2. Codex + Codex sharing attempt 1 (raw_gz kept x-2): Dec 10 has x-1 (lost) -> 1; Dec 11 has x-2 response -> 0
    {
      const db = makeBoardDb(), core = createCore(db), codexDir = join(base, 'x2');
      const t = core.createTask({ title: 'Codex twice', spec: 's', acceptanceCriteria: 'a' }), id = idOf(db, t.key);
      addRun(db, id, 'default#AF-1-a1', '2026-12-10T10:00:00.000Z', '2026-12-10T10:30:00.000Z');
      core.saveTranscript(t.key, { attempt: 1, sessionId: 'r1', engine: 'codex', raw: '{"type":"thread.started","thread_id":"x-1"}\n' });
      addRun(db, id, 'default#AF-1-a1', '2026-12-11T10:00:00.000Z', '2026-12-11T10:30:00.000Z');
      core.saveTranscript(t.key, { attempt: 1, sessionId: 'r2', engine: 'codex', raw: '{"type":"thread.started","thread_id":"x-2"}\n' });
      db.prepare('UPDATE task_transcript SET started_at = ?, updated_at = ? WHERE task_id = ?').run('2026-12-10T10:00:00.000Z', '2026-12-11T10:30:00.000Z', id);
      writeJsonl(join(codexDir, 'rollout-1.jsonl'), [
        { type: 'session_meta', payload: { session_id: 'x-1', cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/certain.git', branch: 'main' } } },
        { type: 'token_usage_record', timestamp: '2026-12-10T10:15:00.000Z', payload: { response_id: 'xr1', model: 'demo-x', usage: { input_tokens: 20, output_tokens: 2 } } },
      ]);
      writeJsonl(join(codexDir, 'rollout-2.jsonl'), [
        { type: 'session_meta', payload: { session_id: 'x-2', cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/certain.git', branch: 'main' } } },
        { type: 'token_usage_record', timestamp: '2026-12-11T10:15:00.000Z', payload: { response_id: 'xr2', model: 'demo-x', usage: { input_tokens: 20, output_tokens: 2 } } },
      ]);
      const [d11, d10] = await readDaysUsage(['2026-12-11', '2026-12-10'], { db, outDir, ...empty, codexSessionsDir: codexDir, host: 'this-box', now: () => '2026-12-12T02:00:00.000Z' });
      expect(d10!.boardRunsUncertain).toBe(1);
      expect(d11!.boardRunsUncertain).toBe(0);
    }

    // 3. Codex then Claude with same attempt 1 (COALESCE kept Codex random UUID) -> neither matches -> both days 1
    {
      const db = makeBoardDb(), core = createCore(db), claudeDir = join(base, 'c3'), codexDir = join(base, 'x3');
      const t = core.createTask({ title: 'Codex then Claude', spec: 's', acceptanceCriteria: 'a' }), id = idOf(db, t.key);
      addRun(db, id, 'default#AF-1-a1', '2026-12-10T10:00:00.000Z', '2026-12-10T10:30:00.000Z');
      core.saveTranscript(t.key, { attempt: 1, sessionId: 'codex-rand', engine: 'codex', raw: '{"type":"thread.started","thread_id":"x-orig"}\n' });
      addRun(db, id, 'default#AF-1-a1', '2026-12-11T10:00:00.000Z', '2026-12-11T10:30:00.000Z');
      core.saveTranscript(t.key, { attempt: 1, sessionId: 'claude-second', engine: 'claude', raw: '{}\n' });
      db.prepare('UPDATE task_transcript SET started_at = ?, updated_at = ? WHERE task_id = ?').run('2026-12-10T10:00:00.000Z', '2026-12-11T10:30:00.000Z', id);
      writeJsonl(join(codexDir, 'rollout-o.jsonl'), [
        { type: 'session_meta', payload: { session_id: 'x-orig', cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/certain.git', branch: 'main' } } },
        { type: 'token_usage_record', timestamp: '2026-12-10T10:15:00.000Z', payload: { response_id: 'xo1', model: 'demo-x', usage: { input_tokens: 15, output_tokens: 2 } } },
      ]);
      writeJsonl(join(claudeDir, 'p', 'c-sec.jsonl'), [
        claudeLine({ ts: '2026-12-11T10:15:00.000Z', cwd: repo, branch: 'main', sessionId: 'claude-second', msgId: 'cs1', reqId: 'cr1', model: 'demo-c', input: 15, output: 2 }),
      ]);
      const [d11, d10] = await readDaysUsage(['2026-12-11', '2026-12-10'], { db, outDir, ...empty, claudeDir, codexSessionsDir: codexDir, host: 'this-box', now: () => '2026-12-12T02:00:00.000Z' });
      expect(d10!.boardRunsUncertain).toBe(1);
      expect(d11!.boardRunsUncertain).toBe(1);
    }

    // 4. Astra-4: clean exit before claim saves transcript & refunds attempt 1; retry next day AND retry 1 min later -> uncertain=1
    {
      const db = makeBoardDb(), core = createCore(db), claudeDir = join(base, 'c4');
      // 4a: pre-claim exit Dec 10, retry claims Dec 11
      const tNext = core.createTask({ title: 'Pre-claim next day', spec: 's', acceptanceCriteria: 'a' }), idNext = idOf(db, tNext.key);
      core.saveTranscript(tNext.key, { attempt: 1, sessionId: 'c-pre-1', engine: 'claude', raw: '{}\n' });
      addRun(db, idNext, 'default#AF-1-a1', '2026-12-11T10:00:00.000Z', '2026-12-11T10:30:00.000Z');
      core.saveTranscript(tNext.key, { attempt: 1, sessionId: 'c-retry-1', engine: 'claude', raw: '{}\n' });
      db.prepare('UPDATE task_transcript SET started_at = ?, updated_at = ? WHERE task_id = ?').run('2026-12-10T10:00:00.000Z', '2026-12-11T10:30:00.000Z', idNext);
      // 4b: pre-claim exit Dec 10 10:00, retry claims 1 minute later at 10:01..10:10
      const tMin = core.createTask({ title: 'Pre-claim 1m', spec: 's', acceptanceCriteria: 'a' }), idMin = idOf(db, tMin.key);
      core.saveTranscript(tMin.key, { attempt: 1, sessionId: 'c-pre-2', engine: 'claude', raw: '{}\n' });
      addRun(db, idMin, 'default#AF-2-a1', '2026-12-10T10:01:00.000Z', '2026-12-10T10:10:00.000Z');
      core.saveTranscript(tMin.key, { attempt: 1, sessionId: 'c-retry-2', engine: 'claude', raw: '{}\n' });
      db.prepare('UPDATE task_transcript SET started_at = ?, updated_at = ? WHERE task_id = ?').run('2026-12-10T10:00:00.000Z', '2026-12-10T10:10:00.000Z', idMin);
      writeJsonl(join(claudeDir, 'p', 'pre-retry.jsonl'), [
        claudeLine({ ts: '2026-12-10T10:00:10.000Z', cwd: repo, branch: 'main', sessionId: 'c-pre-2', msgId: 'p1', reqId: 'pr1', model: 'demo-c', input: 5, output: 1 }),
        claudeLine({ ts: '2026-12-10T10:05:00.000Z', cwd: repo, branch: 'main', sessionId: 'c-retry-2', msgId: 'p2', reqId: 'pr2', model: 'demo-c', input: 5, output: 1 }),
        claudeLine({ ts: '2026-12-11T10:15:00.000Z', cwd: repo, branch: 'main', sessionId: 'c-retry-1', msgId: 'p3', reqId: 'pr3', model: 'demo-c', input: 5, output: 1 }),
      ]);
      const [d11, d10] = await readDaysUsage(['2026-12-11', '2026-12-10'], { db, outDir, ...empty, claudeDir, host: 'this-box', now: () => '2026-12-12T02:00:00.000Z' });
      expect(d10!.boardRunsUncertain).toBe(1);
      expect(d11!.boardRunsUncertain).toBe(1);
    }

    // 5. Run over UTC midnight: responses on both days -> 0 on both; response on first day only -> 0 then 1
    {
      const db = makeBoardDb(), core = createCore(db), claudeDir = join(base, 'c5');
      const tBoth = core.createTask({ title: 'Midnight both', spec: 's', acceptanceCriteria: 'a' }), idBoth = idOf(db, tBoth.key);
      addRun(db, idBoth, 'default#AF-1-a1', '2026-12-10T23:50:00.000Z', '2026-12-11T00:20:00.000Z');
      core.saveTranscript(tBoth.key, { attempt: 1, sessionId: 'c-mid-both', engine: 'claude', raw: '{}\n' });
      const tOne = core.createTask({ title: 'Midnight one', spec: 's', acceptanceCriteria: 'a' }), idOne = idOf(db, tOne.key);
      addRun(db, idOne, 'default#AF-2-a1', '2026-12-10T23:50:00.000Z', '2026-12-11T00:20:00.000Z');
      core.saveTranscript(tOne.key, { attempt: 1, sessionId: 'c-mid-one', engine: 'claude', raw: '{}\n' });
      writeJsonl(join(claudeDir, 'p', 'mid.jsonl'), [
        claudeLine({ ts: '2026-12-10T23:55:00.000Z', cwd: repo, branch: 'main', sessionId: 'c-mid-both', msgId: 'mb1', reqId: 'rb1', model: 'demo-c', input: 10, output: 1 }),
        claudeLine({ ts: '2026-12-11T00:05:00.000Z', cwd: repo, branch: 'main', sessionId: 'c-mid-both', msgId: 'mb2', reqId: 'rb2', model: 'demo-c', input: 10, output: 1 }),
        claudeLine({ ts: '2026-12-10T23:55:00.000Z', cwd: repo, branch: 'main', sessionId: 'c-mid-one', msgId: 'mo1', reqId: 'ro1', model: 'demo-c', input: 10, output: 1 }),
      ]);
      const [d11, d10] = await readDaysUsage(['2026-12-11', '2026-12-10'], { db, outDir, ...empty, claudeDir, host: 'this-box', now: () => '2026-12-12T02:00:00.000Z' });
      expect(d10!.boardRunsUncertain).toBe(0);
      expect(d11!.boardRunsUncertain).toBe(1);
    }

    // 6. Host filtering + boardFolders worker clone recognises <folder>/.worktrees/x without any id
    {
      const db = makeBoardDb(), core = createCore(db);
      const cloneRoot = join(base, 'board-worker-clone');
      initGitRepo(cloneRoot, 'https://github.com/acme/clone-demo.git');
      const wtDir = join(cloneRoot, '.worktrees', 'AF-99'), claudeDir = join(base, 'claude-wt');
      writeJsonl(join(claudeDir, 'p', 'no-id-wt.jsonl'), [
        claudeLine({ ts: '2026-12-10T11:00:00.000Z', cwd: wtDir, branch: 'feat/x', sessionId: 'never-stored-id', msgId: 'wm1', reqId: 'wr1', model: 'demo-c', input: 88, output: 8 }),
      ]);
      const t1 = core.createTask({ title: 'Other host', spec: 's', acceptanceCriteria: 'a' });
      const t2 = core.createTask({ title: 'This host', spec: 's', acceptanceCriteria: 'a' });
      const t3 = core.createTask({ title: 'Null host', spec: 's', acceptanceCriteria: 'a' });
      addRun(db, idOf(db, t1.key), 'default#AF-1-a1', '2026-12-10T10:00:00.000Z', '2026-12-10T10:30:00.000Z', 'other-machine');
      addRun(db, idOf(db, t2.key), 'default#AF-2-a1', '2026-12-10T10:00:00.000Z', '2026-12-10T10:30:00.000Z', 'THIS-BOX');
      addRun(db, idOf(db, t3.key), 'default#AF-3-a1', '2026-12-10T10:00:00.000Z', '2026-12-10T10:30:00.000Z', null);
      const doc = await readDayUsage('2026-12-10', {
        db, outDir, ...empty, claudeDir, boardFolders: [cloneRoot], host: 'this-box', now: () => '2026-12-11T02:00:00.000Z',
      });
      expect(doc.boardRunsUncertain).toBe(2);
      expect(doc.rows).toEqual([expect.objectContaining({ project: 'github.com/acme/clone-demo', program: 'claude', onBoard: true, input: 88, responses: 1 })]);
    }
  });

  it('extracts start-event session ids from real Codex and Antigravity shapes and handles missing/truncated lines', () => {
    expect(extractStartEventSessionId('codex', '{"type":"thread.started","thread_id":"00000000-0000-0000-0000-000000000001"}\n')).toBe('00000000-0000-0000-0000-000000000001');
    expect(extractStartEventSessionId('antigravity', '{"type":"init","sessionId":"agy-sess-1","model":"demo"}\n')).toBe('agy-sess-1');
    expect(extractStartEventSessionId('codex', '{"type":"turn.started"}\n')).toBeNull();
    expect(extractStartEventSessionId('antigravity', '{broken\n{"type":"update"}\n')).toBeNull();
  });
});

describe('usageWorker subprocess, board idle check, lock contention, cleanup, and gitignore', () => {
  it('cleans only stale exact mkdtemp directories and .tmp files, never unrelated files or non-mkdtemp names', () => {
    const base = makeTempDir('af-daily-clean-');
    const fakeTmp = join(base, 'tmp'), usageDir = join(base, 'usage');
    mkdirSync(join(fakeTmp, 'af-agy-Ab12Cd'), { recursive: true });
    mkdirSync(join(fakeTmp, 'af-agy-Xy98Zw'), { recursive: true });
    mkdirSync(join(fakeTmp, 'af-agy-old-custom'), { recursive: true });
    mkdirSync(join(fakeTmp, 'unrelated-old'), { recursive: true });
    writeFileSync(join(fakeTmp, 'af-agy-notes.txt'), 'keep');
    writeFileSync(join(fakeTmp, 'af-agy-Ab12Ce'), 'file-not-dir');
    mkdirSync(usageDir, { recursive: true });
    writeFileSync(join(usageDir, '2026-12-10.json.111.tmp'), 'half');
    writeFileSync(join(usageDir, '2026-12-10.json.222.tmp'), 'fresh');
    writeFileSync(join(usageDir, '2026-12-10.json'), '{}');

    const now = Date.now(), old = new Date(now - 2 * 3_600_000);
    for (const p of [
      join(fakeTmp, 'af-agy-Ab12Cd'), join(fakeTmp, 'af-agy-old-custom'), join(fakeTmp, 'unrelated-old'),
      join(fakeTmp, 'af-agy-notes.txt'), join(fakeTmp, 'af-agy-Ab12Ce'), join(usageDir, '2026-12-10.json.111.tmp'),
    ]) utimesSync(p, old, old);

    cleanupStaleTemps(usageDir, fakeTmp, 3_600_000, now);
    expect(existsSync(join(fakeTmp, 'af-agy-Ab12Cd'))).toBe(false);
    expect(existsSync(join(fakeTmp, 'af-agy-Xy98Zw'))).toBe(true);
    expect(existsSync(join(fakeTmp, 'af-agy-old-custom'))).toBe(true);
    expect(existsSync(join(fakeTmp, 'af-agy-notes.txt'))).toBe(true);
    expect(existsSync(join(fakeTmp, 'af-agy-Ab12Ce'))).toBe(true);
    expect(existsSync(join(fakeTmp, 'unrelated-old'))).toBe(true);
    expect(existsSync(join(usageDir, '2026-12-10.json.111.tmp'))).toBe(false);
    expect(existsSync(join(usageDir, '2026-12-10.json.222.tmp'))).toBe(true);
    expect(existsSync(join(usageDir, '2026-12-10.json'))).toBe(true);
  });

  it('detects active workers and reviews via agent_session, leased task_execution, and supervisor heartbeat', () => {
    const db = makeBoardDb();
    const core = createCore(db);
    expect(hasActiveBoardWork(db)).toBe(false);

    const t = core.createTask({ title: 'Active', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    const claim = core.claimNextTask({ taskKey: t.key });
    expect(claim).not.toBeNull();
    expect(hasActiveBoardWork(db)).toBe(true);
    core.submitResult(t.key, { summary: 'done' });
    expect(hasActiveBoardWork(db)).toBe(false);

    core.recordSupervisorHeartbeat({ name: 'rev-1', kind: 'reviewer', workspaces: ['default'], inFlight: 1, capacity: 1, pollSeconds: 10 });
    expect(hasActiveBoardWork(db)).toBe(true);
    core.recordSupervisorHeartbeat({ name: 'rev-1', kind: 'reviewer', workspaces: ['default'], inFlight: 0, capacity: 1, pollSeconds: 10 });
    expect(hasActiveBoardWork(db)).toBe(false);
  });

  it('runs usageWorker as a separate process, respects enabled/idle/lock, and checks .gitignore covers .agentfactory/', () => {
    const base = makeTempDir('af-daily-worker-');
    const dbPath = join(base, 'board.db'), outDir = join(base, 'usage'), claudeDir = join(base, 'claude');
    const repo = join(base, 'demo-repo');
    initGitRepo(repo, 'https://github.com/acme/worker-demo.git');
    const db = makeBoardDb(dbPath);
    const workerEntry = resolve('packages/core/dist/bin/usageWorker.js');
    const env = {
      ...process.env, AF_USAGE_CLAUDE_DIR: claudeDir, AF_USAGE_CODEX_DIR: join(base, 'no-cs'),
      AF_USAGE_CODEX_ARCHIVED_DIR: join(base, 'no-ca'), AF_USAGE_AGY_DIR: join(base, 'no-a'),
    };
    writeJsonl(join(claudeDir, 'p', 's1.jsonl'), [
      claudeLine({ ts: '2026-12-15T10:00:00.000Z', cwd: repo, branch: 'main', sessionId: 's1', msgId: 'm1', reqId: 'r1', model: 'demo-m', input: 12, output: 3 }),
    ]);

    // Off by default -> worker exits 0 and writes nothing
    execFileSync(process.execPath, [workerEntry, '--db', dbPath, '--out', outDir, '--days', '2026-12-15'], { env });
    expect(existsSync(join(outDir, '2026-12-15.json'))).toBe(false);

    // Enable, then hold exclusive lock -> second worker exits 0 cleanly without writing
    setLocalUsageSettings(db, { enabled: true, since: null, nameRules: [] });
    mkdirSync(outDir, { recursive: true });
    const lockDb = new DatabaseSync(join(outDir, 'usage.lock.db'));
    openDbs.push(lockDb);
    lockDb.exec('BEGIN EXCLUSIVE');
    execFileSync(process.execPath, [workerEntry, '--db', dbPath, '--out', outDir, '--days', '2026-12-15'], { env });
    expect(existsSync(join(outDir, '2026-12-15.json'))).toBe(false);
    lockDb.close();

    // Release lock -> worker writes 2026-12-15.json atomically (no .tmp left)
    execFileSync(process.execPath, [workerEntry, '--db', dbPath, '--out', outDir, '--days', '2026-12-15'], { env });
    expect(existsSync(join(outDir, '2026-12-15.json'))).toBe(true);
    expect(readdirSync(outDir).some((f) => f.endsWith('.tmp'))).toBe(false);
    const written = JSON.parse(readFileSync(join(outDir, '2026-12-15.json'), 'utf8')) as { day: string; rows: Array<{ input: number }> };
    expect(written.day).toBe('2026-12-15');
    expect(written.rows[0]?.input).toBe(12);

    // Verify .agentfactory/ is gitignored in this repository
    const gitignore = readFileSync(resolve('.gitignore'), 'utf8');
    expect(gitignore.split(/\r?\n/).some((l) => l.trim() === '.agentfactory/')).toBe(true);
  });
});
