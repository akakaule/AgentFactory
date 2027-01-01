/**
 * End-to-end default-flow pipeline test (spec/description → implementation).
 *
 * Same two-connection WAL-file layout as e2e.loop.test.ts:
 *   - coreHuman → the human/reviewer side through the real Hono HTTP API
 *   - coreAgent → the worker side via Core ops (what the MCP tools call)
 *
 * Proves the stage machine end-to-end: doc stages submit their deliverable
 * through submit_result fields, clean ai-review verdicts auto-advance doc
 * stages, findings escalate to the human, and the implementation gate stays
 * human-only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync, existsSync } from 'node:fs';
import { openDb, runMigrations, createCore, formatReviewRevision, type DB } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { publishReview } from './helpers/publishReview.js';

const DB_PATH = join(tmpdir(), 'agentfactory_e2e_pipeline_test.db');

function cleanupDbFiles(): void {
  for (const ext of ['', '-wal', '-shm']) {
    const p = DB_PATH + ext;
    if (existsSync(p)) rmSync(p);
  }
}

type App = ReturnType<typeof buildApp>;
const post = (app: App, path: string, body?: unknown) =>
  app.request(path, {
    method: 'POST',
    body: JSON.stringify(body ?? {}),
    headers: { 'content-type': 'application/json' },
  });
const get = (app: App, path: string) => app.request(path);

const review = (findings: unknown[]) =>
  `ai-review/v1 — ${findings.length} findings (claude)\nReviewed.\n\`\`\`json\n${JSON.stringify({ reviewer: 'claude', verdict: findings.length ? 'findings' : 'clean', findings })}\n\`\`\``;
const CLEAN = review([]);
/** A clean verdict bound to the submission it read — the only kind that auto-advances a tracked doc stage. */
const cleanFor = (submissionId: number) => `${CLEAN}\n${formatReviewRevision({ submissionId })}`;
const FINDINGS = review([{ severity: 'warning', title: 'tighten the acceptance criteria', detail: 'AC 2 is not verifiable' }]);

describe('e2e: default flow (spec/description → implementation)', () => {
  let dbHuman: DB;
  let dbAgent: DB;

  beforeEach(() => { cleanupDbFiles(); });
  afterEach(() => {
    try { dbHuman.close(); } catch { /* already closed or never opened */ }
    try { dbAgent.close(); } catch { /* already closed or never opened */ }
    cleanupDbFiles();
  });

  it('walks spec → implementation: doc auto-approve on clean, findings escalate, human owns the final gate', async () => {
    dbHuman = openDb(DB_PATH);
    runMigrations(dbHuman);
    dbAgent = openDb(DB_PATH);
    const coreHuman = createCore(dbHuman);
    const coreAgent = createCore(dbAgent);
    const app = buildApp(coreHuman);

    // ── Stage 1: description ────────────────────────────────────────────────
    // a stage-less create is the default flow: it enters at the spec (description) stage
    const createRes = await post(app, '/api/tasks', {
      title: 'Add /ping endpoint',
      spec: 'Raw idea: we want a health check.',
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { key: string; stage: string };
    expect(created.stage).toBe('description');
    const KEY = created.key;

    await post(app, `/api/tasks/${KEY}/status`, { status: 'queued' });

    const claim1 = coreAgent.claimNextTask();
    expect(claim1).toMatchObject({ key: KEY, stage: 'description', branch: null, branchCreated: false });

    const described = coreAgent.submitResult(KEY, {
      summary: 'feature description written',
      spec: 'GET /ping returns 200 {"ok":true}. Used by the uptime monitor.',
      acceptanceCriteria: '- GET /ping responds 200 with {"ok":true}\n- responds within 100ms',
    });

    // the reviewer posts its CLEAN verdict from its own run
    publishReview(coreAgent, KEY, cleanFor(described.submission!.id));

    // auto-advance: queued at the implementation stage, claimant cleared, agent-actor trail
    const afterDesc = await (await get(app, `/api/tasks/${KEY}`)).json() as {
      status: string; stage: string; claimedBy: string | null; spec: string;
      activity: Array<{ type: string; actor: string; toStatus: string | null; body: string }>;
    };
    expect(afterDesc.status).toBe('queued');
    expect(afterDesc.stage).toBe('implementation');
    expect(afterDesc.claimedBy).toBeNull();
    expect(afterDesc.spec).toContain('GET /ping');
    const advance1 = afterDesc.activity.find((a) => a.type === 'status_change' && a.body.includes('auto-approved'));
    expect(advance1).toBeDefined();
    expect(advance1!.actor).toBe('agent');
    expect(advance1!.body).toContain('description → implementation');

    // ── Stage 2: implementation ─────────────────────────────────────────────
    const claim3 = coreAgent.claimNextTask();
    expect(claim3!.stage).toBe('implementation');
    expect(claim3!.branch).not.toBeNull(); // branch named at the FIRST implementation-stage claim
    expect(claim3!.branchCreated).toBe(true);

    coreAgent.submitResult(KEY, {
      summary: 'endpoint implemented',
      links: [{ kind: 'branch', label: claim3!.branch!, url: 'http://example/branch' }],
    });

    // a FINDINGS review must NOT auto-advance the implementation stage
    await post(app, `/api/tasks/${KEY}/comment`, { body: FINDINGS });
    const afterImplReview = await (await get(app, `/api/tasks/${KEY}`)).json() as { status: string; stage: string };
    expect(afterImplReview.status).toBe('in_review');
    expect(afterImplReview.stage).toBe('implementation');

    // human approves (over the open finding → override is logged by core)
    const approveRes = await post(app, `/api/tasks/${KEY}/approve`, { submissionId: coreAgent.getTask(KEY).submission!.id });
    expect(approveRes.status).toBe(200);
    const approved = await approveRes.json() as { status: string; stage: string };
    expect(approved.status).toBe('done');
    expect(approved.stage).toBe('implementation');

    // queue is empty — the task never duplicated itself across stages
    expect(coreAgent.claimNextTask()).toBeNull();
  });

  it('a clean review typed on the board is advice: a person approves the stage', async () => {
    dbHuman = openDb(DB_PATH);
    runMigrations(dbHuman);
    dbAgent = openDb(DB_PATH);
    const coreAgent = createCore(dbAgent);
    const app = buildApp(createCore(dbHuman));

    const { key } = await (await post(app, '/api/tasks', { title: 'T', spec: 'raw', stage: 'description' })).json() as { key: string };
    await post(app, `/api/tasks/${key}/status`, { status: 'queued' });
    coreAgent.claimNextTask();
    const submissionId = coreAgent.submitResult(key, { summary: 'v1', spec: 'draft', acceptanceCriteria: '- AC' }).submission!.id;

    expect((await post(app, `/api/tasks/${key}/comment`, { body: cleanFor(submissionId) })).status).toBe(201);
    expect(coreAgent.getTask(key)).toMatchObject({ status: 'in_review', stage: 'description', aiReview: { verdict: 'clean' } });

    expect((await post(app, `/api/tasks/${key}/approve`, { submissionId })).status).toBe(200);
    expect(coreAgent.getTask(key)).toMatchObject({ status: 'queued', stage: 'implementation' });
  });

  it('findings on a doc stage escalate: human requests changes, the stage repeats, then advances clean', async () => {
    dbHuman = openDb(DB_PATH);
    runMigrations(dbHuman);
    dbAgent = openDb(DB_PATH);
    const coreHuman = createCore(dbHuman);
    const coreAgent = createCore(dbAgent);
    const app = buildApp(coreHuman);

    const created = await (await post(app, '/api/tasks', { title: 'T', spec: 'raw', stage: 'description' })).json() as { key: string };
    const KEY = created.key;
    await post(app, `/api/tasks/${KEY}/status`, { status: 'queued' });

    coreAgent.claimNextTask();
    coreAgent.submitResult(KEY, { summary: 'v1', spec: 'draft', acceptanceCriteria: '- vague' });

    // findings → stays in_review at the same stage
    await post(app, `/api/tasks/${KEY}/comment`, { body: FINDINGS });
    let detail = await (await get(app, `/api/tasks/${KEY}`)).json() as { status: string; stage: string };
    expect(detail).toMatchObject({ status: 'in_review', stage: 'description' });

    // human curates and requests changes → re-queued at the SAME stage
    await post(app, `/api/tasks/${KEY}/request-changes`, { feedback: 'make AC 2 measurable' });
    detail = await (await get(app, `/api/tasks/${KEY}`)).json() as { status: string; stage: string };
    expect(detail).toMatchObject({ status: 'queued', stage: 'description' });

    // the reclaim sees the feedback, redoes the description
    const reclaim = coreAgent.claimNextTask();
    expect(reclaim!.stage).toBe('description');
    expect(reclaim!.activity.some((a) => a.type === 'feedback' && a.body.includes('measurable'))).toBe(true);

    const v2 = coreAgent.submitResult(KEY, { summary: 'v2', spec: 'tight draft', acceptanceCriteria: '- responds in <100ms' });
    publishReview(coreAgent, KEY, cleanFor(v2.submission!.id));

    detail = await (await get(app, `/api/tasks/${KEY}`)).json() as { status: string; stage: string };
    expect(detail).toMatchObject({ status: 'queued', stage: 'implementation' });
  });
});
