import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { formatTerminalReport, generateUsageReport } from '../src/usage/index.js';
import { readSqliteReadOnly } from '../src/usage/antigravity.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// Minimal protobuf encoder for synthetic Antigravity SQLite fixtures
function varint(n: number | bigint): Buffer {
  let v = BigInt(n);
  const bytes: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}
const pbVarint = (f: number, v: number | bigint): Buffer => Buffer.concat([varint((f << 3) | 0), varint(v)]);
const pbBytes = (f: number, b: Buffer): Buffer => Buffer.concat([varint((f << 3) | 2), varint(b.length), b]);
const pbStr = (f: number, s: string): Buffer => pbBytes(f, Buffer.from(s, 'utf8'));
const pbMsg = (f: number, parts: Buffer[]): Buffer => pbBytes(f, Buffer.concat(parts));

function encodeUsage(opts: {
  modelEnum?: number;
  input?: number;
  output?: number;
  cacheWrite?: number;
  cacheRead?: number;
  respId?: string;
  thinking?: number;
  answer?: number;
}): Buffer {
  const parts: Buffer[] = [];
  if (opts.modelEnum !== undefined) parts.push(pbVarint(1, opts.modelEnum));
  if (opts.input !== undefined) parts.push(pbVarint(2, opts.input));
  if (opts.output !== undefined) parts.push(pbVarint(3, opts.output));
  if (opts.cacheWrite !== undefined) parts.push(pbVarint(4, opts.cacheWrite));
  if (opts.cacheRead !== undefined) parts.push(pbVarint(5, opts.cacheRead));
  if (opts.respId !== undefined) parts.push(pbStr(7, opts.respId));
  if (opts.thinking !== undefined) parts.push(pbVarint(9, opts.thinking));
  if (opts.answer !== undefined) parts.push(pbVarint(10, opts.answer));
  return Buffer.concat(parts);
}

function encodeGenData(opts: { modelEnum?: number; model?: string; usage?: Parameters<typeof encodeUsage>[0] }): Buffer {
  const inner: Buffer[] = [];
  if (opts.modelEnum !== undefined) inner.push(pbVarint(3, opts.modelEnum));
  if (opts.usage) inner.push(pbBytes(4, encodeUsage(opts.usage)));
  if (opts.model !== undefined) inner.push(pbStr(19, opts.model));
  return pbMsg(1, inner);
}

function encodeStepMeta(opts: { tsSec?: number; usage?: Parameters<typeof encodeUsage>[0]; respId?: string }): Buffer {
  const parts: Buffer[] = [];
  if (opts.tsSec !== undefined) parts.push(pbMsg(1, [pbVarint(1, opts.tsSec)]));
  if (opts.usage) parts.push(pbBytes(9, encodeUsage(opts.usage)));
  if (opts.respId !== undefined) parts.push(pbStr(35, opts.respId));
  return Buffer.concat(parts);
}

function encodeTrajBlob(opts: { workspaceUri?: string; gitUrl?: string; branch?: string; parentId?: string }): Buffer {
  const parts: Buffer[] = [];
  if (opts.workspaceUri || opts.gitUrl || opts.branch) {
    const ws: Buffer[] = [];
    if (opts.workspaceUri) ws.push(pbStr(1, opts.workspaceUri));
    if (opts.gitUrl) ws.push(pbMsg(3, [pbStr(2, opts.gitUrl)]));
    if (opts.branch) ws.push(pbStr(4, opts.branch));
    parts.push(pbMsg(1, ws));
  }
  if (opts.parentId) parts.push(pbStr(5, opts.parentId));
  return Buffer.concat(parts);
}

function createConvDb(
  dbPath: string,
  opts: {
    wal?: boolean;
    keepOpen?: boolean;
    omitTable?: 'gen_metadata' | 'steps' | 'trajectory_metadata_blob';
    trajBlob?: Buffer | null;
    gens?: { idx: number; data: Buffer }[];
    steps?: { idx: number; stepType: number; status?: number; metadata: Buffer | null; payload?: string }[];
  },
): DatabaseSync | null {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  if (opts.wal) {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  }
  if (opts.omitTable !== 'gen_metadata') {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);');
  }
  if (opts.omitTable !== 'steps') {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB, step_payload BLOB);');
  }
  if (opts.omitTable !== 'trajectory_metadata_blob') {
    db.exec('CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY DEFAULT "main", data BLOB);');
  }
  if (opts.omitTable !== 'trajectory_metadata_blob' && opts.trajBlob !== null && opts.trajBlob !== undefined) {
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', opts.trajBlob);
  }
  if (opts.omitTable !== 'gen_metadata' && opts.gens) {
    const stmt = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
    for (const g of opts.gens) stmt.run(g.idx, g.data, g.data.length);
  }
  if (opts.omitTable !== 'steps' && opts.steps) {
    const stmt = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
    for (const s of opts.steps) {
      stmt.run(s.idx, s.stepType, s.status ?? 3, s.metadata, s.payload ? Buffer.from(s.payload, 'utf8') : null);
    }
  }
  if (opts.keepOpen) return db;
  db.close();
  return null;
}

function createSummariesDb(
  dbPath: string,
  rows: { id: string; workspaceUris: string[]; parentId?: string; title?: string; preview?: string }[],
): void {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT NOT NULL DEFAULT "[]",
      parent_conversation_id TEXT NOT NULL DEFAULT ""
    );
    CREATE TABLE conversations_fts (conversation_id TEXT, title TEXT, user_body TEXT, agent_body TEXT);
  `);
  const stmt = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?, ?)');
  const fts = db.prepare('INSERT INTO conversations_fts (conversation_id, title, user_body, agent_body) VALUES (?, ?, ?, ?)');
  for (const r of rows) {
    stmt.run(r.id, r.title ?? 'SECRET_TITLE_DO_NOT_READ', r.preview ?? 'SECRET_PREVIEW_DO_NOT_READ', JSON.stringify(r.workspaceUris), r.parentId ?? '');
    fts.run(r.id, 'SECRET_FTS_TITLE', 'SECRET_USER_BODY', 'SECRET_AGENT_BODY');
  }
  db.close();
}

function snapshotDir(dir: string): Record<string, { size: number; mtimeMs: number }> {
  const out: Record<string, { size: number; mtimeMs: number }> = {};
  for (const name of readdirSync(dir).sort()) {
    const st = statSync(join(dir, name));
    out[name] = { size: st.size, mtimeMs: st.mtimeMs };
  }
  return out;
}

describe('Antigravity usage reader', () => {
  it('reads main and subagent conversations, preserves verbatim model names, resolves repos/branches, and never leaks content', async () => {
    const base = makeTempDir('af-agy-happy-');
    const agyDir = join(base, 'agy');
    const convDir = join(agyDir, 'conversations');
    const localRepo = join(base, 'local-only-repo');
    const outDir = join(base, 'out');
    const pricesPath = join(base, 'prices.json');

    mkdirSync(localRepo, { recursive: true });
    execFileSync('git', ['init'], { cwd: localRepo, stdio: 'ignore' });

    writeFileSync(
      pricesPath,
      JSON.stringify({
        asOf: '2026-12-01',
        models: {
          'demo-gemini-a': { input: 2, cacheRead: 0.5, output: 10 },
        },
      }),
      'utf8',
    );

    const t1 = Math.floor(Date.parse('2026-12-15T10:00:00Z') / 1000);
    const t2 = Math.floor(Date.parse('2026-12-15T10:03:00Z') / 1000);
    const t3 = Math.floor(Date.parse('2026-12-15T10:04:00Z') / 1000);

    // Main conversation: git remote + branch + 2 models (one priced, one verbatim unpriced)
    createConvDb(join(convDir, 'conv-main-1.db'), {
      trajBlob: encodeTrajBlob({
        workspaceUri: pathToFileURL(base).href,
        gitUrl: 'https://github.com/acme/demo-app.git',
        branch: 'feat/demo',
      }),
      gens: [
        { idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-gemini-a', usage: { modelEnum: 1532, input: 1000, output: 50, respId: 'r-1', thinking: 20, answer: 30 } }) },
        { idx: 1, data: encodeGenData({ modelEnum: 1532, model: 'demo-gemini-a', usage: { modelEnum: 1532, input: 200, cacheRead: 900, output: 40, respId: 'r-2', thinking: 10, answer: 30 } }) },
        { idx: 2, data: encodeGenData({ modelEnum: 1532, model: 'demo-gemini-b', usage: { modelEnum: 1532, input: 300, output: 25, respId: 'r-3' } }) },
      ],
      steps: [
        { idx: 0, stepType: 14, metadata: encodeStepMeta({ tsSec: t1 }), payload: 'SECRET_STEP_PAYLOAD_USER' },
        { idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t1, respId: 'r-1', usage: { modelEnum: 1532, input: 1000, output: 50, respId: 'r-1' } }), payload: 'SECRET_STEP_PAYLOAD_AGENT' },
        { idx: 2, stepType: 15, metadata: encodeStepMeta({ tsSec: t2, respId: 'r-2', usage: { modelEnum: 1532, input: 200, cacheRead: 900, output: 40, respId: 'r-2' } }) },
        { idx: 3, stepType: 15, metadata: encodeStepMeta({ tsSec: t3, respId: 'r-3', usage: { modelEnum: 1532, input: 300, output: 25, respId: 'r-3' } }) },
      ],
    });

    // Subagent 1: parent in trajectory_metadata_blob field 5
    createConvDb(join(convDir, 'conv-sub-1.db'), {
      trajBlob: encodeTrajBlob({
        workspaceUri: pathToFileURL(base).href,
        gitUrl: 'https://github.com/acme/demo-app.git',
        branch: 'feat/demo',
        parentId: 'conv-main-1',
      }),
      gens: [
        { idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-gemini-a', usage: { modelEnum: 1532, input: 500, cacheRead: 100, output: 60, respId: 'r-sub-1' } }) },
      ],
      steps: [
        { idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t2, respId: 'r-sub-1', usage: { modelEnum: 1532, input: 500, cacheRead: 100, output: 60, respId: 'r-sub-1' } }) },
      ],
    });

    // Subagent 2: local git repo without origin -> local:<root> (inferred), parent in trajectory_metadata_blob
    createConvDb(join(convDir, 'conv-sub-2.db'), {
      trajBlob: encodeTrajBlob({
        workspaceUri: pathToFileURL(localRepo).href,
        parentId: 'conv-main-1',
      }),
      gens: [
        { idx: 0, data: encodeGenData({ modelEnum: 1403, model: 'demo-claude-x', usage: { modelEnum: 1403, input: 400, output: 20, respId: 'r-sub-2' } }) },
      ],
      steps: [
        { idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t2, respId: 'r-sub-2', usage: { modelEnum: 1403, input: 400, output: 20, respId: 'r-sub-2' } }) },
      ],
    });

    // Conversation without folder in trajectory_metadata_blob -> unknown repository
    createConvDb(join(convDir, 'conv-no-folder.db'), {
      trajBlob: Buffer.alloc(0),
      gens: [
        { idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-nofolder', usage: { modelEnum: 1532, input: 50, output: 10, respId: 'r-nf-1' } }) },
      ],
      steps: [
        { idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t3, respId: 'r-nf-1', usage: { modelEnum: 1532, input: 50, output: 10, respId: 'r-nf-1' } }) },
      ],
    });

    // Sentinel summaries DB sitting alongside conversations must never be read or leaked
    createSummariesDb(join(agyDir, 'conversation_summaries.db'), [
      { id: 'conv-main-1', workspaceUris: [pathToFileURL(base).href] },
    ]);

    const res = await generateUsageReport({
      outDir,
      pricesPath,
      claudeDir: join(base, 'no-c'),
      codexSessionsDir: join(base, 'no-s'),
      codexArchivedDir: join(base, 'no-a'),
      antigravityDir: agyDir,
    });

    expect(res.readCounts.filesRead).toBe(4);
    expect(res.readCounts.responsesCounted).toBe(6);
    expect(res.readCounts.unknownFormatFiles).toBe(0);
    expect(res.readCounts.withoutUsage).toBe(0);

    const pricedRow = res.usageRows.find((r) => r.engine === 'antigravity' && r.model === 'demo-gemini-a')!;
    // 1000+200+500 = 1700 in, 900+100 = 1000 cacheRead, 50+40+60 = 150 out, total = 2850
    expect(pricedRow).toMatchObject({
      repo: 'github.com/acme/demo-app',
      repoSource: 'file',
      branch: 'feat/demo',
      responses: 3,
      input: 1700,
      cacheRead: 1000,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      cacheWriteUnknown: 0,
      output: 150,
      total: 2850,
      unpricedTokens: 0,
    });
    expect(pricedRow.listPriceUsd).toBeCloseTo((1700 * 2 + 1000 * 0.5 + 150 * 10) / 1e6, 9);

    // Verbatim unpriced model names stay unpriced
    const unpricedB = res.usageRows.find((r) => r.model === 'demo-gemini-b')!;
    expect(unpricedB).toMatchObject({ engine: 'antigravity', total: 325, unpricedTokens: 325, listPriceUsd: null });

    const localRow = res.usageRows.find((r) => r.model === 'demo-claude-x')!;
    expect(localRow.repo.startsWith('local:')).toBe(true);
    expect(localRow.repoSource).toBe('inferred');

    const noFolderRow = res.usageRows.find((r) => r.model === 'demo-nofolder')!;
    expect(noFolderRow.repo).toBe('unknown repository (missing_cwd)');
    expect(noFolderRow.repoSource).toBe('unknown');

    // Active sessions: 2 main (also in 'all'), 2 overlapping subagents apart from 'all'
    expect(res.activeByDay.find((d) => d.utcDay === '2026-12-15' && d.kind === 'main')).toMatchObject({ sessionsWithResponse: 2, peakConcurrent: 2 });
    expect(res.activeByDay.find((d) => d.utcDay === '2026-12-15' && d.kind === 'all')).toMatchObject({ sessionsWithResponse: 2, peakConcurrent: 2 });
    expect(res.activeByDay.find((d) => d.utcDay === '2026-12-15' && d.kind === 'subagent')).toMatchObject({ sessionsWithResponse: 2, peakConcurrent: 2 });

    // Terminal text & CSVs: undocumented format + agy 1.6.3 note, and zero secret content leaked
    const terminal = formatTerminalReport(res);
    expect(terminal).toMatch(/undocumented/i);
    expect(terminal).toContain('1.6.3');
    expect(terminal).not.toMatch(/Antigravity is not included/i);
    const allOut = terminal
      + readFileSync(join(outDir, 'usage.csv'), 'utf8')
      + readFileSync(join(outDir, 'active-sessions.csv'), 'utf8')
      + readFileSync(join(outDir, 'read-counts.csv'), 'utf8');
    expect(allOut).not.toContain('SECRET_');
  });

  it('leaves source folder untouched (same files and mtimes) for both quiet WAL DBs and live WAL DBs, and reads -wal frames', async () => {
    const base = makeTempDir('af-agy-ro-');
    const agyDir = join(base, 'agy');
    const convDir = join(agyDir, 'conversations');
    const outDir = join(base, 'out');
    const t = Math.floor(Date.parse('2026-12-16T12:00:00Z') / 1000);

    // 1. Quiet WAL-mode DB (closed cleanly -> no -wal/-shm files on disk)
    const quietPath = join(convDir, 'quiet.db');
    createConvDb(quietPath, {
      wal: true,
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/ro.git', branch: 'main' }),
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'q-1' } }) }],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'q-1', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'q-1' } }) }],
    });
    const oldDate = new Date('2026-12-10T00:00:00Z');
    utimesSync(quietPath, oldDate, oldDate);

    // 2. Live open WAL-mode DB (keeps -wal and -shm on disk, uncheckpointed row only in -wal!)
    const livePath = join(convDir, 'live.db');
    const liveDb = createConvDb(livePath, {
      wal: true,
      keepOpen: true,
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/ro.git', branch: 'main' }),
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 250, cacheRead: 50, output: 20, respId: 'l-1' } }) }],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'l-1', usage: { modelEnum: 1532, input: 250, cacheRead: 50, output: 20, respId: 'l-1' } }) }],
    })!;

    try {
      // Backdate live.db itself before --since while live.db-wal stays fresh -> must NOT be skipped!
      utimesSync(livePath, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'));
      const before = snapshotDir(convDir);
      expect(Object.keys(before)).toContain('quiet.db');
      expect(Object.keys(before)).not.toContain('quiet.db-wal');
      expect(Object.keys(before)).toContain('live.db-wal');

      const res = await generateUsageReport({
        since: '2026-12-15',
        until: '2026-12-17',
        outDir,
        claudeDir: join(base, 'no-c'),
        codexSessionsDir: join(base, 'no-s'),
        codexArchivedDir: join(base, 'no-a'),
        antigravityDir: agyDir,
      });

      const after = snapshotDir(convDir);
      expect(after).toEqual(before);

      // quiet.db was skipped by --since (2026-12-10 < 2026-12-14), live.db was read via -wal!
      expect(res.readCounts.filesSkippedBySince).toBe(1);
      expect(res.readCounts.filesRead).toBe(1);
      expect(res.totals).toMatchObject({ responses: 1, input: 250, cacheRead: 50, output: 20, total: 320 });

      // Also read without --since so quiet.db IS opened with ?mode=ro&immutable=1 and leaves folder untouched
      const resAll = await generateUsageReport({
        outDir,
        claudeDir: join(base, 'no-c'),
        codexSessionsDir: join(base, 'no-s'),
        codexArchivedDir: join(base, 'no-a'),
        antigravityDir: agyDir,
      });
      expect(snapshotDir(convDir)).toEqual(before);
      expect(resAll.readCounts.filesRead).toBe(2);
      expect(resAll.totals).toMatchObject({ responses: 2, input: 350, cacheRead: 50, output: 30, total: 430 });
    } finally {
      liveDb.close();
    }
  });

  it('retries once when db/-wal changes during copy and marks incomplete if it changes twice', async () => {
    const base = makeTempDir('af-agy-retry-');
    const livePath = join(base, 'live.db');
    const liveDb = createConvDb(livePath, {
      wal: true,
      keepOpen: true,
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/r.git', branch: 'main' }),
      gens: [],
      steps: [],
    })!;

    try {
      // Changes on attempt 0 only -> succeeds on attempt 1
      let attempts1 = 0;
      const r1 = await readSqliteReadOnly(livePath, (db) => db.prepare('SELECT 1 as ok').get(), {
        onAfterCopy: (attempt) => {
          attempts1++;
          if (attempt === 0) liveDb.exec('INSERT INTO gen_metadata (idx, data, size) VALUES (99, X\'00\', 1);');
        },
      });
      expect(attempts1).toBe(2);
      expect(r1.status).toBe('ok');

      // Changes on both attempt 0 and attempt 1 -> gives incomplete
      let attempts2 = 0;
      const r2 = await readSqliteReadOnly(livePath, (db) => db.prepare('SELECT 1 as ok').get(), {
        onAfterCopy: (attempt) => {
          attempts2++;
          liveDb.exec(`INSERT INTO gen_metadata (idx, data, size) VALUES (${100 + attempt}, X'00', 1);`);
        },
      });
      expect(attempts2).toBe(2);
      expect(r2).toEqual({ status: 'incomplete', kind: 'changed_during_copy' });
    } finally {
      liveDb.close();
    }
  });

  it('counts failed/aborted responses as without usage, compaction steps as not counted, and deduplicates duplicate response ids', async () => {
    const base = makeTempDir('af-agy-normal-edge-');
    const agyDir = join(base, 'agy');
    const convDir = join(agyDir, 'conversations');
    const outDir = join(base, 'out');
    const t = Math.floor(Date.parse('2026-12-16T14:00:00Z') / 1000);

    createConvDb(join(convDir, 'conv-a.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/edge.git', branch: 'main' }),
      gens: [
        { idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 100, cacheRead: 20, output: 15, respId: 'dup-1' } }) },
        // Failed/empty generation: only model enum in 1.4, no tokens, no respId, no model string
        { idx: 1, data: encodeGenData({ modelEnum: 1532, usage: { modelEnum: 1532 } }) },
      ],
      steps: [
        { idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'dup-1', usage: { modelEnum: 1532, input: 100, cacheRead: 20, output: 15, respId: 'dup-1' } }) },
        // Aborted response step (status=8, no usage field 9)
        { idx: 2, stepType: 15, status: 8, metadata: encodeStepMeta({ tsSec: t + 5 }) },
        // Compaction step (step_type=23) without usage -> counted under withoutUsage
        { idx: 3, stepType: 23, status: 8, metadata: encodeStepMeta({ tsSec: t + 7 }) },
        // Two compaction steps (step_type=23) with usage in steps.metadata but no gen_metadata
        { idx: 4, stepType: 23, metadata: encodeStepMeta({ tsSec: t + 10, respId: 'cmp-1', usage: { modelEnum: 1532, input: 500, cacheRead: 50000, output: 400, respId: 'cmp-1' } }) },
        { idx: 5, stepType: 23, metadata: encodeStepMeta({ tsSec: t + 20, respId: 'cmp-2', usage: { modelEnum: 1532, input: 600, cacheRead: 51000, output: 450, respId: 'cmp-2' } }) },
      ],
    });

    // Second DB repeating dup-1 -> counted once
    createConvDb(join(convDir, 'conv-b.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/edge.git', branch: 'main' }),
      gens: [
        { idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 100, cacheRead: 20, output: 15, respId: 'dup-1' } }) },
      ],
      steps: [
        { idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'dup-1', usage: { modelEnum: 1532, input: 100, cacheRead: 20, output: 15, respId: 'dup-1' } }) },
      ],
    });

    const res = await generateUsageReport({
      outDir,
      claudeDir: join(base, 'no-c'),
      codexSessionsDir: join(base, 'no-s'),
      codexArchivedDir: join(base, 'no-a'),
      antigravityDir: agyDir,
    });

    expect(res.readCounts.filesRead).toBe(2);
    expect(res.readCounts.unknownFormatFiles).toBe(0);
    expect(res.readCounts.withoutUsage).toBe(3);
    expect(res.readCounts.notCountedEvents).toBe(2);
    expect(res.readCounts.repeatsDropped).toBe(1);
    expect(res.totals).toMatchObject({ responses: 1, input: 100, cacheRead: 20, output: 15, total: 135 });

    const countsCsv = readFileSync(join(outDir, 'read-counts.csv'), 'utf8');
    expect(countsCsv).toContain('without_usage,3,');
    expect(countsCsv).toContain('not_counted_events,2,');
    expect(countsCsv).toContain('unknown_format_files,0,');
  });

  it('rejects whole files as unknown_format (0 numbers, named in fileIssues) on missing table, bad protobuf, missing field, unmatched id, or token mismatch', async () => {
    const base = makeTempDir('af-agy-unknown-');
    const agyDir = join(base, 'agy');
    const convDir = join(agyDir, 'conversations');
    const outDir = join(base, 'out');
    const t = Math.floor(Date.parse('2026-12-16T15:00:00Z') / 1000);

    // 1. Missing required table
    createConvDb(join(convDir, 'bad-missing-table.db'), { omitTable: 'gen_metadata' });

    // 2. Corrupt protobuf in gen_metadata
    createConvDb(join(convDir, 'bad-protobuf.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [{ idx: 0, data: Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]) }],
      steps: [],
    });

    // 3. Token mismatch between gen_metadata and steps (even with another valid row in same file -> whole file rejected!)
    createConvDb(join(convDir, 'bad-mismatch.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [
        { idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'ok-row' } }) },
        { idx: 1, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 200, output: 20, respId: 'bad-row' } }) },
      ],
      steps: [
        { idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'ok-row', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'ok-row' } }) },
        { idx: 2, stepType: 15, metadata: encodeStepMeta({ tsSec: t + 1, respId: 'bad-row', usage: { modelEnum: 1532, input: 999, output: 20, respId: 'bad-row' } }) },
      ],
    });

    // 4. Unmatched gen_metadata response_id (no matching step timestamp)
    createConvDb(join(convDir, 'bad-unmatched.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'missing-step' } }) }],
      steps: [],
    });

    // 5. Unexpected field 1.4.4 (undocumented cache write)
    createConvDb(join(convDir, 'bad-unexpected-field.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 100, output: 10, cacheWrite: 50, respId: 'cw-1' } }) }],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'cw-1', usage: { modelEnum: 1532, input: 100, output: 10, cacheWrite: 50, respId: 'cw-1' } }) }],
    });

    // 6. Present field with wrong wire type (cacheRead field 5 encoded as string wire type 2)
    const wrongWireUsage = Buffer.concat([pbVarint(2, 100), pbVarint(3, 10), pbStr(5, 'oops'), pbStr(7, 'wt-1')]);
    createConvDb(join(convDir, 'bad-wire-type.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [{ idx: 0, data: pbMsg(1, [pbBytes(4, wrongWireUsage), pbStr(19, 'demo-m')]) }],
      steps: [{ idx: 1, stepType: 15, metadata: Buffer.concat([pbMsg(1, [pbVarint(1, t)]), pbBytes(9, wrongWireUsage)]) }],
    });

    // 7. Present field with unsafe integer (> Number.MAX_SAFE_INTEGER)
    const unsafeUsage = Buffer.concat([pbVarint(2, 100), pbVarint(3, 10), pbVarint(5, BigInt(Number.MAX_SAFE_INTEGER) + 10n), pbStr(7, 'us-1')]);
    createConvDb(join(convDir, 'bad-unsafe-int.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [{ idx: 0, data: pbMsg(1, [pbBytes(4, unsafeUsage), pbStr(19, 'demo-m')]) }],
      steps: [{ idx: 1, stepType: 15, metadata: Buffer.concat([pbMsg(1, [pbVarint(1, t)]), pbBytes(9, unsafeUsage)]) }],
    });

    // 8. Present field repeated twice in usage (two input fields)
    const dupFieldUsage = Buffer.concat([pbVarint(2, 100), pbVarint(2, 100), pbVarint(3, 10), pbStr(7, 'df-1')]);
    createConvDb(join(convDir, 'bad-dup-field.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [{ idx: 0, data: pbMsg(1, [pbBytes(4, dupFieldUsage), pbStr(19, 'demo-m')]) }],
      steps: [{ idx: 1, stepType: 15, metadata: Buffer.concat([pbMsg(1, [pbVarint(1, t)]), pbBytes(9, dupFieldUsage)]) }],
    });

    // 9. Timestamp before 2020
    const ts2019 = Math.floor(Date.UTC(2019, 11, 31) / 1000);
    createConvDb(join(convDir, 'bad-ts-old.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'old-1' } }) }],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: ts2019, respId: 'old-1', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'old-1' } }) }],
    });

    // 10. Timestamp more than 1 day in the future
    const tsFuture = Math.floor((Date.now() + 3 * 86_400_000) / 1000);
    createConvDb(join(convDir, 'bad-ts-future.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'fut-1' } }) }],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: tsFuture, respId: 'fut-1', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'fut-1' } }) }],
    });

    // 11. Second gen_metadata row for an id already matched in the same file
    createConvDb(join(convDir, 'bad-dup-gen-id.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [
        { idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'same-id' } }) },
        { idx: 1, data: encodeGenData({ modelEnum: 1532, model: 'demo-m', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'same-id' } }) },
      ],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'same-id', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'same-id' } }) }],
    });

    // 12. Cache-read field 5 encoded as fixed64 (wire type 1) -> unknown_format, not missing 0
    const fixed64Cache = Buffer.concat([pbVarint(2, 100), pbVarint(3, 10), varint((5 << 3) | 1), Buffer.alloc(8), pbStr(7, 'f64-1')]);
    createConvDb(join(convDir, 'bad-fixed64-cache.db'), {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/x.git' }),
      gens: [{ idx: 0, data: pbMsg(1, [pbBytes(4, fixed64Cache), pbStr(19, 'demo-m')]) }],
      steps: [{ idx: 1, stepType: 15, metadata: Buffer.concat([pbMsg(1, [pbVarint(1, t)]), pbBytes(9, fixed64Cache)]) }],
    });

    const res = await generateUsageReport({
      outDir,
      claudeDir: join(base, 'no-c'),
      codexSessionsDir: join(base, 'no-s'),
      codexArchivedDir: join(base, 'no-a'),
      antigravityDir: agyDir,
    });

    expect(res.readCounts.responsesCounted).toBe(0);
    expect(res.totals.total).toBe(0);
    expect(res.readCounts.unknownFormatFiles).toBe(12);
    const issues = res.readCounts.fileIssues.filter((i) => i.kind === 'unknown_format').map((i) => i.file);
    expect(issues).toHaveLength(12);
    for (const name of [
      'bad-missing-table.db', 'bad-protobuf.db', 'bad-mismatch.db', 'bad-unmatched.db', 'bad-unexpected-field.db',
      'bad-wire-type.db', 'bad-unsafe-int.db', 'bad-dup-field.db', 'bad-ts-old.db', 'bad-ts-future.db', 'bad-dup-gen-id.db', 'bad-fixed64-cache.db',
    ]) {
      expect(issues.some((f) => f.endsWith(name))).toBe(true);
    }
  });

  it('discards direct immutable read and falls back to copy path when a WAL appears during the read, and tolerates temp cleanup failure', async () => {
    const base = makeTempDir('af-agy-wal-appear-');
    const dbPath = join(base, 'quiet.db');
    createConvDb(dbPath, {
      trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/w.git', branch: 'main' }),
      gens: [{ idx: 0, data: Buffer.from([1]) }],
      steps: [],
    });

    let writer: DatabaseSync | undefined;
    try {
      let directHookCalls = 0;
      const res = await readSqliteReadOnly(
        dbPath,
        (db) => (db.prepare('SELECT COUNT(*) as n FROM gen_metadata').get() as { n: number }).n,
        {
          onAfterDirectRead: () => {
            directHookCalls++;
            writer = new DatabaseSync(dbPath);
            writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
            writer.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (1, ?, 1)').run(Buffer.from([2]));
          },
        },
      );
      expect(directHookCalls).toBe(1);
      // Direct read saw 1 row, discarded it because -wal appeared, and copy path read 2 rows from db + -wal
      expect(res).toEqual({ status: 'ok', value: 2 });

      // Cleanup failure: rmSync receives maxRetries/retryDelay, error does not abort read, and folder is reported
      const cleanupErrors: string[] = [];
      let rmOpts: unknown;
      const res2 = await readSqliteReadOnly(
        dbPath,
        (db) => (db.prepare('SELECT COUNT(*) as n FROM gen_metadata').get() as { n: number }).n,
        {
          rm: (p, opts) => {
            rmOpts = opts;
            rmSync(p, { recursive: true, force: true });
            throw new Error('EBUSY');
          },
          onCleanupError: (dir) => cleanupErrors.push(dir),
        },
      );
      expect(res2).toEqual({ status: 'ok', value: 2 });
      expect(rmOpts).toMatchObject({ recursive: true, force: true, maxRetries: expect.any(Number), retryDelay: expect.any(Number) });
      expect(cleanupErrors).toHaveLength(1);
    } finally {
      writer?.close();
    }

    // Stat error on the direct-path first snapshot counts the file as unreadable without throwing
    const quiet2 = join(base, 'quiet2.db');
    createConvDb(quiet2, { trajBlob: encodeTrajBlob({ gitUrl: 'https://github.com/acme/w.git' }), gens: [], steps: [] });
    const resErr = await readSqliteReadOnly(quiet2, () => 1, {
      stat: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
    });
    expect(resErr).toEqual({ status: 'unreadable', kind: 'EACCES' });

    // WAL present in the pre-read snapshot (bWal !== null) rejects the direct path and takes the copy path
    let directRan = 0;
    let walWriter: DatabaseSync | undefined;
    try {
      const resWalBefore = await readSqliteReadOnly(
        quiet2,
        (db) => (db.prepare('SELECT COUNT(*) as n FROM gen_metadata').get() as { n: number }).n,
        {
          onAfterDirectRead: () => { directRan++; },
          stat: (p) => {
            if (!walWriter && String(p).endsWith('-wal')) {
              walWriter = new DatabaseSync(quiet2);
              walWriter.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
              walWriter.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (0, ?, 1)').run(Buffer.from([1]));
            }
            return statSync(p);
          },
        },
      );
      expect(directRan).toBe(0);
      expect(resWalBefore).toEqual({ status: 'ok', value: 1 });
    } finally {
      walWriter?.close();
    }
  });

  it('takes folder, git address, and branch from the same first workspace row that has a folder or address without mixing', async () => {
    const base = makeTempDir('af-agy-ws-nomix-');
    const agyDir = join(base, 'agy');
    const convDir = join(agyDir, 'conversations');
    const localRepo = join(base, 'local-a');
    const outDir = join(base, 'out');
    mkdirSync(localRepo, { recursive: true });
    execFileSync('git', ['init'], { cwd: localRepo, stdio: 'ignore' });
    const t = Math.floor(Date.parse('2026-12-16T16:00:00Z') / 1000);

    // Row 1 has folder only (no gitUrl, no branch); Row 2 has gitUrl + branch -> must NOT mix Row 2's gitUrl or branch!
    const blob1 = Buffer.concat([
      pbMsg(1, [pbStr(1, pathToFileURL(localRepo).href)]),
      pbMsg(1, [pbStr(1, pathToFileURL(base).href), pbMsg(3, [pbStr(2, 'https://github.com/acme/second.git')]), pbStr(4, 'second-branch')]),
    ]);
    createConvDb(join(convDir, 'ws-nomix-1.db'), {
      trajBlob: blob1,
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'm-1', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'nm-1' } }) }],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'nm-1', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'nm-1' } }) }],
    });

    // Row 1 has ONLY branch (no folder, no gitUrl); Row 2 has gitUrl + branch -> must skip Row 1 and use Row 2's branch!
    const blob2 = Buffer.concat([
      pbMsg(1, [pbStr(4, 'orphan-branch')]),
      pbMsg(1, [pbMsg(3, [pbStr(2, 'https://github.com/acme/picked.git')]), pbStr(4, 'main')]),
    ]);
    createConvDb(join(convDir, 'ws-nomix-2.db'), {
      trajBlob: blob2,
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'm-2', usage: { modelEnum: 1532, input: 200, output: 20, respId: 'nm-2' } }) }],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'nm-2', usage: { modelEnum: 1532, input: 200, output: 20, respId: 'nm-2' } }) }],
    });

    // Two workspace entries with DIFFERENT normalised git addresses -> keep first, mark source 'inferred'
    const blob3 = Buffer.concat([
      pbMsg(1, [pbStr(1, pathToFileURL(base).href), pbMsg(3, [pbStr(2, 'https://github.com/acme/first.git')]), pbStr(4, 'main')]),
      pbMsg(1, [pbStr(1, pathToFileURL(base).href), pbMsg(3, [pbStr(2, 'https://github.com/acme/second.git')]), pbStr(4, 'dev')]),
    ]);
    createConvDb(join(convDir, 'ws-multi-diff.db'), {
      trajBlob: blob3,
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'm-diff', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'md-1' } }) }],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'md-1', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'md-1' } }) }],
    });

    // Two workspace entries with the SAME normalised git address (different spelling) -> stays 'file'
    const blob4 = Buffer.concat([
      pbMsg(1, [pbMsg(3, [pbStr(2, 'https://github.com/Acme/Same.git')]), pbStr(4, 'main')]),
      pbMsg(1, [pbMsg(3, [pbStr(2, 'git@github.com:acme/same.git')]), pbStr(4, 'feat/x')]),
    ]);
    createConvDb(join(convDir, 'ws-multi-same.db'), {
      trajBlob: blob4,
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'm-same', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'ms-1' } }) }],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'ms-1', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'ms-1' } }) }],
    });

    // Entry 1 has git URL, Entry 2 is a scratch folder without a git URL -> stays 'file'
    const blob5 = Buffer.concat([
      pbMsg(1, [pbMsg(3, [pbStr(2, 'https://github.com/acme/only.git')]), pbStr(4, 'main')]),
      pbMsg(1, [pbStr(1, pathToFileURL(base).href)]),
    ]);
    createConvDb(join(convDir, 'ws-multi-scratch.db'), {
      trajBlob: blob5,
      gens: [{ idx: 0, data: encodeGenData({ modelEnum: 1532, model: 'm-scratch', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'mx-1' } }) }],
      steps: [{ idx: 1, stepType: 15, metadata: encodeStepMeta({ tsSec: t, respId: 'mx-1', usage: { modelEnum: 1532, input: 100, output: 10, respId: 'mx-1' } }) }],
    });

    const res = await generateUsageReport({
      outDir,
      claudeDir: join(base, 'no-c'),
      codexSessionsDir: join(base, 'no-s'),
      codexArchivedDir: join(base, 'no-a'),
      antigravityDir: agyDir,
    });

    const r1 = res.usageRows.find((r) => r.model === 'm-1')!;
    expect(r1.repo.startsWith('local:')).toBe(true);
    expect(r1.branch).toBe('unknown');

    const r2 = res.usageRows.find((r) => r.model === 'm-2')!;
    expect(r2.repo).toBe('github.com/acme/picked');
    expect(r2.branch).toBe('main');

    expect(res.usageRows.find((r) => r.model === 'm-diff')).toMatchObject({ repo: 'github.com/acme/first', repoSource: 'inferred', branch: 'main' });
    expect(res.usageRows.find((r) => r.model === 'm-same')).toMatchObject({ repo: 'github.com/Acme/Same', repoSource: 'file', branch: 'main' });
    expect(res.usageRows.find((r) => r.model === 'm-scratch')).toMatchObject({ repo: 'github.com/acme/only', repoSource: 'file', branch: 'main' });
  });

  it('does not load node:sqlite when no Antigravity conversation DB files exist', () => {
    const base = makeTempDir('af-agy-lazy-');
    const outDir = join(base, 'out');
    const agyDir = join(base, 'empty-agy');
    const usageUrl = pathToFileURL(join(process.cwd(), 'packages/core/src/usage/index.ts')).href;
    const script = `
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, ctx, next) {
          if (specifier === 'node:sqlite') throw new Error('node:sqlite must not be loaded');
          return next(specifier, ctx);
        },
      });
      const { generateUsageReport } = await import(${JSON.stringify(usageUrl)});
      const res = await generateUsageReport({
        outDir: ${JSON.stringify(outDir)},
        claudeDir: ${JSON.stringify(join(base, 'no-c'))},
        codexSessionsDir: ${JSON.stringify(join(base, 'no-s'))},
        codexArchivedDir: ${JSON.stringify(join(base, 'no-a'))},
        antigravityDir: ${JSON.stringify(agyDir)},
      });
      console.log(JSON.stringify({ filesRead: res.readCounts.filesRead }));
    `;
    const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(JSON.parse(out.trim())).toEqual({ filesRead: 0 });
  });
});
