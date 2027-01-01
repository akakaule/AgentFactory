import { describe, it, expect } from 'vitest';
import { featureBranch, intakeRevision, buildFailureComment } from '@agentfactory/core';
import { readFileSync } from 'node:fs';
import { makeClient, textOf } from './harness.js';

// Helper to create a task with non-empty required fields
function makeTaskInput(title: string) {
  return { title, spec: 'some spec', acceptanceCriteria: 'some criteria' };
}

// ---------------------------------------------------------------------------
// list_tasks
// ---------------------------------------------------------------------------
describe('list_tasks', () => {
  it('returns all tasks when no filter applied', async () => {
    const { client, core } = await makeClient();
    const t1 = core.createTask(makeTaskInput('Alpha'));
    const t2 = core.createTask(makeTaskInput('Beta'));

    const res = await client.callTool({ name: 'list_tasks', arguments: {} });
    const tasks = JSON.parse(textOf(res));
    expect(Array.isArray(tasks)).toBe(true);
    expect(tasks.length).toBe(2);
    const keys = tasks.map((t: any) => t.key);
    expect(keys).toContain(t1.key);
    expect(keys).toContain(t2.key);
  });

  it('filters by status', async () => {
    const { client, core } = await makeClient();
    const t1 = core.createTask(makeTaskInput('Alpha'));
    core.createTask(makeTaskInput('Beta'));
    // move t1 to queued
    core.updateStatus(t1.key, 'queued', 'human');

    const res = await client.callTool({ name: 'list_tasks', arguments: { status: 'queued' } });
    const tasks = JSON.parse(textOf(res));
    expect(tasks.length).toBe(1);
    expect(tasks[0].key).toBe(t1.key);
  });

  it('accepts the delivering filter', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Delivering one'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();
    core.submitResult(t.key, { summary: 'done', links: [] });
    core.updateStatus(t.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(t.key).submission!.id }); // in_review → delivering is a human edge

    const res = await client.callTool({ name: 'list_tasks', arguments: { status: 'delivering' } });
    expect(res.isError).toBeFalsy();
    const tasks = JSON.parse(textOf(res));
    expect(tasks.map((t: any) => t.key)).toEqual([t.key]);
  });

  it('lists archived tasks only when archived is true', async () => {
    const { client, core } = await makeClient();
    const active = core.createTask(makeTaskInput('Active'));
    const archived = core.createTask(makeTaskInput('Archived'));
    core.updateStatus(archived.key, 'cancelled', 'human');
    core.archiveTask(archived.key);

    const keysOf = async (args: Record<string, unknown>) =>
      (JSON.parse(textOf(await client.callTool({ name: 'list_tasks', arguments: args }))) as { key: string }[]).map((t) => t.key);
    expect(await keysOf({})).toEqual([active.key]);
    expect(await keysOf({ archived: false })).toEqual([active.key]);
    expect(await keysOf({ archived: true })).toEqual([archived.key]);
    expect(await keysOf({ archived: true, status: 'cancelled' })).toEqual([archived.key]);
  });
});

// ---------------------------------------------------------------------------
// report_progress
// ---------------------------------------------------------------------------
describe('report_progress', () => {
  it('claim starts a live session and report_progress records a milestone + tokens', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Live one'));
    core.updateStatus(t.key, 'queued', 'human');

    // claiming via MCP starts a live agent session
    await client.callTool({ name: 'get_next_task', arguments: {} });
    expect(core.listLiveAgents().map((a: any) => a.key)).toContain(t.key);

    const res = await client.callTool({ name: 'report_progress', arguments: { key: t.key, message: 'running build', tokensIn: 1200 } });
    expect(textOf(res)).toContain('ok');
    const live = core.listLiveAgents().find((a: any) => a.key === t.key);
    expect(live.phase).toBe('running build');
    expect(live.tokensIn).toBe(1200);

    // submit ends the session (core op — no git guardrail, that is the MCP submit tool's job)
    core.submitResult(t.key, { summary: 'done' });
    expect(core.listLiveAgents().find((a: any) => a.key === t.key)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// get_next_task
// ---------------------------------------------------------------------------
describe('get_next_task', () => {
  it('claims the first queued task and returns it', async () => {
    const { client, core } = await makeClient();
    const t1 = core.createTask(makeTaskInput('First'));
    const t2 = core.createTask(makeTaskInput('Second'));
    core.updateStatus(t1.key, 'queued', 'human');
    core.updateStatus(t2.key, 'queued', 'human');

    const res = await client.callTool({ name: 'get_next_task', arguments: {} });
    const text = textOf(res);
    expect(text).toContain(t1.key);
    // task is now in_progress
    expect(core.getTask(t1.key).status).toBe('in_progress');
  });

  it('returns task:null (not isError) when queue is empty', async () => {
    const { client } = await makeClient();
    const res = await client.callTool({ name: 'get_next_task', arguments: {} });
    expect(res.isError).toBeFalsy();
    const payload = JSON.parse(textOf(res));
    expect(payload.task).toBeNull();
    expect(payload.message).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// get_next_task — claim-time protocol payload
// ---------------------------------------------------------------------------
describe('claim protocol payload', () => {
  it('a placeholder-criteria implementation task gets defineCriteria instead of a claim on the placeholder', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask({ title: 'Fix typo', spec: 'teh → the', stage: 'description' });
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], skipSpec: true });
    core.updateStatus(t.key, 'queued', 'human');
    // what Task Intelligence's skip leaves behind: implementation stage, placeholder criteria
    core.recordIntakeAssessment(t.key, {
      schema: 'intake/v1', status: 'assessed', taskKey: t.key, sourceRevision: intakeRevision(core.getTask(t.key)), attemptId: null, stage: 'description',
      questionSet: 'intake-questions/v1', provider: { name: 'fixture', model: 'fixture-v1' }, usage: { inputTokens: null, outputTokens: null },
      assessedAt: '2026-10-25T00:00:00.000Z', latencyMs: 1,
      decisions: {
        readiness: { probability: 0.95, parts: { outcomeClear: 0.95, scopeBounded: 0.95 } },
        complexity: { value: 'trivial', probabilities: { trivial: 0.8, small: 0.15, medium: 0.03, large: 0.01, architectural: 0.01 }, confidence: null },
        risk: { value: 'low', probabilities: { low: 0.9, medium: 0.08, high: 0.01, critical: 0.01 }, confidence: null },
      },
    });
    expect(core.getTask(t.key).stage).toBe('implementation');

    const payload = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    expect(payload.protocol.setup.join('\n')).toMatch(/skipped the spec stage/);
    expect(payload.protocol.finish.at(-1)).not.toMatch(/Ids: AC1/);
  });

  it('first claim returns a protocol block with the server-named branch and create-form setup', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Barcode scanner intake form'));
    core.updateStatus(t.key, 'queued', 'human');

    const payload = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    const branch = featureBranch(t.key, 'Barcode scanner intake form');

    // task detail still sits at the top level (back-compat) and now carries `branch`
    expect(payload.key).toBe(t.key);
    expect(payload.branch).toBe(branch);
    // the create-vs-reuse signal must NOT leak into the serialized task payload
    expect(payload.branchCreated).toBeUndefined();

    expect(payload.protocol).toBeTruthy();
    expect(payload.protocol.version).toBe(13);
    expect(payload.protocol.stage).toBe('implementation');
    expect(payload.protocol.branch).toBe(branch);
    expect(payload.protocol.worktree).toMatch(new RegExp(`[\\\\/]\\.worktrees[\\\\/]${t.key}$`));
    // first claim → create with -b
    expect(payload.protocol.setup.join('\n')).toMatch(new RegExp(`git worktree add .*-b ${branch.replace(/\//g, '\\/')}`));
    expect(payload.protocol.finish.join('\n')).toMatch(new RegExp(`git push -u origin ${branch.replace(/\//g, '\\/')}`));
    expect(payload.protocol.finish.join('\n')).toMatch(/git worktree remove/);
  });

  it('reclaim returns the SAME branch with the reuse-first setup (create-fallback recovers a stranded branch)', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Original title'));
    core.updateStatus(t.key, 'queued', 'human');

    const first = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    const branch = first.protocol.branch;
    expect(first.protocol.setup.join('\n')).toMatch(/-b /); // create form

    // human round-trip back to queued
    core.submitResult(t.key, { summary: 'done' });
    core.reviewRequestChanges(t.key, { feedback: 'again' });

    const second = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    const setup = second.protocol.setup.join('\n');
    expect(second.protocol.branch).toBe(branch);              // stable
    // idempotent reuse-first form: reuse the existing branch, with a create-fallback so a reclaim
    // recovers (not strands) if the prior claim died before its `-b` ever created the branch.
    expect(setup).toContain(' || git worktree add ');
    expect(setup.indexOf(' -b ')).toBeGreaterThan(setup.indexOf('||')); // -b only in the fallback, after the reuse attempt
    expect(setup).toContain(branch);
  });

  it('empty queue still returns task:null with no protocol', async () => {
    const { client } = await makeClient();
    const payload = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    expect(payload.task).toBeNull();
    expect(payload.protocol).toBeUndefined();
  });

  it('a description-stage claim gets a doc protocol: stage discriminator, no git setup, no branch', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask({ title: 'Pipeline task', spec: 'raw idea', stage: 'description' });
    core.updateStatus(t.key, 'queued', 'human');

    const payload = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    expect(payload.stage).toBe('description');
    expect(payload.branch).toBeNull(); // named at the first implementation-stage claim
    expect(payload.protocol.stage).toBe('description');
    expect(payload.protocol.setup).toEqual([]);
    expect(payload.protocol.branch).toBeUndefined();
    expect(payload.protocol.finish.join('\n')).toContain('submit_result');
  });

  it('a spec-stage claim keeps acceptance criteria the task already has, and defines them otherwise', async () => {
    const { client, core } = await makeClient();
    const defined = core.createTask({ title: 'With criteria', spec: 'Guard the audit route', acceptanceCriteria: '1. AC1 — a forged auditor is ignored', stage: 'description' });
    core.updateStatus(defined.key, 'queued', 'human');
    const first = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    expect(first.key).toBe(defined.key);
    expect(first.protocol.finish.join('\n')).toMatch(/already has acceptance criteria/i);

    const { client: other, core: core2 } = await makeClient();
    const open = core2.createTask({ title: 'Just an intent', spec: 'Guard the audit route', stage: 'description' });
    core2.updateStatus(open.key, 'queued', 'human');
    const second = JSON.parse(textOf(await other.callTool({ name: 'get_next_task', arguments: {} })));
    expect(second.key).toBe(open.key);
    expect(second.protocol.finish.join('\n')).not.toMatch(/already has acceptance criteria/i);
  });
});

// ---------------------------------------------------------------------------
// get_task
// ---------------------------------------------------------------------------
describe('get_task', () => {
  it('returns full detail for a known task', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask({ title: 'My task', spec: 'do it', acceptanceCriteria: 'done done' });
    const res = await client.callTool({ name: 'get_task', arguments: { key: t.key } });
    const text = textOf(res);
    expect(text).toContain(t.key);
    // detail includes activity array
    const detail = JSON.parse(text);
    expect(Array.isArray(detail.activity)).toBe(true);
  });

  it('returns isError for unknown key', async () => {
    const { client } = await makeClient();
    const res = await client.callTool({ name: 'get_task', arguments: { key: 'AF-999' } });
    expect(res.isError).toBe(true);
    expect(textOf(res).toLowerCase()).toContain('not found');
  });
});

// ---------------------------------------------------------------------------
// ai-review/v1 strip — uncurated findings must not reach the implementing agent
// ---------------------------------------------------------------------------
describe('ai-review activity strip', () => {
  it('hides v2 consensus discussion even when its payload is malformed', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Consensus discussion'));
    core.addComment(t.key, { actor: 'agent', body: 'ai-review/v2\n{ malformed discussion' });
    const detail = JSON.parse(textOf(await client.callTool({ name: 'get_task', arguments: { key: t.key } })));
    expect(detail.activity.some((a: { body: string }) => a.body.includes('ai-review/v2'))).toBe(false);
  });
  const REVIEW = 'ai-review/v1 — 1 finding (codex)\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"title":"Unbounded loop"}]}\n```';

  type Core = Awaited<ReturnType<typeof makeClient>>['core'];
  function reviewedTask(core: Core) {
    const t = core.createTask(makeTaskInput('Reviewed'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();
    core.submitResult(t.key, { summary: 'done', links: [] });
    const review = core.reserveExecution(t.key, { operation: 'reviewer:implementation', maxAttempts: 2, owner: 'reviewer-1', startImmediately: true });
    core.addComment(t.key, { actor: 'agent', body: REVIEW, executionId: review!.id });
    core.addComment(t.key, { actor: 'human', body: 'a plain human note' });
    return t;
  }

  it('a review sent through add_comment approves nothing, whatever run the session has', async () => {
    for (const session of ['worker', 'none', 'review'] as const) {
      let executionId: string | undefined;
      const { client, core } = await makeClient({ executionContext: { get: () => executionId, set: () => {} } as never });
      const t = core.createTask({ title: 'Spec', spec: 'S', stage: 'description' });
      core.updateStatus(t.key, 'queued', 'human');
      const run = core.claimNextTask()!.executionId!;
      const sub = core.submitResult(t.key, { summary: 'd', spec: 'S', acceptanceCriteria: '- AC', executionId: run }).submission!;
      if (session === 'worker') executionId = run;
      if (session === 'review') executionId = core.reserveExecution(t.key, { operation: 'reviewer:description', maxAttempts: 2, startImmediately: true })!.id;
      const res = await client.callTool({ name: 'add_comment', arguments: { key: t.key, body: `ai-review/v1 - clean (codex)\n\`\`\`json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n\`\`\`\nreview-revision/v1 submission=#${sub.id}` } });
      expect(Boolean(res.isError), textOf(res)).toBe(session === 'worker');
      expect(core.getTask(t.key)).toMatchObject({ status: 'in_review', stage: 'description' });
    }
  });

  it('get_task hides ai-review/v1 comments but keeps plain comments', async () => {
    const { client, core } = await makeClient();
    const t = reviewedTask(core);

    const detail = JSON.parse(textOf(await client.callTool({ name: 'get_task', arguments: { key: t.key } })));
    const bodies = detail.activity.map((a: any) => a.body);
    expect(bodies).toContain('a plain human note');
    expect(detail.activity.some((a: any) => a.type === 'comment' && a.body.startsWith('ai-review/v1'))).toBe(false);
  });

  it('get_task nulls the derived aiReview summary — the findings must not ride the detail either', async () => {
    const { client, core } = await makeClient();
    const t = reviewedTask(core);

    expect(core.getTask(t.key).aiReview?.verdict).toBe('findings'); // board sees it
    const detail = JSON.parse(textOf(await client.callTool({ name: 'get_task', arguments: { key: t.key } })));
    expect(detail.aiReview).toBeNull(); // agent does not
  });

  it('get_next_task nulls aiReview on reclaim', async () => {
    const { client, core } = await makeClient();
    const t = reviewedTask(core);
    core.reviewRequestChanges(t.key, { feedback: 'fix the loop' });

    const payload = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    expect(payload.key).toBe(t.key);
    expect(payload.aiReview).toBeNull();
    expect(payload.reviewBrief).toBeNull();
  });

  it('get_task, list_tasks, submit_result and update_status never carry the review brief or the review comments', async () => {
    const { client, core } = await makeClient();
    const t = reviewedTask(core);
    expect(core.getTask(t.key).reviewBrief?.issues.map((i) => i.title)).toEqual(['Unbounded loop']); // board sees it
    const reviewComment = (a: { type: string; body: string }) => a.type === 'comment' && a.body.startsWith('ai-review/');

    const detail = JSON.parse(textOf(await client.callTool({ name: 'get_task', arguments: { key: t.key } })));
    expect([detail.aiReview, detail.reviewBrief]).toEqual([null, null]);
    // list_tasks keeps the verdict and count, never a finding: an MCP reviewer (/review-task) uses it
    // to tell which in-review tasks still need a review
    const listed = JSON.parse(textOf(await client.callTool({ name: 'list_tasks', arguments: {} })));
    expect(listed.map((x: any) => [x.aiReview, x.reviewBrief])).toEqual([[{ verdict: 'findings', findings: 1, reviewer: 'codex', items: [], binding: 'legacy' }, null]]);
    expect(JSON.stringify(listed)).not.toContain('Unbounded loop');

    // a second round: the agent's own submit and status responses carry the full detail
    core.reviewRequestChanges(t.key, { feedback: 'fix the loop' });
    core.claimNextTask();
    const submitted = JSON.parse(textOf(await client.callTool({ name: 'submit_result', arguments: { key: t.key, summary: 'fixed' } })));
    expect(submitted.status).toBe('in_review');
    expect([submitted.aiReview, submitted.reviewBrief]).toEqual([null, null]);
    expect(submitted.activity.some(reviewComment)).toBe(false);

    core.reviewRequestChanges(t.key, { feedback: 'again' });
    core.claimNextTask();
    const blocked = JSON.parse(textOf(await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'blocked', note: 'stuck' } })));
    expect([blocked.aiReview, blocked.reviewBrief]).toEqual([null, null]);
    expect(blocked.activity.some(reviewComment)).toBe(false);
  });

  it('get_task also hides the delivering-feedback markers (pr-feedback/v1, feedback-eval/v1)', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Delivered'));
    core.addComment(t.key, { actor: 'human', body: 'pr-feedback/v1 — from sam\n```json\n{"feedback":"rename X"}\n```' });
    core.addComment(t.key, { actor: 'agent', body: 'feedback-eval/v1 - warranted\n```json\n{"disposition":"warranted","reasoning":"real","suggestedChange":"do it"}\n```' });
    core.addComment(t.key, { actor: 'human', body: 'a plain note' });

    const detail = JSON.parse(textOf(await client.callTool({ name: 'get_task', arguments: { key: t.key } })));
    expect(detail.activity.map((a: any) => a.body)).toContain('a plain note');
    expect(detail.activity.some((a: any) => a.type === 'comment' && (a.body.startsWith('pr-feedback/v1') || a.body.startsWith('feedback-eval/v1')))).toBe(false);
  });

  it('get_next_task strips ai-review on reclaim but the curated feedback rides through', async () => {
    const { client, core } = await makeClient();
    const t = reviewedTask(core);
    // human curates feedback and sends it back → task re-queues
    core.reviewRequestChanges(t.key, { feedback: '[reviewer-codex] Unbounded loop\n\n[human] also add a test' });

    const payload = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    expect(payload.key).toBe(t.key);
    expect(payload.activity.some((a: any) => a.type === 'comment' && a.body.startsWith('ai-review/v1'))).toBe(false);
    const feedback = payload.activity.find((a: any) => a.type === 'feedback');
    expect(feedback).toBeTruthy();
    expect(feedback.body).toContain('[reviewer-codex]');
    expect(feedback.body).toContain('[human]');
  });

  it('never leaks before/after change-text/v1 to working agents via get_task, list_tasks, or get_next_task', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Secret change text'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();
    const head = 'a'.repeat(40);
    const sub = core.submitResult(t.key, { summary: 'done', revision: { headSha: head, baseSha: 'b'.repeat(40), source: 'origin' }, links: [] }).submission!;
    const review = core.reserveExecution(t.key, { operation: 'reviewer:implementation', maxAttempts: 2, owner: 'reviewer-1', startImmediately: true });
    core.addComment(t.key, {
      actor: 'agent',
      executionId: review!.id,
      body: `ai-review/v1 - clean (codex)\n\`\`\`json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n\`\`\`\n\nchange-text/v1 {"before":"SECRET_BEFORE_TEXT","after":"SECRET_AFTER_TEXT"}\nreview-revision/v1 submission=#${sub.id} head=${head}`,
    });

    const got = textOf(await client.callTool({ name: 'get_task', arguments: { key: t.key } }));
    const listed = textOf(await client.callTool({ name: 'list_tasks', arguments: {} }));
    core.reviewRequestChanges(t.key, { feedback: 'please adjust' });
    const reclaimed = textOf(await client.callTool({ name: 'get_next_task', arguments: {} }));
    for (const raw of [got, listed, reclaimed]) {
      expect(raw).not.toContain('change-text/v1');
      expect(raw).not.toContain('SECRET_BEFORE_TEXT');
      expect(raw).not.toContain('SECRET_AFTER_TEXT');
      expect(raw).not.toContain('changeText');
    }
  });
});

// ---------------------------------------------------------------------------
// add_comment
// ---------------------------------------------------------------------------
describe('add_comment', () => {
  it('appends a comment with actor=agent', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));

    const res = await client.callTool({ name: 'add_comment', arguments: { key: t.key, body: 'Hello from agent' } });

    // result shape: not an error, and the returned text is the created activity
    expect(res.isError).toBeFalsy();
    const activity = JSON.parse(textOf(res));
    expect(activity.body).toBe('Hello from agent');

    const detail = core.getTask(t.key);
    const comment = detail.activity.find(
      (a: any) => a.type === 'comment' && a.actor === 'agent' && a.body === 'Hello from agent',
    );
    expect(comment).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// spec image attachments — handed over as MCP image content blocks
// ---------------------------------------------------------------------------
describe('attachment hand-over', () => {
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6]);
  const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64');

  it('get_task carries one image block per attachment, bytes intact', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task with screenshot'));
    core.addAttachment(t.key, { filename: 'shot.png', mime: 'image/png', dataBase64: PNG_B64 });

    const res = await client.callTool({ name: 'get_task', arguments: { key: t.key } });
    expect(res.isError).toBeFalsy();
    const content = res.content as Array<{ type: string; data?: string; mimeType?: string }>;
    expect(content[0]!.type).toBe('text');
    expect(content[1]).toMatchObject({ type: 'image', mimeType: 'image/png', data: PNG_B64 });
  });

  it('get_next_task hands the claimed task its images', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Claim me'));
    core.addAttachment(t.key, { filename: 'shot.png', mime: 'image/png', dataBase64: PNG_B64 });
    core.updateStatus(t.key, 'queued', 'human');

    const res = await client.callTool({ name: 'get_next_task', arguments: {} });
    const content = res.content as Array<{ type: string; mimeType?: string }>;
    expect(content.some((c) => c.type === 'image' && c.mimeType === 'image/png')).toBe(true);
  });

  it('tasks without attachments are unchanged (single text block)', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Plain task'));
    const res = await client.callTool({ name: 'get_task', arguments: { key: t.key } });
    expect((res.content as unknown[]).length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// submit_result
// ---------------------------------------------------------------------------
describe('submit_result', () => {
  it('moves an in_progress task to in_review and persists links', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask(); // moves to in_progress

    const link = { kind: 'pr' as const, label: 'My PR', url: 'https://github.com/org/repo/pull/1' };
    const res = await client.callTool({
      name: 'submit_result',
      arguments: { key: t.key, summary: 'Done!', links: [link] },
    });
    expect(res.isError).toBeFalsy();

    const detail = core.getTask(t.key);
    expect(detail.status).toBe('in_review');
    expect(JSON.stringify(detail)).toContain(link.url);
  });

  it('records optional usage metrics alongside the result', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();

    const res = await client.callTool({
      name: 'submit_result',
      arguments: {
        key: t.key, summary: 'Done!', links: [],
        metrics: { model: 'claude-fable-5', tokensIn: 41000, tokensOut: 9000, costUsd: 0.92 },
      },
    });
    expect(res.isError).toBeFalsy();

    const detail = core.getTask(t.key);
    expect(detail.status).toBe('in_review');
    expect(detail.metrics).toMatchObject({ model: 'claude-fable-5', tokensIn: 41000, tokensOut: 9000, costUsd: 0.92 });
  });

  it('a protocol v9 worker reporting its own verification outcome is still accepted', async () => {
    const { client, core } = await makeClient();
    core.updateWorkspace('default', { verifyCommand: 'npm test' });
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();

    const res = await client.callTool({
      name: 'submit_result',
      arguments: { key: t.key, summary: 'Done!', links: [], verification: 'all green' },
    });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(textOf(res)).status).toBe('in_review');
  });

  it('submitting without metrics leaves the task unreported (null, not zero)', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();

    const res = await client.callTool({
      name: 'submit_result',
      arguments: { key: t.key, summary: 'Done!', links: [] },
    });
    expect(res.isError).toBeFalsy();
    expect(core.getTask(t.key).metrics).toMatchObject({ tokensIn: null, tokensOut: null, costUsd: null, model: null });
  });

  it('the claim lists the criterion ids and the submit takes one claim per criterion', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask({ title: 'Claims', spec: 's', acceptanceCriteria: '1. Race — one claim wins\n2. Logs — one line' });
    core.updateStatus(t.key, 'queued', 'human');
    const claimed = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    expect(claimed.protocol.finish.join('\n')).toContain('Ids: AC1 Race, AC2 Logs.');

    const wrong = await client.callTool({ name: 'submit_result', arguments: { key: t.key, summary: 'done', criteria: [{ id: 'AC3', claim: 'x' }] } });
    expect(wrong.isError).toBe(true);
    expect(textOf(wrong)).toContain('unknown criterion AC3; this task has AC1–AC2');

    const ok = await client.callTool({ name: 'submit_result', arguments: { key: t.key, summary: 'done', criteria: [{ id: 'AC1', claim: 'race.test.ts proves it.' }] } });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(textOf(ok)).criteriaClaims).toEqual([{ id: 'AC1', claim: 'race.test.ts proves it.' }]); // the agent's own data stays
    expect(core.getTask(t.key).criteriaClaims).toEqual([{ id: 'AC1', claim: 'race.test.ts proves it.' }]);
  });

  it('returns isError when submitting result on a backlog task', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Backlog task'));

    const res = await client.callTool({
      name: 'submit_result',
      arguments: { key: t.key, summary: 'premature', links: [] },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res).toLowerCase()).toContain('invalid transition');
  });

  it('description stage accepts { spec, acceptanceCriteria } and persists them', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask({ title: 'T', spec: 'raw', stage: 'description' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();

    const res = await client.callTool({
      name: 'submit_result',
      arguments: { key: t.key, summary: 'described', spec: 'polished spec', acceptanceCriteria: '- works' },
    });
    expect(res.isError).toBeFalsy();

    const detail = core.getTask(t.key);
    expect(detail.status).toBe('in_review');
    expect(detail.spec).toBe('polished spec');
    expect(detail.acceptanceCriteria).toBe('- works');
  });

  it('plan stage accepts { plan }; a wrong-shape payload fails with a stage-naming error', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask({ title: 'T', spec: 's', acceptanceCriteria: 'a', stage: 'plan' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();

    const wrong = await client.callTool({
      name: 'submit_result',
      arguments: { key: t.key, summary: 'planned', spec: 'not allowed here' },
    });
    expect(wrong.isError).toBe(true);
    expect(textOf(wrong)).toContain('plan stage');
    expect(core.getTask(t.key).status).toBe('in_progress');

    const ok = await client.callTool({
      name: 'submit_result',
      arguments: { key: t.key, summary: 'planned', plan: '1. change x\n2. test y' },
    });
    expect(ok.isError).toBeFalsy();
    expect(core.getTask(t.key).plan).toBe('1. change x\n2. test y');
  });
});

// ---------------------------------------------------------------------------
// update_status
// ---------------------------------------------------------------------------
describe('update_status', () => {
  it('queues a backlog task when given a reason, attributed to the agent', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Follow-up'));

    const res = await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'queued', note: 'the operator asked to start it' } });
    expect(res.isError).toBeFalsy();
    const task = core.getTask(t.key);
    expect(task.status).toBe('queued');
    expect(task.activity.find((a) => a.toStatus === 'queued')).toMatchObject({ actor: 'agent', body: 'the operator asked to start it' });
  });

  it('refuses to queue a backlog task without a reason', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Follow-up'));

    const res = await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'queued' } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('must give a reason');
    expect(core.getTask(t.key).status).toBe('backlog');
  });

  it('refuses moving a queued task back to backlog', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Queued'));
    core.updateStatus(t.key, 'queued', 'human');

    const res = await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'backlog' } });
    expect(res.isError).toBe(true);
    expect(core.getTask(t.key).status).toBe('queued');
  });

  it('moves in_progress task to blocked', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask(); // in_progress

    const res = await client.callTool({
      name: 'update_status',
      arguments: { key: t.key, status: 'blocked' },
    });
    expect(res.isError).toBeFalsy();
    expect(core.getTask(t.key).status).toBe('blocked');
  });

  it('persists the agent note as the block reason on the status_change', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask(); // in_progress

    await client.callTool({
      name: 'update_status',
      arguments: { key: t.key, status: 'blocked', note: 'needs a DB password' },
    });

    const blocked = core.getTask(t.key).activity.find((a) => a.type === 'status_change' && a.toStatus === 'blocked');
    expect(blocked!.body).toBe('needs a DB password');
  });

  it('v11: a decision rides the block note and surfaces as the task block', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask(); // in_progress
    const decision = { question: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', detail: 'slower' }], recommended: 'a' };

    const res = await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'blocked', note: 'spec is ambiguous', decision } });

    expect(res.isError).toBeFalsy();
    const task = core.getTask(t.key);
    expect(task.block?.reason).toBe('spec is ambiguous');
    expect(task.block?.decision).toEqual(decision);
  });

  it('a closing decision option is described and stored', async () => {
    const { client, core } = await makeClient();
    const tool = (await client.listTools()).tools.find((t) => t.name === 'update_status')!;
    const desc = (tool.inputSchema.properties as Record<string, { description?: string }>).decision!.description!;
    expect(desc).toContain('closes?');
    expect(desc).toContain('closes: true');
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask(); // in_progress
    const decision = { question: 'Close it?', options: [{ id: 'close', label: 'Close', closes: true }, { id: 'b', label: 'B' }], recommended: 'close' };
    const res = await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'blocked', note: 'already delivered', decision } });
    expect(res.isError).toBeFalsy();
    expect(core.getTask(t.key).block?.decision).toEqual(decision);
  });

  it('v11: refuses a decision on any move but blocked, and an invalid decision', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask(); // in_progress
    const decision = { question: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] };

    const wrongStatus = await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'in_progress', decision } });
    expect(wrongStatus.isError).toBe(true);
    const oneOption = await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'blocked', decision: { ...decision, options: [decision.options[0]] } } });
    expect(oneOption.isError).toBe(true);
    expect(core.getTask(t.key).status).toBe('in_progress');
  });

  it('returns isError when agent tries in_review -> done', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask(); // in_progress
    core.submitResult(t.key, { summary: 'done', links: [] }); // in_review

    const res = await client.callTool({
      name: 'update_status',
      arguments: { key: t.key, status: 'done' },
    });
    expect(res.isError).toBe(true);
  });

  it('rejects a task currently in delivering — the watcher owns it', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();
    core.submitResult(t.key, { summary: 'done', links: [] });
    core.updateStatus(t.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(t.key).submission!.id }); // watcher-owned state

    const res = await client.callTool({
      name: 'update_status',
      arguments: { key: t.key, status: 'queued' },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res).toLowerCase()).toContain('delivery verification');
    // untouched — the guard fires before any transition
    expect(core.getTask(t.key).status).toBe('delivering');
  });

  it('rejects delivering as a target status (excluded from the agent input schema)', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();
    core.submitResult(t.key, { summary: 'done', links: [] }); // in_review

    let caught: unknown;
    let res: any;
    try {
      res = await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'delivering' } });
    } catch (err) {
      caught = err;
    }
    // input-schema violation surfaces as isError:true (or a throw on stricter SDKs)
    if (caught !== undefined) expect(caught).toBeTruthy();
    else expect(res.isError).toBe(true);
    // the task never entered delivery
    expect(core.getTask(t.key).status).toBe('in_review');
  });

  it('tells a worker its task was cancelled instead of moving it', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();
    core.updateStatus(t.key, 'cancelled', 'human');

    const res = await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'blocked', note: 'stuck' } });
    expect(res.isError).toBe(true);
    expect(textOf(res).toLowerCase()).toContain('was cancelled');
    expect(core.getTask(t.key).status).toBe('cancelled');
  });

  it('rejects cancelled as a target status (excluded from the agent input schema)', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();

    let caught: unknown;
    let res: any;
    try {
      res = await client.callTool({ name: 'update_status', arguments: { key: t.key, status: 'cancelled' } });
    } catch (err) {
      caught = err;
    }
    if (caught !== undefined) expect(caught).toBeTruthy();
    else expect(res.isError).toBe(true);
    expect(core.getTask(t.key).status).toBe('in_progress');
  });

  it('lists cancelled tasks by status', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'cancelled', 'human');
    const res = await client.callTool({ name: 'list_tasks', arguments: { status: 'cancelled' } });
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain(t.key);
  });
});

// ---------------------------------------------------------------------------
// workspace scoping
// ---------------------------------------------------------------------------
describe('workspace scoping', () => {
  type Core = Awaited<ReturnType<typeof makeClient>>['core'];
  function seedTwoWorkspaces(core: Core) {
    core.createWorkspace({ name: 'a', repoPath: '/repo-a' });
    core.createWorkspace({ name: 'b', repoPath: '/repo-b' });
    const a1 = core.createTask({ ...makeTaskInput('A1'), workspace: 'a' });
    const b1 = core.createTask({ ...makeTaskInput('B1'), workspace: 'b' });
    core.updateStatus(a1.key, 'queued', 'human');
    core.updateStatus(b1.key, 'queued', 'human');
    return { a1, b1 };
  }

  it('get_next_task with a workspace param claims only from that workspace; payload carries workspace + repoPath', async () => {
    const { client, core } = await makeClient();
    const { b1 } = seedTwoWorkspaces(core);

    const res = await client.callTool({ name: 'get_next_task', arguments: { workspace: 'b' } });
    expect(res.isError).toBeFalsy();
    const payload = JSON.parse(textOf(res));
    expect(payload.key).toBe(b1.key);
    expect(payload.workspace).toBe('b');
    expect(payload.repoPath).toBe('/repo-b');

    // nothing queued in 'b' anymore — a1 must not leak across
    const empty = await client.callTool({ name: 'get_next_task', arguments: { workspace: 'b' } });
    expect(JSON.parse(textOf(empty)).task).toBeNull();
  });

  it('AGENTFACTORY_WORKSPACE pin applies when the param is omitted', async () => {
    const { client, core } = await makeClient({ defaultWorkspace: 'b' });
    const { b1 } = seedTwoWorkspaces(core);

    const res = await client.callTool({ name: 'get_next_task', arguments: {} });
    expect(JSON.parse(textOf(res)).key).toBe(b1.key);
    // a1 is still queued in 'a' but invisible to the pinned worker
    const empty = await client.callTool({ name: 'get_next_task', arguments: {} });
    expect(JSON.parse(textOf(empty)).task).toBeNull();
  });

  it('an explicit param overrides the pin', async () => {
    const { client, core } = await makeClient({ defaultWorkspace: 'b' });
    const { a1 } = seedTwoWorkspaces(core);

    const res = await client.callTool({ name: 'get_next_task', arguments: { workspace: 'a' } });
    expect(JSON.parse(textOf(res)).key).toBe(a1.key);
  });

  it('an unknown workspace surfaces as a tool error', async () => {
    const { client } = await makeClient();
    const res = await client.callTool({ name: 'get_next_task', arguments: { workspace: 'nope' } });
    expect(res.isError).toBe(true);
    expect(textOf(res).toLowerCase()).toContain('workspace not found');
  });

  it('list_tasks filters by workspace, with the same pin fallback and override', async () => {
    const { client, core } = await makeClient({ defaultWorkspace: 'a' });
    const { a1, b1 } = seedTwoWorkspaces(core);

    const pinned = JSON.parse(textOf(await client.callTool({ name: 'list_tasks', arguments: {} })));
    expect(pinned.map((t: any) => t.key)).toEqual([a1.key]);

    const overridden = JSON.parse(textOf(await client.callTool({ name: 'list_tasks', arguments: { workspace: 'b' } })));
    expect(overridden.map((t: any) => t.key)).toEqual([b1.key]);
  });
});

// ---------------------------------------------------------------------------
// worker label → claim metadata
// ---------------------------------------------------------------------------
describe('worker label → claimedBy', () => {
  it('claimed payload carries claimedBy/claimedAt when the server has a worker label', async () => {
    const { client, core } = await makeClient({ workerLabel: 'worker-7' });
    const t = core.createTask(makeTaskInput('T'));
    core.updateStatus(t.key, 'queued', 'human');

    const payload = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    expect(payload.claimedBy).toBe('worker-7');
    expect(typeof payload.claimedAt).toBe('string');
  });

  it('claimedBy is null when no label is configured (claimedAt still set)', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('T'));
    core.updateStatus(t.key, 'queued', 'human');

    const payload = JSON.parse(textOf(await client.callTool({ name: 'get_next_task', arguments: {} })));
    expect(payload.claimedBy).toBeNull();
    expect(typeof payload.claimedAt).toBe('string');
  });
});

// ---------------------------------------------------------------------------
// input-schema rejection
// ---------------------------------------------------------------------------
describe('input-schema rejection', () => {
  it('rejects submit_result with a malformed link URL and does not move the task', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask(); // in_progress

    // bad url — not a valid URL string
    let caught: unknown;
    let res: any;
    try {
      res = await client.callTool({
        name: 'submit_result',
        arguments: { key: t.key, summary: 'ok', links: [{ kind: 'pr', label: 'x', url: 'not-a-url' }] },
      });
    } catch (err) {
      caught = err;
    }

    // v1.29 surfaces input-schema violations as isError:true on the result
    // (it does NOT throw — the error is carried in the tool result envelope).
    if (caught !== undefined) {
      // If the SDK DID throw, the call was rejected before hitting the handler.
      expect(caught).toBeTruthy();
    } else {
      expect(res.isError).toBe(true);
    }

    // Either way, the task must NOT have advanced to in_review.
    expect(core.getTask(t.key).status).toBe('in_progress');
  });
});

// ---------------------------------------------------------------------------
// create_task
// ---------------------------------------------------------------------------
describe('create_task', () => {
  it('files a task into backlog, attributed to the agent', async () => {
    const { client, core } = await makeClient();
    const res = await client.callTool({
      name: 'create_task',
      arguments: { title: 'Follow-up: bound the retry loop', spec: 'add a max-attempts cap', acceptanceCriteria: 'loop is bounded' },
    });
    const task = JSON.parse(textOf(res));
    expect(task.key).toBeTruthy();
    expect(task.status).toBe('backlog'); // never queued — a human must triage it before it runs
    // the seed status_change is attributed to the agent, not human
    const seed = core.getTask(task.key).activity.find((a: any) => a.type === 'status_change' && a.toStatus === 'backlog');
    expect(seed.actor).toBe('agent');
  });

  it('pins to the server workspace when none is passed', async () => {
    const { client, core } = await makeClient({ defaultWorkspace: 'team-a' });
    core.createWorkspace({ name: 'team-a', repoPath: '.' });
    const res = await client.callTool({
      name: 'create_task',
      arguments: { title: 'Pinned', spec: 'spec', acceptanceCriteria: 'ac' },
    });
    expect(JSON.parse(textOf(res)).workspace).toBe('team-a');
  });

  it('requires acceptanceCriteria at the implementation stage only', async () => {
    const { client } = await makeClient();
    // explicit implementation stage without AC → rejected with the field named
    const bad = await client.callTool({ name: 'create_task', arguments: { title: 'No AC', spec: 'spec', stage: 'implementation' } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad).toLowerCase()).toContain('acceptancecriteria');
    // description stage writes its own AC → accepted without it
    const ok = await client.callTool({ name: 'create_task', arguments: { title: 'Desc', spec: 'spec', stage: 'description' } });
    const task = JSON.parse(textOf(ok));
    expect(task.status).toBe('backlog');
    expect(task.stage).toBe('description');
  });

  it('defaults a new task to the spec (description) stage — the default flow', async () => {
    const { client } = await makeClient();
    const res = await client.callTool({ name: 'create_task', arguments: { title: 'Idea', spec: 'raw intent' } });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(textOf(res)).stage).toBe('description');
  });
});

// ---------------------------------------------------------------------------
// /review-task: an MCP reviewer binds its verdict to the submission it reviewed
// ---------------------------------------------------------------------------
describe('MCP review binding', () => {
  it('get_task carries the submission; a clean review ending with its revision line reads current/clean', async () => {
    const { client, core } = await makeClient();
    const head = 'a'.repeat(40);
    const t = core.createTask({ ...makeTaskInput('Reviewed'), stage: 'implementation' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'worker' });
    core.submitResult(t.key, { summary: 'done', revision: { headSha: head, source: 'origin' } });

    const detail = JSON.parse(textOf(await client.callTool({ name: 'get_task', arguments: { key: t.key } })));
    expect(detail.submission).toMatchObject({ id: expect.any(Number), headSha: head });
    // exactly the comment shape .claude/commands/review-task.md prescribes
    const body = [
      'ai-review/v1 — clean (claude)', 'Looks right.',
      '```json', '{ "reviewer": "claude", "verdict": "clean", "findings": [] }', '```',
      `review-revision/v1 submission=#${detail.submission.id} head=${detail.submission.headSha}`,
    ].join('\n');
    await client.callTool({ name: 'add_comment', arguments: { key: t.key, body } });
    expect(core.getTask(t.key).aiReview).toMatchObject({ verdict: 'clean', binding: 'current' });
    const listed = JSON.parse(textOf(await client.callTool({ name: 'list_tasks', arguments: { status: 'in_review' } })));
    expect(listed[0].aiReview).toMatchObject({ verdict: 'clean' });
  });

  it('list_tasks carries the binding, so /review-task can skip a pending review only a resubmission can fix', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask({ ...makeTaskInput('Unresolved'), stage: 'implementation' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'worker' });
    const sub = core.submitResult(t.key, { summary: 'done' }).submission!;
    const body = ['ai-review/v1 — clean (claude)', '```json', '{ "reviewer": "claude", "verdict": "clean", "findings": [] }', '```',
      `review-revision/v1 submission=#${sub.id} head=${'a'.repeat(40)}`].join('\n');
    await client.callTool({ name: 'add_comment', arguments: { key: t.key, body } });
    const listed = JSON.parse(textOf(await client.callTool({ name: 'list_tasks', arguments: { status: 'in_review' } })));
    expect(listed[0].aiReview).toMatchObject({ verdict: 'pending', binding: 'unverified' });
    const doc = readFileSync(new URL('../../../.claude/commands/review-task.md', import.meta.url), 'utf8');
    expect(doc).toMatch(/`aiReview\.binding` is `stale` or `unverified`/);
  });

  it('/review-task instructs the reviewer to append the revision line from the task submission', () => {
    const doc = readFileSync(new URL('../../../.claude/commands/review-task.md', import.meta.url), 'utf8');
    expect(doc).toContain('review-revision/v1 submission=#<submission.id>');
    expect(doc).toContain('head=<submission.headSha>');
  });

  it('/review-task reviews the submitted snapshot and binds the head it actually diffed', () => {
    const doc = readFileSync(new URL('../../../.claude/commands/review-task.md', import.meta.url), 'utf8');
    // the submitted revision, not the live branch, when the submission recorded its head/base
    expect(doc).toContain('/api/tasks/<key>/diff?at=submission');
    // the returned identity must match the submission noted in step 3 before reviewing
    expect(doc).toMatch(/`submissionId`.*`headSha`.*match/s);
    // a fallback live diff binds the head the diff returned, never the submitted SHA copied over
    expect(doc).toContain('head=<diff headSha>');
  });
});

// ---------------------------------------------------------------------------
// cancel_task
// ---------------------------------------------------------------------------
describe('cancel_task', () => {
  it('cancels a backlog task with the reason, attributed to the agent', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Duplicate'));
    const res = await client.callTool({ name: 'cancel_task', arguments: { key: t.key, reason: 'duplicate of AF-9' } });
    expect(res.isError).toBeFalsy();
    const task = core.getTask(t.key);
    expect(task.status).toBe('cancelled');
    expect(task.activity.find((a) => a.toStatus === 'cancelled')).toMatchObject({ actor: 'agent', body: 'duplicate of AF-9' });
  });

  it('cancels a queued task that was never claimed', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Queued'));
    core.updateStatus(t.key, 'queued', 'human');
    const res = await client.callTool({ name: 'cancel_task', arguments: { key: t.key, reason: 'no longer needed' } });
    expect(res.isError).toBeFalsy();
    expect(core.getTask(t.key).status).toBe('cancelled');
  });

  it('refuses a task that has begun, leaving it untouched', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Running'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();
    const res = await client.callTool({ name: 'cancel_task', arguments: { key: t.key, reason: 'stop' } });
    expect(res.isError).toBe(true);
    expect(textOf(res).toLowerCase()).toContain('human');
    expect(core.getTask(t.key).status).toBe('in_progress');
  });

  it('refuses a backlog task that was previously claimed before moving back to backlog', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Begun then parked'));
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();
    core.updateStatus(t.key, 'queued', 'human');
    core.updateStatus(t.key, 'backlog', 'human');

    const res = await client.callTool({ name: 'cancel_task', arguments: { key: t.key, reason: 'stop' } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('already begun');
    expect(core.getTask(t.key).status).toBe('backlog');
  });

  it('requires a reason', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Task'));
    let caught: unknown;
    let res: any;
    try {
      res = await client.callTool({ name: 'cancel_task', arguments: { key: t.key, reason: '' } });
    } catch (err) {
      caught = err;
    }
    if (caught !== undefined) expect(caught).toBeTruthy();
    else expect(res.isError).toBe(true);
    expect(core.getTask(t.key).status).toBe('backlog');
  });
});

// ---------------------------------------------------------------------------
// restart_task
// ---------------------------------------------------------------------------
describe('restart_task', () => {
  const failureNote = () =>
    buildFailureComment({ reason: 'max_attempts', detail: 'reached maxAttempts (2)', source: 'dispatcher', attempt: 2, maxAttempts: 2 });
  const restartMarkers = (task: { activity: Array<{ type: string; body: string; actor: string }> }) =>
    task.activity.filter((a) => a.type === 'comment' && a.body.startsWith('restart/v1'));

  async function skipListed() {
    const made = await makeClient();
    const t = made.core.createTask(makeTaskInput('Stuck'));
    made.core.updateStatus(t.key, 'queued', 'human');
    made.core.addComment(t.key, { actor: 'agent', body: failureNote() });
    return { ...made, key: t.key };
  }

  it('restarts a skip-listed task with the reason, attributed to the agent', async () => {
    const { client, core, key } = await skipListed();
    const res = await client.callTool({ name: 'restart_task', arguments: { key, reason: 'registry outage, since resolved' } });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(textOf(res)).failure).toBeNull();
    const task = core.getTask(key);
    expect(task.status).toBe('queued');
    expect(task.failure).toBeNull();
    const [marker] = restartMarkers(task);
    expect(marker).toMatchObject({ actor: 'agent' });
    expect(marker!.body).toContain('registry outage, since resolved');
  });

  it('refuses a second agent restart and points at a human', async () => {
    const { client, core, key } = await skipListed();
    await client.callTool({ name: 'restart_task', arguments: { key, reason: 'first' } });
    core.addComment(key, { actor: 'agent', body: failureNote() });

    const res = await client.callTool({ name: 'restart_task', arguments: { key, reason: 'second' } });
    expect(res.isError).toBe(true);
    expect(textOf(res).toLowerCase()).toContain('human');
    const task = core.getTask(key);
    expect(task.failure).toMatchObject({ skipListed: true });
    expect(restartMarkers(task)).toHaveLength(1);
  });

  it('refuses a task that is not skip-listed', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Fine'));
    core.updateStatus(t.key, 'queued', 'human');
    const res = await client.callTool({ name: 'restart_task', arguments: { key: t.key, reason: 'retry' } });
    expect(res.isError).toBe(true);
    expect(restartMarkers(core.getTask(t.key))).toHaveLength(0);
  });

  it('requires a reason', async () => {
    const { client, core, key } = await skipListed();
    let caught: unknown;
    let res: any;
    try {
      res = await client.callTool({ name: 'restart_task', arguments: { key, reason: '' } });
    } catch (err) {
      caught = err;
    }
    if (caught !== undefined) expect(caught).toBeTruthy();
    else expect(res.isError).toBe(true);
    expect(core.getTask(key).failure).toMatchObject({ skipListed: true });
  });
});

describe('ADO stakeholderSummary flow over MCP', () => {
  it('asks for stakeholderSummary on AB# implementation tasks and forwards it via submit_result', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('AB#19390: Nyt importfelt - CivilStatusFromDate'));
    core.updateStatus(t.key, 'queued', 'human');

    const claimed = await client.callTool({ name: 'get_next_task', arguments: {} });
    expect(claimed.isError).toBeFalsy();
    const claimPayload = JSON.parse(textOf(claimed));
    expect(claimPayload.protocol.finish.join('\n')).toContain('stakeholderSummary');

    const submitted = await client.callTool({
      name: 'submit_result',
      arguments: {
        key: t.key,
        summary: 'Added CivilStatusFromDate column, parser, and aspect.',
        stakeholderSummary: 'Importen understøtter nu feltet for civilstandsdato for medlemmer.',
      },
    });
    expect(submitted.isError).toBeFalsy();
    const detail = core.getTask(t.key);
    expect(detail.resultSummary).toBe('Added CivilStatusFromDate column, parser, and aspect.');
    expect(detail.stakeholderSummary).toBe('Importen understøtter nu feltet for civilstandsdato for medlemmer.');
  });

  it('omits stakeholderSummary instructions for non-ADO tasks', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask(makeTaskInput('Regular internal task'));
    core.updateStatus(t.key, 'queued', 'human');

    const claimed = await client.callTool({ name: 'get_next_task', arguments: {} });
    const claimPayload = JSON.parse(textOf(claimed));
    expect(claimPayload.protocol.finish.join('\n')).not.toContain('stakeholderSummary');
  });
});

// ---------------------------------------------------------------------------
// update_task
// ---------------------------------------------------------------------------
describe('update_task', () => {
  it('edits a backlog task brief and logs the MCP workerLabel with only changed fields', async () => {
    const { client, core } = await makeClient({ workerLabel: 'nimbus-intake' });
    const t = core.createTask({ title: 'Keep Title', spec: 'Old Spec', acceptanceCriteria: 'Old AC' });

    const res = await client.callTool({
      name: 'update_task',
      arguments: { key: t.key, title: 'Keep Title', spec: 'New Spec', acceptanceCriteria: 'New AC' },
    });
    expect(res.isError).toBeFalsy();
    const updated = JSON.parse(textOf(res));
    expect(updated).toMatchObject({ key: t.key, title: 'Keep Title', spec: 'New Spec', acceptanceCriteria: 'New AC' });

    const comments = core.getTask(t.key).activity.filter((a) => a.type === 'comment');
    expect(comments).toEqual([
      expect.objectContaining({ type: 'comment', actor: 'agent', body: 'nimbus-intake edited spec, acceptance criteria' }),
    ]);

    // No-op edit writes no entry
    const noop = await client.callTool({ name: 'update_task', arguments: { key: t.key, spec: 'New Spec' } });
    expect(noop.isError).toBeFalsy();
    expect(core.getTask(t.key).activity.filter((a) => a.type === 'comment')).toHaveLength(1);
  });

  it('logs "unnamed agent" when workerLabel is not configured', async () => {
    const { client, core } = await makeClient();
    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    const res = await client.callTool({ name: 'update_task', arguments: { key: t.key, title: 'T2' } });
    expect(res.isError).toBeFalsy();
    const comments = core.getTask(t.key).activity.filter((a) => a.type === 'comment');
    expect(comments).toEqual([
      expect.objectContaining({ actor: 'agent', body: 'unnamed agent edited title' }),
    ]);
  });

  it('refuses edits outside backlog and writes nothing', async () => {
    const { client, core } = await makeClient({ workerLabel: 'w1' });
    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');
    const before = core.getTask(t.key);

    const res = await client.callTool({ name: 'update_task', arguments: { key: t.key, title: 'Tampered' } });
    expect(res.isError).toBe(true);
    expect(core.getTask(t.key).title).toBe('T');
    expect(core.getTask(t.key).activity).toHaveLength(before.activity.length);
  });

  it('refuses edits on a backlog task that was previously claimed, leaving never-claimed tasks editable', async () => {
    const { client, core } = await makeClient({ workerLabel: 'w1' });
    const t = core.createTask({ title: 'Begun', spec: 'Original spec', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask();
    core.updateStatus(t.key, 'queued', 'human');
    core.updateStatus(t.key, 'backlog', 'human');

    const res = await client.callTool({ name: 'update_task', arguments: { key: t.key, spec: 'Overwritten' } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('already begun');
    expect(core.getTask(t.key).spec).toBe('Original spec');
  });

  it('refuses non-brief fields (workspace, targetHost, stakeholderSummary) and empty updates', async () => {
    const { client, core } = await makeClient({ workerLabel: 'w1' });
    core.createWorkspace({ name: 'other-ws', repoPath: '/tmp/other' });
    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    for (const bad of [
      { key: t.key },
      { key: t.key, workspace: 'other-ws' },
      { key: t.key, title: 'New', workspace: 'other-ws' },
      { key: t.key, targetHost: 'host-a' },
      { key: t.key, title: 'New', targetHost: 'host-a' },
      { key: t.key, stakeholderSummary: 'Plain' },
      { key: t.key, title: 'New', stakeholderSummary: 'Plain' },
    ]) {
      let caught: unknown;
      let res: any;
      try {
        res = await client.callTool({ name: 'update_task', arguments: bad });
      } catch (err) {
        caught = err;
      }
      if (caught !== undefined) expect(caught).toBeTruthy();
      else expect(res.isError).toBe(true);
    }
    expect(core.getTask(t.key).title).toBe('T');
    expect(core.getTask(t.key).workspace).toBe('default');
  });
});
