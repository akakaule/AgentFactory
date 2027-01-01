import { beforeEach, describe, expect, it } from 'vitest';
import { createHttpCore, formatReviewRevision, openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

describe('automatic approval over HTTP needs the reviewer\'s run and a supervisor token', () => {
  let core: ReturnType<typeof openCore>;
  let app: ReturnType<typeof buildApp>;
  let token: Record<'plain' | 'supervisor' | 'person', string>;
  let key: string;
  let worker: string;
  let clean: string;
  const http = (who: 'plain' | 'supervisor') => createHttpCore('http://board', token[who], {
    fetchImpl: ((input: string | URL | Request, init?: RequestInit) => app.request(String(input), init)) as typeof fetch,
  });
  const where = () => { const t = core.getTask(key); return `${t.status} ${t.stage}`; };
  const run = () => core.reserveExecution(key, { operation: 'reviewer:description', maxAttempts: 2, startImmediately: true })!.id;

  beforeEach(() => {
    core = openCore(':memory:');
    app = buildApp(core, { auth: { mode: 'token' } });
    const user = core.createUser({ email: 'ann@example.com', displayName: 'Ann' });
    token = {
      plain: core.createApiToken({ label: 'plain', isService: true }).token,
      supervisor: core.createApiToken({ label: 'reviewer', isService: true, isSupervisor: true }).token,
      person: core.createApiToken({ label: 'ann', userId: user.id }).token,
    };
    key = core.createTask({ title: 'T', spec: 'S', stage: 'description' }).key;
    core.updateStatus(key, 'queued', 'human');
    worker = core.claimNextTask()!.executionId!;
    const sub = core.submitResult(key, { summary: 'd', spec: 'S', acceptanceCriteria: '- AC', executionId: worker }).submission!;
    clean = `ai-review/v1 - clean (codex)\n\`\`\`json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n\`\`\`\n${formatReviewRevision({ submissionId: sub.id })}`;
  });

  it('the reviewer on a supervisor token approves', async () => {
    await http('supervisor').addComment(key, { actor: 'agent', body: clean, executionId: run() });
    expect(where()).toBe('queued implementation');
  });

  it('the reviewer on a plain token publishes its review and approves nothing', async () => {
    await http('plain').addComment(key, { actor: 'agent', body: clean, executionId: run() });
    expect(where()).toBe('in_review description');
    expect(core.getTask(key).aiReview?.verdict).toBe('clean');
  });

  it('a caller that declines to approve stays declined over HTTP', async () => {
    await http('supervisor').addComment(key, { actor: 'agent', body: clean, executionId: run(), mayApprove: false });
    expect(where()).toBe('in_review description');
  });

  it('a supervisor token without a review run approves nothing', async () => {
    await http('supervisor').addComment(key, { actor: 'agent', body: clean });
    expect(where()).toBe('in_review description');
  });

  it('a review from a run that is not a review run is refused', async () => {
    for (const who of ['plain', 'supervisor'] as const)
      await expect(http(who).addComment(key, { actor: 'agent', body: clean, executionId: worker })).rejects.toThrow(/published by the reviewer/);
    expect(where()).toBe('in_review description');
  });

  it('what the caller writes in the request does not change who it is', async () => {
    const res = await app.request(`/api/agent/tasks/${key}/comments`, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token.plain}` },
      body: JSON.stringify({ body: clean, executionId: run(), mayApprove: true, actor: 'human' }) });
    expect([201, 400]).toContain(res.status);
    expect(where()).toBe('in_review description');
  });

  it('a person\'s review comment is advice; their approval on the board works as before', async () => {
    const post = (path: string, body: unknown) => app.request(`/api/tasks/${key}/${path}`, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token.person}` }, body: JSON.stringify(body) });
    expect((await post('comment', { body: clean })).status).toBe(201);
    expect(where()).toBe('in_review description');
    expect((await post('approve', { submissionId: core.getTask(key).submission!.id })).status).toBe(200);
    expect(where()).toBe('queued implementation');
  });
});
