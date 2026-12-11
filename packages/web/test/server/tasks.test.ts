import { describe, it, expect, beforeEach } from 'vitest';
import { openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { expectedRevisionOf } from '@agentfactory/core';

// Helpers
const post = (app: ReturnType<typeof buildApp>, path: string, body: unknown) =>
  app.request(path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

const patch = (app: ReturnType<typeof buildApp>, path: string, body: unknown) =>
  app.request(path, {
    method: 'PATCH',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

describe('tasks REST API', () => {
  let core: ReturnType<typeof openCore>;
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    core = openCore(':memory:');
    app = buildApp(core);
  });

  it('unknown route → 404', async () => {
    const res = await app.request('/nope');
    expect(res.status).toBe(404);
  });

  it('POST /status queued on a task Task Intelligence blocks → 409 naming the reason, task stays in backlog', async () => {
    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], queueRequiresAssessment: true });
    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    const res = await post(app, `/api/tasks/${t.key}/status`, { status: 'queued' });
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain('Task Intelligence blocks queueing: Task Intelligence has not assessed this task yet');
    expect(core.getTask(t.key).status).toBe('backlog');
  });

  describe('POST /answer', () => {
    const decision = { question: 'Which?', options: [{ id: 'a', label: 'Option A' }, { id: 'b', label: 'Option B' }], recommended: 'a' };
    const blocked = () => {
      const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
      core.updateStatus(t.key, 'queued', 'human');
      core.claimNextTask();
      core.updateStatus(t.key, 'blocked', 'agent', null, `stuck
decision/v1 ${JSON.stringify(decision)}`);
      return t.key;
    };

    it('records the picked option as feedback and re-queues the task', async () => {
      const key = blocked();
      const res = await post(app, `/api/tasks/${key}/answer`, { optionId: 'b', answer: 'and add a test' });
      expect(res.status).toBe(200);
      const task = core.getTask(key);
      expect(task.status).toBe('queued');
      expect(task.activity.find((a) => a.type === 'feedback')!.body).toContain('Chosen: Option B');
    });

    it('400 on an unknown option or an empty answer; 409 once the task is not blocked', async () => {
      const key = blocked();
      expect((await post(app, `/api/tasks/${key}/answer`, { optionId: 'z' })).status).toBe(400);
      expect((await post(app, `/api/tasks/${key}/answer`, {})).status).toBe(400);
      expect((await post(app, `/api/tasks/${key}/answer`, { optionId: 'a' })).status).toBe(200);
      expect((await post(app, `/api/tasks/${key}/answer`, { optionId: 'a' })).status).toBe(409);
    });

    it('list rows carry the block decision for the Needs-you view', async () => {
      const key = blocked();
      const rows = await (await app.request('/api/tasks')).json() as Array<{ key: string; block: { reason: string; decision: unknown } | null }>;
      expect(rows.find((r) => r.key === key)!.block).toMatchObject({ reason: 'stuck', decision });
    });
  });

  describe('delivering-feedback loop', () => {
    it('POST pr-feedback then apply-feedback pulls the task back to queued', async () => {
      const c = openCore(':memory:', { resolveOrigin: () => 'https://github.com/o/r' });
      const a = buildApp(c);
      c.createWorkspace({ name: 'ws', repoPath: '/x' });
      const t = c.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A', workspace: 'ws' });
      c.updateStatus(t.key, 'queued', 'human');
      c.claimNextTask({ workspace: 'ws' });
      c.submitResult(t.key, { summary: 'done' });
      c.reviewApprove(t.key, undefined, undefined, expectedRevisionOf(c.getTask(t.key))); // github origin → delivering
      expect(c.getTask(t.key).status).toBe('delivering');

      expect((await post(a, `/api/tasks/${t.key}/pr-feedback`, { feedback: 'guard the null case' })).status).toBe(201);
      const applied = await a.request(`/api/tasks/${t.key}/apply-feedback`, { method: 'POST' });
      expect(applied.status).toBe(200);
      expect((await applied.json() as { status: string }).status).toBe('queued');
    });

    it('pr-feedback on a non-delivering task → 400', async () => {
      const created = await post(app, '/api/tasks', { title: 'T', spec: 'S', acceptanceCriteria: 'A' });
      const t = await created.json() as { key: string };
      expect((await post(app, `/api/tasks/${t.key}/pr-feedback`, { feedback: 'x' })).status).toBe(400);
    });
  });

  describe('pipeline stages over HTTP', () => {
    it('POST / with stage=description and no acceptanceCriteria → 201, stage persisted', async () => {
      const res = await post(app, '/api/tasks', { title: 'T', spec: 'raw idea', stage: 'description' });
      expect(res.status).toBe(201);
      const body = await res.json() as { stage: string; acceptanceCriteria: string };
      expect(body.stage).toBe('description');
      expect(body.acceptanceCriteria).toContain('description stage');
    });

    it('POST / without acceptanceCriteria at the implementation stage → 400', async () => {
      const res = await post(app, '/api/tasks', { title: 'T', spec: 'S', stage: 'implementation' });
      expect(res.status).toBe(400);
    });

    it('POST / with no stage enters a code task at the spec (description) stage — the default flow', async () => {
      const res = await post(app, '/api/tasks', { title: 'T', spec: 'raw intent' });
      expect(res.status).toBe(201);
      const body = await res.json() as { stage: string; kind: string };
      expect(body.stage).toBe('description');
      expect(body.kind).toBe('code');
    });

    it('POST / with no stage keeps a pr-review task at implementation (its only stage)', async () => {
      const res = await post(app, '/api/tasks', {
        title: 'Review PR', spec: 'S', acceptanceCriteria: 'A', kind: 'pr-review',
        links: [{ kind: 'branch', label: 'feature/x', url: 'feature/x' }],
      });
      expect(res.status).toBe(201);
      expect((await res.json() as { stage: string }).stage).toBe('implementation');
    });

    it('task payloads carry stage and plan', async () => {
      const created = await (await post(app, '/api/tasks', { title: 'T', spec: 'S', acceptanceCriteria: 'A', stage: 'implementation' })).json() as { key: string };
      const detail = await (await app.request(`/api/tasks/${created.key}`)).json() as { stage: string; plan: string | null };
      expect(detail.stage).toBe('implementation');
      expect(detail.plan).toBeNull();

      const list = await (await app.request('/api/tasks')).json() as Array<{ stage: string }>;
      expect(list[0]!.stage).toBe('implementation');
    });

    it('POST /:key/approve on an in-review doc stage advances the stage and re-queues', async () => {
      const created = await (await post(app, '/api/tasks', { title: 'T', spec: 'S', stage: 'description' })).json() as { key: string };
      core.updateStatus(created.key, 'queued', 'human');
      core.claimNextTask();
      core.submitResult(created.key, { summary: 'described', spec: 'polished', acceptanceCriteria: '- ok' });

      const res = await post(app, `/api/tasks/${created.key}/approve`, { submissionId: core.getTask(created.key).submission!.id });
      expect(res.status).toBe(200);
      const body = await res.json() as { status: string; stage: string };
      expect(body.status).toBe('queued');
      expect(body.stage).toBe('implementation');
    });

    it('POST /:key/status {done} on an in-review doc stage → 409 (no skipping the stage machine)', async () => {
      const created = await (await post(app, '/api/tasks', { title: 'T', spec: 'S', stage: 'description' })).json() as { key: string };
      core.updateStatus(created.key, 'queued', 'human');
      core.claimNextTask();
      core.submitResult(created.key, { summary: 'described', spec: 'polished', acceptanceCriteria: '- ok' });

      const res = await post(app, `/api/tasks/${created.key}/status`, { status: 'done' });
      expect(res.status).toBe(409);
    });
  });

  describe('GET /api/tasks', () => {
    it('returns empty array when no tasks', async () => {
      const res = await app.request('/api/tasks');
      expect(res.status).toBe(200);
      const body = await res.json() as unknown[];
      expect(Array.isArray(body)).toBe(true);
      expect(body).toHaveLength(0);
    });

    it('returns created tasks', async () => {
      await post(app, '/api/tasks', { title: 'Task 1', spec: 'Spec 1', acceptanceCriteria: 'AC 1' });
      await post(app, '/api/tasks', { title: 'Task 2', spec: 'Spec 2', acceptanceCriteria: 'AC 2' });

      const res = await app.request('/api/tasks');
      expect(res.status).toBe(200);
      const body = await res.json() as unknown[];
      expect(body).toHaveLength(2);
    });

    it('filters by status', async () => {
      // Create two tasks via API
      const r1 = await post(app, '/api/tasks', { title: 'Task 1', spec: 'Spec 1', acceptanceCriteria: 'AC 1' });
      const t1 = await r1.json() as { key: string };
      await post(app, '/api/tasks', { title: 'Task 2', spec: 'Spec 2', acceptanceCriteria: 'AC 2' });

      // Move one to queued
      await post(app, `/api/tasks/${t1.key}/status`, { status: 'queued' });

      const res = await app.request('/api/tasks?status=queued');
      expect(res.status).toBe(200);
      const body = await res.json() as unknown[];
      expect(body).toHaveLength(1);

      const backlogRes = await app.request('/api/tasks?status=backlog');
      const backlogBody = await backlogRes.json() as unknown[];
      expect(backlogBody).toHaveLength(1);
    });

    it('invalid status query → 400', async () => {
      const res = await app.request('/api/tasks?status=invalid_status');
      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/tasks/:key', () => {
    it('returns task detail including activity', async () => {
      const r = await post(app, '/api/tasks', { title: 'My Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      const created = await r.json() as { key: string };

      const res = await app.request(`/api/tasks/${created.key}`);
      expect(res.status).toBe(200);
      const body = await res.json() as { key: string; activity: unknown[]; links: unknown[] };
      expect(body.key).toBe(created.key);
      expect(Array.isArray(body.activity)).toBe(true);
      expect(Array.isArray(body.links)).toBe(true);
    });

    it('unknown key → 404 with message', async () => {
      const res = await app.request('/api/tasks/AF-9999');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/tasks', () => {
    it('creates a task with 201, key AF-1, status backlog', async () => {
      const res = await post(app, '/api/tasks', {
        title: 'New Task',
        spec: 'Some spec',
        acceptanceCriteria: 'Some AC',
      });
      expect(res.status).toBe(201);
      const body = await res.json() as { key: string; status: string; title: string };
      expect(body.key).toBe('AF-1');
      expect(body.status).toBe('backlog');
      expect(body.title).toBe('New Task');
    });

    it('missing title → 400', async () => {
      const res = await post(app, '/api/tasks', { spec: 'Spec', acceptanceCriteria: 'AC' });
      expect(res.status).toBe(400);
    });

    it('empty title → 400', async () => {
      const res = await post(app, '/api/tasks', { title: '', spec: 'Spec', acceptanceCriteria: 'AC' });
      expect(res.status).toBe(400);
    });
  });

  describe('PATCH /api/tasks/:key', () => {
    it('edits a backlog task → 200 with updated title', async () => {
      const r = await post(app, '/api/tasks', { title: 'Original', spec: 'Spec', acceptanceCriteria: 'AC' });
      const created = await r.json() as { key: string };

      const res = await patch(app, `/api/tasks/${created.key}`, { title: 'Updated Title' });
      expect(res.status).toBe(200);
      const body = await res.json() as { title: string };
      expect(body.title).toBe('Updated Title');
    });

    it('moves a backlog task to another workspace', async () => {
      core.createWorkspace({ name: 'repo-b', repoPath: '/repo-b' });
      const created = await (await post(app, '/api/tasks', {
        title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC',
      })).json() as { key: string };

      const res = await patch(app, `/api/tasks/${created.key}`, { workspace: 'repo-b' });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ key: created.key, workspace: 'repo-b' });
      expect(core.getTask(created.key)).toMatchObject({ workspace: 'repo-b', repoPath: '/repo-b' });
    });

    it('rejects an unknown target workspace with 404', async () => {
      const created = await (await post(app, '/api/tasks', {
        title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC',
      })).json() as { key: string };

      const res = await patch(app, `/api/tasks/${created.key}`, { workspace: 'missing' });

      expect(res.status).toBe(404);
      expect(core.getTask(created.key).workspace).toBe('default');
    });

    it('rejects a malformed workspace slug with 400', async () => {
      const created = await (await post(app, '/api/tasks', {
        title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC',
      })).json() as { key: string };

      const res = await patch(app, `/api/tasks/${created.key}`, { workspace: 'Repo B' });

      expect(res.status).toBe(400);
      expect(core.getTask(created.key).workspace).toBe('default');
    });

    it('rejects moving a non-backlog task with 409', async () => {
      core.createWorkspace({ name: 'repo-b', repoPath: '/repo-b' });
      const created = await (await post(app, '/api/tasks', {
        title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC',
      })).json() as { key: string };
      await post(app, `/api/tasks/${created.key}/status`, { status: 'queued' });

      const res = await patch(app, `/api/tasks/${created.key}`, { workspace: 'repo-b' });

      expect(res.status).toBe(409);
      expect(core.getTask(created.key).workspace).toBe('default');
    });

    it('editing an unclaimed queued task → 200; once claimed → 409', async () => {
      const r = await post(app, '/api/tasks', { title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      const created = await r.json() as { key: string };

      await post(app, `/api/tasks/${created.key}/status`, { status: 'queued' });
      expect((await patch(app, `/api/tasks/${created.key}`, { acceptanceCriteria: 'Verifiable AC' })).status).toBe(200);

      core.updateStatus(created.key, 'in_progress', 'agent');
      const res = await patch(app, `/api/tasks/${created.key}`, { title: 'New Title' });
      expect(res.status).toBe(409);
    });
  });

  describe('DELETE /api/tasks/:key', () => {
    it('deletes a task with 204; the task is gone afterward', async () => {
      const r = await post(app, '/api/tasks', { title: 'Doomed', spec: 'Spec', acceptanceCriteria: 'AC' });
      const created = await r.json() as { key: string };

      const res = await app.request(`/api/tasks/${created.key}`, { method: 'DELETE' });
      expect(res.status).toBe(204);

      expect((await app.request(`/api/tasks/${created.key}`)).status).toBe(404);
    });

    it('rejects deleting an in_progress task with 409 JSON', async () => {
      const task = core.createTask({ title: 'Live', spec: 'Spec', acceptanceCriteria: 'AC' });
      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask();

      const res = await app.request(`/api/tasks/${task.key}`, { method: 'DELETE' });
      expect(res.status).toBe(409);
      expect((await res.json() as { message: string }).message).toMatch(/release the claim/);

      expect((await app.request(`/api/tasks/${task.key}`)).status).toBe(200);
    });

    it('unknown key → 404', async () => {
      expect((await app.request('/api/tasks/AF-9999', { method: 'DELETE' })).status).toBe(404);
    });
  });

  describe('POST /:key/comment', () => {
    it('adds comment with 201 and actor is human (server-injected)', async () => {
      const r = await post(app, '/api/tasks', { title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      const created = await r.json() as { key: string };

      const res = await post(app, `/api/tasks/${created.key}/comment`, { body: 'My comment' });
      expect(res.status).toBe(201);
      const activity = await res.json() as { actor: string; body: string; type: string };
      expect(activity.actor).toBe('human');
      expect(activity.body).toBe('My comment');

      // Verify the comment shows up in task detail
      const detail = await app.request(`/api/tasks/${created.key}`);
      const detailBody = await detail.json() as { activity: Array<{ actor: string; type: string }> };
      const comments = detailBody.activity.filter((a) => a.type === 'comment');
      expect(comments.length).toBeGreaterThan(0);
      expect(comments[0]!.actor).toBe('human');
    });

    it('missing body → 400', async () => {
      const r = await post(app, '/api/tasks', { title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      const created = await r.json() as { key: string };

      const res = await post(app, `/api/tasks/${created.key}/comment`, {});
      expect(res.status).toBe(400);
    });
  });

  describe('POST /:key/status', () => {
    it('valid transition backlog→queued → 200', async () => {
      const r = await post(app, '/api/tasks', { title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      const created = await r.json() as { key: string };

      const res = await post(app, `/api/tasks/${created.key}/status`, { status: 'queued' });
      expect(res.status).toBe(200);
      const body = await res.json() as { status: string };
      expect(body.status).toBe('queued');
    });

    it('invalid transition backlog→done → 409', async () => {
      const r = await post(app, '/api/tasks', { title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      const created = await r.json() as { key: string };

      const res = await post(app, `/api/tasks/${created.key}/status`, { status: 'done' });
      expect(res.status).toBe(409);
    });
  });

  describe('POST /:key/status — release claim', () => {
    it('releases an in_progress task to queued and clears claim metadata', async () => {
      const task = core.createTask({ title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask({ claimedBy: 'worker-1' });

      const res = await post(app, `/api/tasks/${task.key}/status`, { status: 'queued' });
      expect(res.status).toBe(200);
      const body = await res.json() as { status: string; claimedBy: string | null; claimedAt: string | null };
      expect(body).toMatchObject({ status: 'queued', claimedBy: null, claimedAt: null });
    });
  });

  describe('POST /:key/status — reopen', () => {
    it('reopens a done task to queued and clears claim metadata', async () => {
      const task = core.createTask({ title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask({ claimedBy: 'worker-1' });
      core.submitResult(task.key, { summary: 'Done!' });
      core.reviewApprove(task.key, undefined, undefined, expectedRevisionOf(core.getTask(task.key)));

      const res = await post(app, `/api/tasks/${task.key}/status`, { status: 'queued' });
      expect(res.status).toBe(200);
      const body = await res.json() as { status: string; claimedBy: string | null; claimedAt: string | null };
      expect(body).toMatchObject({ status: 'queued', claimedBy: null, claimedAt: null });
    });
  });

  describe('delivering — human overrides + list filter', () => {
    // Drive a task into 'delivering' the way the lifecycle allows in a test: the in_review →
    // delivering edge is a human move, so we can reach it without a live git host / watcher.
    const toDelivering = (title: string) => {
      const task = core.createTask({ title, spec: 'Spec', acceptanceCriteria: 'AC' });
      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask();
      core.submitResult(task.key, { summary: 'Done!' });
      core.updateStatus(task.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(task.key).submission!.id });
      return task.key;
    };

    it('POST /:key/status {done} force-completes a delivering task → 200', async () => {
      const key = toDelivering('Deliver A');
      const res = await post(app, `/api/tasks/${key}/status`, { status: 'done' });
      expect(res.status).toBe(200);
      expect((await res.json() as { status: string }).status).toBe('done');
    });

    it('POST /:key/status {queued} re-queues a delivering task → 200', async () => {
      const key = toDelivering('Deliver B');
      const res = await post(app, `/api/tasks/${key}/status`, { status: 'queued' });
      expect(res.status).toBe(200);
      expect((await res.json() as { status: string }).status).toBe('queued');
    });

    it('GET /:key adds a create-PR deep link once the watcher reports no PR (Azure DevOps origin)', async () => {
      const ws = core.createWorkspace({ name: 'dis', repoPath: 'C:\\clones\\dis' });
      const linked = buildApp(core, { resolveOrigin: (p) => (p === ws.repoPath ? 'https://dev.azure.com/acme/ESB/_git/DIS' : null) });
      const task = core.createTask({ title: 'Deliver D', spec: 'Spec', acceptanceCriteria: 'AC', workspace: 'dis' });
      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask();
      core.submitResult(task.key, { summary: 'Done!' });
      core.updateStatus(task.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(task.key).submission!.id });
      core.beginDelivery(task.key, { provider: 'azdo', branch: 'feature/AF-1-x' });

      // before the first watcher poll the PR may well exist → no link yet
      let body = await (await linked.request(`/api/tasks/${task.key}`)).json() as { createPrUrl?: string };
      expect(body.createPrUrl).toBeUndefined();

      core.recordDeliveryCheck(task.key, { prState: 'not_found', checksState: 'unknown' });
      body = await (await linked.request(`/api/tasks/${task.key}`)).json() as { createPrUrl?: string };
      expect(body.createPrUrl).toBe('https://dev.azure.com/acme/ESB/_git/DIS/pullrequestcreate?sourceRef=feature%2FAF-1-x');

      // an unrecognisable origin (or no origin) never breaks the read — the link is simply absent
      body = await (await app.request(`/api/tasks/${task.key}`)).json() as { createPrUrl?: string };
      expect(body.createPrUrl).toBeUndefined();
    });

    it('GET /api/tasks?status=delivering returns the delivering task', async () => {
      const key = toDelivering('Deliver C');
      const res = await app.request('/api/tasks?status=delivering');
      expect(res.status).toBe(200);
      const body = await res.json() as Array<{ key: string; status: string }>;
      expect(body.map((t) => t.key)).toEqual([key]);
      expect(body[0]!.status).toBe('delivering');
    });
  });

  describe('POST /:key/approve', () => {
    it('approves a task in_review → 200, status done', async () => {
      // Create task and drive to in_review via core
      const task = core.createTask({ title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask(); // moves to in_progress
      core.submitResult(task.key, { summary: 'Done!' }); // moves to in_review

      const res = await post(app, `/api/tasks/${task.key}/approve`, { submissionId: core.getTask(task.key).submission!.id });
      expect(res.status).toBe(200);
      const body = await res.json() as { status: string };
      expect(body.status).toBe('done');
    });

    it('approving over a must-fix issue needs a reason: 400 without one, 200 with one recorded', async () => {
      const task = core.createTask({ title: 'Task', spec: 'Spec', acceptanceCriteria: '1. Race — one claim wins' });
      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask();
      core.submitResult(task.key, { summary: 'Done!' });
      core.addComment(task.key, { actor: 'agent', body: 'ai-review/v1 — 1 finding (codex)\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","title":"AC1 race"}]}\n```' });

      const submissionId = core.getTask(task.key).submission!.id;
      for (const body of [{ submissionId }, { reason: '   ', submissionId }]) {
        const res = await post(app, `/api/tasks/${task.key}/approve`, body);
        expect(res.status).toBe(400);
        expect((await res.json() as { message: string }).message).toMatch(/needs a reason/);
      }
      expect((await post(app, `/api/tasks/${task.key}/approve`, { reason: 'x'.repeat(2001) })).status).toBe(400);
      expect(core.getTask(task.key).status).toBe('in_review');

      const res = await post(app, `/api/tasks/${task.key}/approve`, { reason: 'Covered by the lock in AF-12.', submissionId });
      expect(res.status).toBe(200);
      const body = await res.json() as { status: string; activity: Array<{ body: string }> };
      expect(body.status).toBe('done');
      expect(body.activity.map((a) => a.body)).toContain('override: approved over 1 must-fix\n\nReason: Covered by the lock in AF-12.');
    });

    it('approving a non-in_review task → 409', async () => {
      const r = await post(app, '/api/tasks', { title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      const created = await r.json() as { key: string };

      const res = await post(app, `/api/tasks/${created.key}/approve`, {});
      expect(res.status).toBe(409);
    });
  });

  describe('POST /:key/restart', () => {
    it('restarts a skip-listed queued task → 200, failure cleared', async () => {
      const task = core.createTask({ title: 'Stuck', spec: 'Spec', acceptanceCriteria: 'AC' });
      core.updateStatus(task.key, 'queued', 'human');
      core.addComment(task.key, {
        actor: 'agent',
        body: 'failure/v1 — reached maxAttempts (2) and is skip-listed\n\n```json\n{"reason":"max_attempts","attempt":2,"maxAttempts":2}\n```',
      });
      expect((await (await app.request(`/api/tasks/${task.key}`)).json() as { failure: { skipListed: boolean } | null }).failure).toMatchObject({ skipListed: true });

      const res = await post(app, `/api/tasks/${task.key}/restart`, {});
      expect(res.status).toBe(200);
      const body = await res.json() as { status: string; failure: unknown };
      expect(body.status).toBe('queued');
      expect(body.failure).toBeNull(); // the restart/v1 marker superseded the failure note
    });

    it('restarts a skip-listed in-review reviewer task → 200, status preserved', async () => {
      const task = core.createTask({ title: 'Review stuck', spec: 'Spec', acceptanceCriteria: 'AC' });
      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask();
      core.submitResult(task.key, { summary: 'Done!' });
      core.addComment(task.key, {
        actor: 'agent',
        body: 'failure/v1 — timed out after 10m (attempt 2/2)\n\n```json\n{"reason":"review_failed","detail":"timed out after 10m","source":"reviewer","attempt":2,"maxAttempts":2}\n```',
      });

      const res = await post(app, `/api/tasks/${task.key}/restart`, {});

      expect(res.status).toBe(200);
      const body = await res.json() as { status: string; failure: unknown };
      expect(body.status).toBe('in_review');
      expect(body.failure).toBeNull();
    });

    it('restarting a task without a supervisor retry state → 409', async () => {
      await post(app, '/api/tasks', { title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' }); // backlog AF-1
      const res = await post(app, '/api/tasks/AF-1/restart', {});
      expect(res.status).toBe(409);
    });

    it('restarting an unknown key → 404', async () => {
      const res = await post(app, '/api/tasks/AF-9999/restart', {});
      expect(res.status).toBe(404);
    });
  });

  describe('POST /:key/request-changes', () => {
    it('requests changes on in_review task → 200, status queued', async () => {
      // Drive to in_review via core
      const task = core.createTask({ title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask();
      core.submitResult(task.key, { summary: 'Done!' });

      const res = await post(app, `/api/tasks/${task.key}/request-changes`, { feedback: 'Needs more work' });
      expect(res.status).toBe(200);
      const body = await res.json() as { status: string };
      expect(body.status).toBe('queued');
    });

    it('empty feedback → 400', async () => {
      const task = core.createTask({ title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });
      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask();
      core.submitResult(task.key, { summary: 'Done!' });

      const res = await post(app, `/api/tasks/${task.key}/request-changes`, { feedback: '' });
      expect(res.status).toBe(400);
    });

    it('requesting changes on a non-in_review task → 409', async () => {
      // Task is backlog, not in_review
      await post(app, '/api/tasks', { title: 'Task', spec: 'Spec', acceptanceCriteria: 'AC' });

      const res = await post(app, '/api/tasks/AF-1/request-changes', { feedback: 'x' });
      expect(res.status).toBe(409);
    });
  });

  describe('PATCH /:key stakeholderSummary', () => {
    it('edits and clears stakeholderSummary while in_review, rejects in backlog', async () => {
      const task = core.createTask({ title: 'AB#19390: Nyt importfelt', spec: 'Spec', acceptanceCriteria: 'AC' });
      expect((await patch(app, `/api/tasks/${task.key}`, { stakeholderSummary: 'Too early' })).status).toBe(409);

      core.updateStatus(task.key, 'queued', 'human');
      core.claimNextTask();
      core.submitResult(task.key, { summary: 'Tech details', stakeholderSummary: 'Initial plain summary.' });

      const edited = await patch(app, `/api/tasks/${task.key}`, { stakeholderSummary: 'Opdateret opsummering til brugerhistorien.' });
      expect(edited.status).toBe(200);
      expect((await edited.json() as { stakeholderSummary: string | null }).stakeholderSummary)
        .toBe('Opdateret opsummering til brugerhistorien.');

      const cleared = await patch(app, `/api/tasks/${task.key}`, { stakeholderSummary: null });
      expect(cleared.status).toBe(200);
      expect((await cleared.json() as { stakeholderSummary: string | null }).stakeholderSummary).toBeNull();
    });
  });
});
