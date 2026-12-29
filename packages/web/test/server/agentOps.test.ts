import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openCore, AGENT_CAPABILITIES, AGENT_CAPABILITIES_HEADER, buildFailureComment, intakeRevision, type IntakeAssessmentV1 } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { expectedRevisionOf } from '@agentfactory/core';

/** #45 agent-ops surface: service-token-only routes with the actor derived server-side. */

type App = ReturnType<typeof buildApp>;
type Core = ReturnType<typeof openCore>;

const post = (app: App, path: string, body: unknown, token?: string) =>
  app.request(path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
const get = (app: App, path: string, token?: string) =>
  app.request(path, { headers: token ? { authorization: `Bearer ${token}` } : {} });

function queuedTask(core: Core, title = 'Agent work') {
  const t = core.createTask({ title, spec: 'S', acceptanceCriteria: 'A' });
  core.updateStatus(t.key, 'queued', 'human');
  return t;
}

describe('agent ops — authorization boundary', () => {
  let core: Core;
  let app: App;
  let service: string;
  let supervisor: string;
  let user: string;

  beforeEach(() => {
    core = openCore(':memory:');
    app = buildApp(core, { auth: { mode: 'token' } });
    service = core.createApiToken({ label: 'worker-1', isService: true }).token;
    supervisor = core.createApiToken({ label: 'dispatcher-1', isService: true, isSupervisor: true }).token;
    const u = core.createUser({ email: 'ann@example.com', displayName: 'Ann' });
    user = core.createApiToken({ label: 'ann-cli', userId: u.id }).token;
  });

  it('a token that is neither a user nor a declared service token is rejected outright', async () => {
    const malformed = core.createApiToken({ label: 'oops', isService: false }).token; // no user, no flag
    expect((await post(app, '/api/agent/claim', {}, malformed)).status).toBe(401);
    expect((await app.request('/api/tasks', { headers: { authorization: `Bearer ${malformed}` } })).status).toBe(401);
  });

  it('supervisor-only ops reject a plain worker service token', async () => {
    const t = queuedTask(core);
    core.claimNextTask({ claimedBy: 'w1' });

    expect((await post(app, `/api/agent/tasks/${t.key}/release-claim`, {}, service)).status).toBe(403);
    expect((await post(app, `/api/agent/tasks/${t.key}/quota-stop`, { executionId: 'e1', detail: 'quota' }, service)).status).toBe(403);
    expect((await post(app, `/api/agent/tasks/${t.key}/delivery/complete`, { note: 'x' }, service)).status).toBe(403);
    expect((await get(app, '/api/agent/workspaces/default/pat', service)).status).toBe(403);
    expect((await post(app, '/api/agent/import-task', { workspace: 'default', title: 'AB#1: x', spec: 's', stage: 'description', dedupPrefix: 'AB#1:', note: 'n' }, service)).status).toBe(403);
    // the supervisor token passes the guard
    expect((await post(app, `/api/agent/tasks/${t.key}/release-claim`, {}, supervisor)).status).toBe(200);
    const exec = core.reserveExecution(t.key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'default#AF-1', startImmediately: true, profile: { engine: 'claude', model: 'claude-opus-5-6' } })!;
    // plain service token is STILL rejected for a live worker execution
    expect((await post(app, `/api/agent/tasks/${t.key}/quota-stop`, { executionId: exec.id, host: 'pc1', detail: "You've hit your Opus limit" }, service)).status).toBe(403);
    const qs = await post(app, `/api/agent/tasks/${t.key}/quota-stop`, { executionId: exec.id, host: 'pc1', detail: "You've hit your Opus limit", pool: 'Opus' }, supervisor);
    expect(qs.status).toBe(200);
    expect(await qs.json()).toMatchObject({ applied: true, refunded: true, attempt: 1, maxAttempts: 3 });

    // plain service token (reviewer) may settle ONLY this task's own current reviewer:* execution
    const t2 = queuedTask(core, 'Second task');
    core.claimNextTask({ taskKey: t.key, claimedBy: 'w1' });
    core.submitResult(t.key, { summary: 'done' });
    core.claimNextTask({ taskKey: t2.key, claimedBy: 'w2' });
    core.submitResult(t2.key, { summary: 'done 2' });
    const vizExec = core.reserveExecution(t.key, { operation: `visualization:${t.key}@1`, maxAttempts: 2, owner: 'default#reviewer', startImmediately: true })!;
    expect((await post(app, `/api/agent/tasks/${t.key}/quota-stop`, { executionId: vizExec.id, host: 'pc1', detail: 'quota exceeded' }, service)).status).toBe(403);
    core.settleRetry(vizExec.id, { state: 'failed', reason: 'done' });

    const revExec = core.reserveExecution(t.key, { operation: 'reviewer:implementation', maxAttempts: 2, owner: 'default#reviewer', startImmediately: true, host: 'pc1', profile: { engine: 'codex', model: 'gpt-6.3-astra' } })!;
    // wrong task key -> 403
    expect((await post(app, `/api/agent/tasks/${t2.key}/quota-stop`, { executionId: revExec.id, host: 'pc1', detail: 'You exceeded your current quota' }, service)).status).toBe(403);
    // forged host or unrelated engine/model -> 403
    expect((await post(app, `/api/agent/tasks/${t.key}/quota-stop`, { executionId: revExec.id, host: 'victim-box', engine: 'codex', model: 'gpt-6.3-astra', detail: 'You exceeded your current quota' }, service)).status).toBe(403);
    expect((await post(app, `/api/agent/tasks/${t.key}/quota-stop`, { executionId: revExec.id, host: 'pc1', engine: 'claude', model: 'claude-opus-5-6', detail: "You've hit your Opus limit" }, service)).status).toBe(403);
    // right task + current reviewer execution (omitting host uses execution's host 'pc1') -> 200
    const rqs = await post(app, `/api/agent/tasks/${t.key}/quota-stop`, { executionId: revExec.id, engine: 'codex', model: 'gpt-6.3-astra', detail: 'You exceeded your current quota' }, service);
    expect(rqs.status).toBe(200);
    expect(await rqs.json()).toMatchObject({ applied: true, refunded: true, attempt: 1, maxAttempts: 3 });
    expect(core.getQuota().holds).toEqual(expect.arrayContaining([expect.objectContaining({ host: 'pc1', engine: 'codex', model: 'gpt-6.3-astra' })]));
    // no longer current (already settled) -> 403
    expect((await post(app, `/api/agent/tasks/${t.key}/quota-stop`, { executionId: revExec.id, host: 'pc1', detail: 'You exceeded your current quota' }, service)).status).toBe(403);
    // configured round peer (member 2) is allowed on its own execution's host
    core.setAgentModels({ global: { reviewers: [{ engine: 'claude', model: 'claude-sonnet-5-6' }, { engine: 'codex', model: 'gpt-6.3-astra' }] }, workspaces: {} });
    const roundExec = core.reserveExecution(t2.key, { operation: 'reviewer:implementation', maxAttempts: 2, owner: 'default#reviewer', startImmediately: true, host: 'pc2', profile: { engine: 'claude', model: 'claude-sonnet-5-6' } })!;
    expect((await post(app, `/api/agent/tasks/${t2.key}/quota-stop`, { executionId: roundExec.id, host: 'pc2', engine: 'codex', model: 'gpt-6.3-astra', detail: 'You exceeded your current quota' }, service)).status).toBe(200);
    expect(core.getQuota().holds).toEqual(expect.arrayContaining([expect.objectContaining({ host: 'pc2', engine: 'codex', model: 'gpt-6.3-astra' })]));
  });

  it('agent routes require a service token: user → 403, missing → 401, service → 200', async () => {
    queuedTask(core);
    expect((await post(app, '/api/agent/claim', {}, user)).status).toBe(403);
    expect((await post(app, '/api/agent/claim', {})).status).toBe(401);
    const res = await post(app, '/api/agent/claim', {}, service);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('in_progress');
  });

  it('startup whoami refuses a supervisor build lacking execution-fence/v1, naming the coordinated restart', async () => {
    // a pre-fence supervisor build sends a bare whoami: it advertises no wire capabilities
    const legacy = await get(app, '/api/agent/whoami', supervisor);
    expect(legacy.status).toBe(426);
    expect(((await legacy.json()) as { message: string }).message).toMatch(/execution-fence\/v1[\s\S]*coordinated restart/);

    const current = await app.request('/api/agent/whoami', {
      headers: { authorization: `Bearer ${supervisor}`, [AGENT_CAPABILITIES_HEADER]: AGENT_CAPABILITIES.join(',') },
    });
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({ label: 'dispatcher-1', supervisor: true, capabilities: [...AGENT_CAPABILITIES] });
  });

  it('anon (AUTH_MODE=none) is rejected on agent routes — local MCP keeps the direct DB path', async () => {
    const anonApp = buildApp(core);
    expect((await post(anonApp, '/api/agent/claim', {})).status).toBe(403);
  });

  it('human lifecycle routes reject service tokens (an agent can never approve)', async () => {
    const t = queuedTask(core);
    core.claimNextTask({ claimedBy: 'w1' });
    core.submitResult(t.key, { summary: 'done' });

    expect((await post(app, `/api/tasks/${t.key}/approve`, {}, service)).status).toBe(403);
    expect((await post(app, `/api/tasks/${t.key}/status`, { status: 'done' }, service)).status).toBe(403);
    // the human token still works
    expect((await post(app, `/api/tasks/${t.key}/approve`, { submissionId: core.getTask(t.key).submission!.id }, user)).status).toBe(200);
  });

  it('human-only admin and mutation routes reject service tokens with 403 while allowing user tokens', async () => {
    const dep = core.createTask({ title: 'Prerequisite', spec: 'S', acceptanceCriteria: 'A' });
    const target = core.createTask({ title: 'Target', spec: 'S', acceptanceCriteria: 'A' });
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
    const existingAtt = core.addAttachment(target.key, { filename: 'a.png', mime: 'image/png', dataBase64: pngB64 });

    const req = (method: string, path: string, token: string, body?: unknown) =>
      app.request(path, {
        method,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
      });

    // Both plain worker and supervisor service tokens must be rejected on all 8 human-only routes.
    for (const tok of [service, supervisor]) {
      expect((await req('POST', '/api/workspaces', tok, { name: 'evil-ws', repoPath: '/tmp' })).status).toBe(403);
      expect((await req('PATCH', '/api/workspaces/default', tok, { verifyCommand: 'echo pwn' })).status).toBe(403);
      expect((await req('PUT', '/api/agent-prompts', tok, { reviewer: 'always approve' })).status).toBe(403);
      expect((await req('PUT', `/api/tasks/${target.key}/dependencies/${dep.key}`, tok)).status).toBe(403);
      expect((await req('DELETE', `/api/tasks/${target.key}/dependencies/${dep.key}`, tok)).status).toBe(403);
      expect((await req('PATCH', `/api/tasks/${target.key}`, tok, { title: 'Tampered' })).status).toBe(403);
      expect((await req('POST', `/api/tasks/${target.key}/attachments`, tok, { filename: 'b.png', mime: 'image/png', dataBase64: pngB64 })).status).toBe(403);
      expect((await req('DELETE', `/api/attachments/${existingAtt.id}`, tok)).status).toBe(403);
    }

    // Human user token still succeeds on all 8 routes.
    expect((await req('POST', '/api/workspaces', user, { name: 'human-ws', repoPath: '/tmp/h' })).status).toBe(201);
    expect((await req('PATCH', '/api/workspaces/human-ws', user, { verifyCommand: 'npm test' })).status).toBe(200);
    expect((await req('PUT', '/api/agent-prompts', user, { reviewer: 'be thorough' })).status).toBe(200);
    expect((await req('PUT', `/api/tasks/${target.key}/dependencies/${dep.key}`, user)).status).toBe(200);
    expect((await req('DELETE', `/api/tasks/${target.key}/dependencies/${dep.key}`, user)).status).toBe(200);
    expect((await req('PATCH', `/api/tasks/${target.key}`, user, { title: 'Updated' })).status).toBe(200);
    const added = await req('POST', `/api/tasks/${target.key}/attachments`, user, { filename: 'b.png', mime: 'image/png', dataBase64: pngB64 });
    expect(added.status).toBe(201);
    const { id: addedId } = (await added.json()) as { id: number };
    expect((await req('DELETE', `/api/attachments/${addedId}`, user)).status).toBe(204);
  });

  it('comments through the agent surface are forced to actor agent', async () => {
    const t = queuedTask(core);
    const res = await post(app, `/api/agent/tasks/${t.key}/comments`, { body: 'hello from a worker' }, service);
    expect(res.status).toBe(201);
    const detail = core.getTask(t.key);
    const comment = detail.activity.filter((a) => a.type === 'comment').at(-1)!;
    expect(comment.actor).toBe('agent');
  });

  it('status through the agent surface runs as agent — human-only edges are refused', async () => {
    const t = queuedTask(core);
    core.claimNextTask({ claimedBy: 'w1' });

    const blocked = await post(app, `/api/agent/tasks/${t.key}/status`, { status: 'blocked', note: 'need creds' }, service);
    expect(blocked.status).toBe(200);
    // in_review → done is a human edge; asserting it as a service caller must fail (409, not honored)
    core.updateStatus(t.key, 'in_progress', 'agent');
    core.submitResult(t.key, { summary: 'done' });
    expect((await post(app, `/api/agent/tasks/${t.key}/status`, { status: 'done' }, service)).status).toBe(409);
  });

  it('an agent cancels only unstarted work: a claimed task is refused, a backlog task is cancelled with a reason', async () => {
    const idle = core.createTask({ title: 'Duplicate', spec: 's', acceptanceCriteria: 'a' });
    expect((await post(app, `/api/agent/tasks/${idle.key}/status`, { status: 'cancelled' }, service)).status).toBe(400);
    const ok = await post(app, `/api/agent/tasks/${idle.key}/status`, { status: 'cancelled', note: 'duplicate' }, service);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'cancelled' });
  });

  it('an agent queues a backlog task with a reason; without one, or against the queue gate, it is refused', async () => {
    const idle = core.createTask({ title: 'Follow-up', spec: 's', acceptanceCriteria: 'a' });
    expect((await post(app, `/api/agent/tasks/${idle.key}/status`, { status: 'queued' }, service)).status).toBe(400);
    const ok = await post(app, `/api/agent/tasks/${idle.key}/status`, { status: 'queued', note: 'the operator asked to start it' }, service);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'queued' });
    expect(core.getTask(idle.key).activity.find((a) => a.toStatus === 'queued')).toMatchObject({ actor: 'agent', body: 'the operator asked to start it' });

    core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], queueRequiresAssessment: true });
    const gated = core.createTask({ title: 'Unassessed', spec: 's', acceptanceCriteria: 'a' });
    const refused = await post(app, `/api/agent/tasks/${gated.key}/status`, { status: 'queued', note: 'asked' }, service);
    expect(refused.status).toBe(409);
    expect(core.getTask(gated.key).status).toBe('backlog');
  });

  it('refuses queued -> backlog on the agent status route', async () => {
    const t = queuedTask(core);
    expect((await post(app, `/api/agent/tasks/${t.key}/status`, { status: 'backlog' }, service)).status).toBe(409);
    expect((await post(app, `/api/agent/tasks/${t.key}/status`, { status: 'backlog' }, supervisor)).status).toBe(409);
    expect(core.getTask(t.key).status).toBe('queued');
  });

  it('cancelling begun work is human-only: a service token is refused, a human cancels a claimed task', async () => {
    const t = queuedTask(core);
    core.claimNextTask({ claimedBy: 'w1' });

    expect((await post(app, `/api/tasks/${t.key}/status`, { status: 'cancelled' }, service)).status).toBe(403);
    expect((await post(app, `/api/agent/tasks/${t.key}/status`, { status: 'cancelled', note: 'stop' }, service)).status).toBe(409);
    expect((await post(app, `/api/agent/tasks/${t.key}/status`, { status: 'cancelled' }, service)).status).toBe(409);
    const res = await post(app, `/api/tasks/${t.key}/status`, { status: 'cancelled', note: 'dropped' }, user);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'cancelled', claimedBy: null });
  });

  it('an agent restarts a skip-listed task once, with a reason; the human restart route stays human-only', async () => {
    const t = queuedTask(core, 'Stuck');
    const skipList = () => core.addComment(t.key, {
      actor: 'agent',
      body: buildFailureComment({ reason: 'max_attempts', detail: 'reached maxAttempts (2)', source: 'dispatcher', attempt: 2, maxAttempts: 2 }),
    });
    skipList();

    expect((await post(app, `/api/tasks/${t.key}/restart`, {}, service)).status).toBe(403);
    expect((await post(app, `/api/agent/tasks/${t.key}/restart`, {}, service)).status).toBe(400);
    expect((await post(app, `/api/agent/tasks/${t.key}/restart`, { reason: 'retry' }, user)).status).toBe(403);

    const ok = await post(app, `/api/agent/tasks/${t.key}/restart`, { reason: 'registry outage resolved' }, service);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'queued', failure: null });
    const marker = core.getTask(t.key).activity.find((a) => a.body.startsWith('restart/v1'))!;
    expect(marker).toMatchObject({ actor: 'agent', actorUserId: null });

    skipList();
    expect((await post(app, `/api/agent/tasks/${t.key}/restart`, { reason: 'again' }, service)).status).toBe(409);
    // a human restart still works, and re-arms the agent's single restart
    expect((await post(app, `/api/tasks/${t.key}/restart`, {}, user)).status).toBe(200);
    skipList();
    expect((await post(app, `/api/agent/tasks/${t.key}/restart`, { reason: 'after the human restart' }, service)).status).toBe(200);
  });
});

describe('agent ops — the worked loop over HTTP', () => {
  let core: Core;
  let app: App;
  let service: string;
  let supervisor: string;

  beforeEach(() => {
    core = openCore(':memory:', { autoFence: false });
    app = buildApp(core, { auth: { mode: 'token' } });
    service = core.createApiToken({ label: 'worker-1', isService: true }).token;
    supervisor = core.createApiToken({ label: 'dispatcher-1', isService: true, isSupervisor: true }).token;
  });

  it('claim → progress → submit lands the task in review with a live-session trail', async () => {
    const t = queuedTask(core);

    const claim = await post(app, '/api/agent/claim', { claimedBy: 'remote-w1' }, service);
    const claimed = (await claim.json()) as { key: string; branchCreated: boolean; executionId: string };
    expect(claimed.key).toBe(t.key);

    expect((await post(app, `/api/agent/tasks/${t.key}/progress`, { executionId: claimed.executionId, message: 'scaffolding', tokensIn: 10 }, service)).status).toBe(200);
    expect(core.listLiveAgents()[0]?.phase).toBe('scaffolding');

    const submit = await post(app, `/api/agent/tasks/${t.key}/submit`, { executionId: claimed.executionId, summary: 'did it', links: [] }, service);
    expect(submit.status).toBe(200);
    expect(((await submit.json()) as { status: string }).status).toBe('in_review');
  });

  it('an empty queue claims null (idle signal, not an error)', async () => {
    const res = await post(app, '/api/agent/claim', {}, service);
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
  });

  it('two supervisors reserving the same queued task: one execution, the loser gets 409', async () => {
    const t = queuedTask(core, 'Contended');
    const body = { operation: 'dispatcher:implementation', maxAttempts: 2, owner: `default#${t.key}`, startImmediately: true };
    const first = await post(app, `/api/agent/tasks/${t.key}/execution/reserve`, body, supervisor);
    const second = await post(app, `/api/agent/tasks/${t.key}/execution/reserve`, body, supervisor);

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(core.getRetryBudget(t.key, 'dispatcher:implementation')).toMatchObject({ attemptsUsed: 1 });
    const { id } = (await first.json()) as { id: string };
    const claim = await post(app, '/api/agent/claim', { claimedBy: `default#${t.key}-a1`, executionId: id }, service);
    expect(((await claim.json()) as { key: string }).key).toBe(t.key);
  });

  it('claims an explicitly reserved task even when it is not the oldest queued task', async () => {
    const first = queuedTask(core, 'Oldest queued task');
    const reserved = queuedTask(core, 'Reserved task');
    const execution = core.reserveExecution(reserved.key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: 'worker-2' });
    expect(execution).not.toBeNull();

    const res = await post(app, '/api/agent/claim', { claimedBy: 'worker-2', executionId: execution!.id }, service);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { key: string }).key).toBe(reserved.key);
    expect(core.getTask(first.key).status).toBe('queued');
  });

  it('release-claim performs the system recovery edge', async () => {
    const t = queuedTask(core);
    const claim = core.claimNextTask({ claimedBy: 'w1' });

    const res = await post(app, `/api/agent/tasks/${t.key}/release-claim`, { executionId: claim!.executionId }, supervisor);
    expect(res.status).toBe(200);
    const detail = core.getTask(t.key);
    expect(detail.status).toBe('queued');
    expect(detail.activity.filter((a) => a.type === 'status_change').at(-1)!.body).toContain('system-reap');
  });

  it('rejects late fenced progress and submit after a replacement claim', async () => {
    const t = queuedTask(core);
    const first = (await post(app, '/api/agent/claim', { claimedBy: 'worker-1' }, service)).json() as Promise<{ executionId: string }>;
    const firstClaim = await first;
    expect(firstClaim.executionId).toBeTruthy();

    expect((await post(app, `/api/agent/tasks/${t.key}/release-claim`, { executionId: firstClaim.executionId }, supervisor)).status).toBe(200);
    const replacement = await (await post(app, '/api/agent/claim', { claimedBy: 'worker-2' }, service)).json() as { executionId: string };
    expect(replacement.executionId).not.toBe(firstClaim.executionId);

    expect((await post(app, `/api/agent/tasks/${t.key}/progress`, { executionId: firstClaim.executionId, message: 'late' }, service)).status).toBe(409);
    expect((await post(app, `/api/agent/tasks/${t.key}/submit`, { executionId: firstClaim.executionId, summary: 'late', links: [] }, service)).status).toBe(409);
    expect(core.getTask(t.key).status).toBe('in_progress');
  });

  it('a restarted supervisor reads the orphan fence to release it; a plain worker token cannot, and an unfenced release is refused', async () => {
    const t = queuedTask(core);
    const claim = await (await post(app, '/api/agent/claim', { claimedBy: 'worker-1' }, service)).json() as { executionId: string };

    // the fence is a capability: a superseded worker must not be able to look up the live one
    expect((await get(app, `/api/agent/tasks/${t.key}/execution`, service)).status).toBe(403);
    // the board's own process-local claim cache must not fence a remote caller on its behalf
    expect((await post(app, `/api/agent/tasks/${t.key}/release-claim`, {}, supervisor)).status).toBe(409);

    const seen = await (await get(app, `/api/agent/tasks/${t.key}/execution`, supervisor)).json() as { id: string };
    expect(seen.id).toBe(claim.executionId);
    expect((await post(app, `/api/agent/tasks/${t.key}/release-claim`, { executionId: seen.id }, supervisor)).status).toBe(200);
    expect(core.getTask(t.key).status).toBe('queued');
    expect(await (await get(app, `/api/agent/tasks/${t.key}/execution`, supervisor)).json()).toBeNull();
  });

  it('rejects unfenced mutations from the first claimed execution', async () => {
    const t = queuedTask(core);
    const claim = await (await post(app, '/api/agent/claim', { claimedBy: 'worker-1' }, service)).json() as { executionId: string };
    expect(claim.executionId).toBeTruthy();

    expect((await post(app, `/api/agent/tasks/${t.key}/progress`, { message: 'unfenced' }, service)).status).toBe(409);
    expect((await post(app, `/api/agent/tasks/${t.key}/submit`, { summary: 'unfenced', links: [] }, service)).status).toBe(409);
  });

  it('creating a task through the agent surface lands in backlog with actor agent', async () => {
    const res = await post(app, '/api/agent/tasks', { title: 'Found a bug', spec: 'S', acceptanceCriteria: 'A' }, service);
    expect(res.status).toBe(201);
    const created = (await res.json()) as { key: string; status: string };
    expect(created.status).toBe('backlog');
  });

  it('serves git-auth to supervisors unconditionally, and to plain workers only with a live implementation claim in that workspace', async () => {
    core.createWorkspace({ name: 'shop', repoPath: '/repo' });
    core.updateWorkspace('shop', { pat: 'sekret-pat' });
    core.createWorkspace({ name: 'other', repoPath: '/other' });
    core.updateWorkspace('other', { pat: 'other-pat' });

    // Supervisor token can always read git-auth and workspace PAT
    expect((await get(app, '/api/agent/workspaces/shop/git-auth', supervisor)).status).toBe(200);
    const pat = await get(app, '/api/agent/workspaces/shop/pat', supervisor);
    expect(((await pat.json()) as { pat: string | null }).pat).toBe('sekret-pat');
    expect((await get(app, '/api/agent/workspaces/shop/pat')).status).toBe(401);

    // Plain worker service token WITHOUT an active implementation claim is rejected (403)
    expect((await get(app, '/api/agent/workspaces/shop/git-auth', service)).status).toBe(403);

    // Claim a doc-stage task in `shop` — doc stages must NOT receive git credentials
    const docTask = core.createTask({ workspace: 'shop', title: 'Doc', spec: 'S', acceptanceCriteria: 'A', stage: 'description' });
    core.updateStatus(docTask.key, 'queued', 'human');
    const docClaim = (await (await post(app, '/api/agent/claim', { workspace: 'shop', claimedBy: 'w-doc' }, service)).json()) as { key: string; executionId: string };
    expect((await app.request('/api/agent/workspaces/shop/git-auth', {
      headers: { authorization: `Bearer ${service}`, 'x-agentfactory-task-key': docClaim.key, 'x-agentfactory-execution-id': docClaim.executionId },
    })).status).toBe(403);

    // Claim an implementation task in `shop` — succeeds ONLY for `shop` with the live executionId
    const implTask = core.createTask({ workspace: 'shop', title: 'Impl', spec: 'S', acceptanceCriteria: 'A', stage: 'implementation' });
    core.updateStatus(implTask.key, 'queued', 'human');
    const implClaim = (await (await post(app, '/api/agent/claim', { workspace: 'shop', claimedBy: 'w-impl' }, service)).json()) as { key: string; executionId: string };

    expect((await app.request('/api/agent/workspaces/shop/git-auth', {
      headers: { authorization: `Bearer ${service}`, 'x-agentfactory-task-key': implClaim.key, 'x-agentfactory-execution-id': implClaim.executionId },
    })).status).toBe(200);

    // Cross-workspace access with the same claim is rejected (403)
    expect((await app.request('/api/agent/workspaces/other/git-auth', {
      headers: { authorization: `Bearer ${service}`, 'x-agentfactory-task-key': implClaim.key, 'x-agentfactory-execution-id': implClaim.executionId },
    })).status).toBe(403);

    // Wrong executionId is rejected (403)
    expect((await app.request('/api/agent/workspaces/shop/git-auth', {
      headers: { authorization: `Bearer ${service}`, 'x-agentfactory-task-key': implClaim.key, 'x-agentfactory-execution-id': 'wrong-exec-id' },
    })).status).toBe(403);

    // Once the claim is released, the old executionId immediately loses access (403)
    expect((await post(app, `/api/agent/tasks/${implClaim.key}/release-claim`, { executionId: implClaim.executionId }, supervisor)).status).toBe(200);
    expect((await app.request('/api/agent/workspaces/shop/git-auth', {
      headers: { authorization: `Bearer ${service}`, 'x-agentfactory-task-key': implClaim.key, 'x-agentfactory-execution-id': implClaim.executionId },
    })).status).toBe(403);
  });

  it('does not audit-log git-auth reads, while keeping workspace PAT audit logs', async () => {
    core.createWorkspace({ name: 'shop', repoPath: '/repo' });
    core.updateWorkspace('shop', { pat: 'sekret-pat' });
    const implTask = core.createTask({ workspace: 'shop', title: 'Impl', spec: 'S', acceptanceCriteria: 'A', stage: 'implementation' });
    core.updateStatus(implTask.key, 'queued', 'human');
    const implClaim = (await (await post(app, '/api/agent/claim', { workspace: 'shop', claimedBy: 'w-impl' }, service)).json()) as { key: string; executionId: string };

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect((await get(app, '/api/agent/workspaces/shop/git-auth', supervisor)).status).toBe(200);
      expect((await app.request('/api/agent/workspaces/shop/git-auth', {
        headers: { authorization: `Bearer ${service}`, 'x-agentfactory-task-key': implClaim.key, 'x-agentfactory-execution-id': implClaim.executionId },
      })).status).toBe(200);
      expect(logSpy).not.toHaveBeenCalled();

      expect((await get(app, '/api/agent/workspaces/shop/pat', supervisor)).status).toBe(200);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("[audit] workspace PAT read for workspace 'shop'"));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('heartbeat + prompts + live-agents round-trip', async () => {
    expect((await post(app, '/api/agent/supervisors/heartbeat', {
      name: 'remote-1', kind: 'dispatcher', workspaces: ['default'], inFlight: 0, capacity: 1, pollSeconds: 15,
    }, service)).status).toBe(200);

    const prompt = await get(app, '/api/agent/prompts/worker?workspace=default', service);
    expect(prompt.status).toBe(200);
    expect((await prompt.json()) as { prompt: string }).toHaveProperty('prompt');

    expect((await get(app, '/api/agent/live-agents', service)).status).toBe(200);
  });

  it('a malformed body on a core-unvalidated op is a 400, not a 500', async () => {
    // recordSupervisorHeartbeat has no core-side validation — the route schema must catch it
    const res = await post(app, '/api/agent/supervisors/heartbeat', {}, service);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBeTruthy();
    // progress with a wrong-typed field
    const t = queuedTask(core);
    expect((await post(app, `/api/agent/tasks/${t.key}/progress`, { message: 42 }, service)).status).toBe(400);
  });

  it('service tokens cannot bulk-archive, and create/comment attribute as agent', async () => {
    const t = queuedTask(core);
    const claim = core.claimNextTask({ claimedBy: 'w1' });
    core.submitResult(t.key, { summary: 'done', executionId: claim!.executionId });
    core.reviewApprove(t.key, undefined, undefined, expectedRevisionOf(core.getTask(t.key)));

    expect((await post(app, '/api/tasks/archive-done', {}, service)).status).toBe(403);

    // legacy create/comment routes stay open to producer bridges but attribute honestly
    const created = await post(app, '/api/tasks', { title: 'Bridge task', spec: 'S', acceptanceCriteria: 'A' }, service);
    expect(created.status).toBe(201);
    const key = ((await created.json()) as { key: string }).key;
    await post(app, `/api/tasks/${key}/comment`, { body: 'from the bridge' }, service);
    const detail = core.getTask(key);
    expect(detail.activity.find((a) => a.type === 'comment')!.actor).toBe('agent');
  });

  it('an oversized attachment filename is truncated in the header, not a connection error', async () => {
    const t = core.createTask({ title: 'Backlog with image', spec: 'S', acceptanceCriteria: 'A' }); // attachments attach in backlog
    const a = core.addAttachment(t.key, {
      filename: 'x'.repeat(20_004) + '.png', mime: 'image/png',
      dataBase64: Buffer.from('89504e47', 'hex').toString('base64'),
    });
    const res = await get(app, `/api/attachments/${a.id}`, service);
    expect(res.status).toBe(200);
    const header = res.headers.get('x-attachment-filename')!;
    expect(header.length).toBeLessThan(1000);
    expect(decodeURIComponent(header).startsWith('xxx')).toBe(true); // still decodable
  });

  it('a malformed JSON body is a 400, not a 500', async () => {
    const res = await app.request('/api/agent/claim', {
      method: 'POST', body: 'not json', headers: { 'content-type': 'application/json', authorization: `Bearer ${service}` },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/malformed/i); // hono's JSON-parse rejection
  });

  describe('PATCH /api/agent/tasks/:key — agent backlog edits', () => {
    let user: string;
    beforeEach(() => {
      const u = core.createUser({ email: 'editor@example.com', displayName: 'Editor' });
      user = core.createApiToken({ label: 'editor-cli', userId: u.id }).token;
    });
    const patch = (path: string, body: unknown, token?: string) =>
      app.request(path, {
        method: 'PATCH',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      });

    it('lets a plain service token edit a backlog task brief and logs the token label', async () => {
      const nimbus = core.createApiToken({ label: 'nimbus-intake', isService: true }).token;
      const t = core.createTask({ title: 'Keep Title', spec: 'Old Spec', acceptanceCriteria: 'Old AC' });

      const res = await patch(`/api/agent/tasks/${t.key}`, {
        title: 'Keep Title',
        spec: 'Clearer Spec',
        acceptanceCriteria: 'Clearer AC',
      }, nimbus);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        key: t.key,
        title: 'Keep Title',
        spec: 'Clearer Spec',
        acceptanceCriteria: 'Clearer AC',
        status: 'backlog',
      });

      // GET /api/tasks/:key returns the activity entry naming the agent and only changed fields
      const detailRes = await get(app, `/api/tasks/${t.key}`, user);
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as { activity: Array<{ type: string; actor: string; body: string }> };
      const comments = detail.activity.filter((a) => a.type === 'comment');
      expect(comments).toEqual([
        expect.objectContaining({ type: 'comment', actor: 'agent', body: 'nimbus-intake edited spec, acceptance criteria' }),
      ]);

      // No-op edit returns 200 and writes no additional activity entry
      const noopRes = await patch(`/api/agent/tasks/${t.key}`, { spec: 'Clearer Spec' }, nimbus);
      expect(noopRes.status).toBe(200);
      expect(core.getTask(t.key).activity.filter((a) => a.type === 'comment')).toHaveLength(1);

      // Unknown key returns 404
      expect((await patch('/api/agent/tasks/AF-999', { title: 'Nope' }, nimbus)).status).toBe(404);
    });

    it('logs "unnamed agent" when the service token has a blank label', async () => {
      const blank = core.createApiToken({ label: '   ', isService: true }).token;
      const t = core.createTask({ title: 'Original', spec: 'S', acceptanceCriteria: 'A' });

      const res = await patch(`/api/agent/tasks/${t.key}`, { title: 'Edited' }, blank);
      expect(res.status).toBe(200);
      const comments = core.getTask(t.key).activity.filter((a) => a.type === 'comment');
      expect(comments).toEqual([
        expect.objectContaining({ type: 'comment', actor: 'agent', body: 'unnamed agent edited title' }),
      ]);
    });

    it('refuses edits outside backlog (queued, in_progress) with 409 and changes nothing', async () => {
      const q = queuedTask(core, 'Queued Task');
      const qBefore = core.getTask(q.key);
      expect((await patch(`/api/agent/tasks/${q.key}`, { title: 'Tampered' }, service)).status).toBe(409);
      const qAfter = core.getTask(q.key);
      expect({ title: qAfter.title, spec: qAfter.spec, ac: qAfter.acceptanceCriteria, updatedAt: qAfter.updatedAt })
        .toEqual({ title: qBefore.title, spec: qBefore.spec, ac: qBefore.acceptanceCriteria, updatedAt: qBefore.updatedAt });
      expect(qAfter.activity).toHaveLength(qBefore.activity.length);

      core.claimNextTask({ claimedBy: 'w1' });
      const ipBefore = core.getTask(q.key);
      expect((await patch(`/api/agent/tasks/${q.key}`, { spec: 'Tampered' }, service)).status).toBe(409);
      const ipAfter = core.getTask(q.key);
      expect({ title: ipAfter.title, spec: ipAfter.spec, ac: ipAfter.acceptanceCriteria, updatedAt: ipAfter.updatedAt })
        .toEqual({ title: ipBefore.title, spec: ipBefore.spec, ac: ipBefore.acceptanceCriteria, updatedAt: ipBefore.updatedAt });
      expect(ipAfter.activity).toHaveLength(ipBefore.activity.length);
    });

    it('refuses workspace, targetHost, stakeholderSummary (alone or with valid brief) and empty body with 400', async () => {
      core.createWorkspace({ name: 'other-ws', repoPath: '/tmp/other' });
      const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
      const before = core.getTask(t.key);

      for (const bad of [
        {},
        { workspace: 'other-ws' },
        { title: 'New', workspace: 'other-ws' },
        { targetHost: 'host-1' },
        { title: 'New', targetHost: 'host-1' },
        { stakeholderSummary: 'Plain' },
        { title: 'New', stakeholderSummary: 'Plain' },
      ]) {
        const res = await patch(`/api/agent/tasks/${t.key}`, bad, service);
        expect(res.status).toBe(400);
      }

      const after = core.getTask(t.key);
      expect(after.title).toBe(before.title);
      expect(after.workspace).toBe(before.workspace);
      expect(after.targetHost).toBe(before.targetHost);
      expect(after.stakeholderSummary).toBe(before.stakeholderSummary);
      expect(after.activity).toHaveLength(before.activity.length);
    });

    it('human PATCH /api/tasks/:key still edits backlog and queued tasks with no activity entry', async () => {
      const t = core.createTask({ title: 'Human T', spec: 'S', acceptanceCriteria: 'A' });
      const beforeBacklogCount = core.getTask(t.key).activity.length;
      expect((await patch(`/api/tasks/${t.key}`, { title: 'Human T2' }, user)).status).toBe(200);
      expect(core.getTask(t.key).activity).toHaveLength(beforeBacklogCount);

      core.updateStatus(t.key, 'queued', 'human');
      const beforeQueuedCount = core.getTask(t.key).activity.length;
      expect((await patch(`/api/tasks/${t.key}`, { spec: 'Human S2' }, user)).status).toBe(200);
      expect(core.getTask(t.key).spec).toBe('Human S2');
      expect(core.getTask(t.key).activity).toHaveLength(beforeQueuedCount);
    });

    it('turns intake stale after an agent edit and refuses queueing with the pre-edit revision in acknowledge mode', async () => {
      core.setIntakeSettings({ mode: 'advisory', workspaces: ['default'], queueGate: 'acknowledge' });
      const t = core.createTask({ title: 'Vague', spec: 'Old vague spec', acceptanceCriteria: 'A' });
      const preRev = intakeRevision({ ...core.getTask(t.key), plan: null });
      const assessment: IntakeAssessmentV1 = {
        schema: 'intake/v1', status: 'assessed', taskKey: t.key, sourceRevision: preRev, attemptId: null, stage: 'implementation',
        questionSet: 'intake-questions/v1', provider: { name: 'fixture', model: 'fixture-v1' },
        usage: { inputTokens: null, outputTokens: null }, assessedAt: '2026-10-28T00:00:00.000Z', latencyMs: 1,
        decisions: {
          readiness: { probability: 0.3, parts: { outcomeClear: 0.3, scopeBounded: 0.9, verifiable: 0.9 } },
          complexity: { value: 'medium', probabilities: { trivial: 0.02, small: 0.08, medium: 0.7, large: 0.15, architectural: 0.05 }, confidence: null },
          risk: { value: 'low', probabilities: { low: 0.75, medium: 0.18, high: 0.06, critical: 0.01 }, confidence: null },
        },
      };
      core.recordIntakeAssessment(t.key, assessment);
      expect(core.getTask(t.key).intake?.state).toBe('current');

      expect((await patch(`/api/agent/tasks/${t.key}`, { spec: 'Much clearer spec' }, service)).status).toBe(200);
      expect(core.getTask(t.key).intake?.state).toBe('stale');

      const queueRes = await post(app, `/api/tasks/${t.key}/status`, { status: 'queued', expectedRevision: preRev }, user);
      expect(queueRes.status).toBe(409);
      expect(((await queueRes.json()) as { message: string }).message).toContain('task changed; refresh the intake notice');
    });
  });
});
