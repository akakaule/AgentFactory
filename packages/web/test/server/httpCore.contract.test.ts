import { describe, it, expect, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { openDb, runMigrations, createCore, openCore, createHttpCore, readDaysUsage, buildVersion, NotFoundError, InvalidTransitionError, ValidationError, type HttpCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { mountStatic } from '../../server/static.js';

/**
 * #45 acceptance: createHttpCore against an in-process buildApp(core) behaves like the local core —
 * same results, same typed errors. This is the contract the remote MCP server and board-mode
 * supervisors depend on.
 */

type Core = ReturnType<typeof openCore>;

describe('createHttpCore ⇄ buildApp contract', () => {
  let core: Core;
  let http: HttpCore;
  let token: string;

  beforeEach(() => {
    core = openCore(':memory:');
    const app = buildApp(core, { auth: { mode: 'token' } });
    // supervisor-scoped: the contract covers the full HttpCore surface incl. release/PAT ops
    token = core.createApiToken({ label: 'remote-supervisor', isService: true, isSupervisor: true }).token;
    http = createHttpCore('http://board', token, {
      fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
    });
  });

  it('preserves dispatched task and stage constraints over HTTP', async () => {
    const first = core.createTask({ title: 'First', spec: 's', acceptanceCriteria: 'a' });
    const plan = core.createTask({ title: 'Plan', spec: 's', acceptanceCriteria: 'a', stage: 'plan' });
    core.updateStatus(first.key, 'queued', 'human');
    core.updateStatus(plan.key, 'queued', 'human');
    expect(await http.claimNextTask({ taskKey: plan.key, stage: 'implementation' })).toBeNull();
    expect((await http.claimNextTask({ taskKey: plan.key, stage: 'plan' }))?.key).toBe(plan.key);
    expect(core.getTask(first.key).status).toBe('queued');
  });

  it('lists, reserves and records an early draft pull request, for a supervisor only', async () => {
    core = openCore(':memory:', { resolveOrigin: () => 'https://github.com/acme/widgets.git' });
    const app = buildApp(core, { auth: { mode: 'token' } });
    const client = (isSupervisor: boolean) => createHttpCore('http://board', core.createApiToken({ label: `s-${isSupervisor}`, isService: true, isSupervisor }).token, {
      fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
    });
    core.updateWorkspace('default', { draftAtReview: true });
    const t = core.createTask({ title: 'T', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(t.key, { summary: 'done', revision: { headSha: 'a'.repeat(40), baseSha: null, source: 'origin' } });

    const http = client(true);
    const work = await http.listEarlyPrWork();
    expect(work).toEqual(core.listEarlyPrWork());
    const submissionId = core.getTask(t.key).submission!.id;
    const { mark } = await http.reserveEarlyPr(t.key, submissionId);
    await http.recordEarlyPr(t.key, { mark, state: 'open', prId: '#43', prUrl: 'https://github.com/acme/widgets/pull/43' });
    expect(await http.listEarlyPrWork()).toEqual([expect.objectContaining({ action: 'watch', key: t.key, submissionId })]);
    await expect(http.reserveEarlyPr(t.key, submissionId)).rejects.toBeInstanceOf(InvalidTransitionError);

    core.reviewApprove(t.key, null, null, { submissionId, headSha: 'a'.repeat(40) });
    expect(await http.listEarlyPrWork()).toEqual([expect.objectContaining({ action: 'ready', key: t.key, mark, prId: '#43', approvedHeadSha: 'a'.repeat(40) })]);
    const legacy = await app.request('http://board/api/agent/early-prs?watch=1', { headers: { authorization: `Bearer ${core.createApiToken({ label: 'old', isService: true, isSupervisor: true }).token}` } });
    expect(await legacy.json()).toEqual([]);
    await http.recordEarlyPr(t.key, { mark, state: 'left', readyHead: 'a'.repeat(40) });
    await expect(http.recordEarlyPr(t.key, { mark, state: 'left', readyHead: 'a'.repeat(40) })).rejects.toBeInstanceOf(InvalidTransitionError);
    await http.recordEarlyPr(t.key, { mark, state: 'left', note: 'Early draft PR #43 could not be set ready, mark it ready on GitHub (the GitHub token lacks permission).' });
    expect(core.getTask(t.key).activity.filter((a) => a.type === 'comment' && a.body.includes('could not be set ready'))).toHaveLength(1);

    const plain = client(false);
    await expect(plain.listEarlyPrWork()).rejects.toThrow(/403/);
    await expect(plain.reserveEarlyPr(t.key, submissionId)).rejects.toThrow(/403/);
    await expect(plain.recordEarlyPr(t.key, { mark, state: 'closed' })).rejects.toThrow(/403/);
  });

  it('claims, narrates, and submits a task exactly like a local core', async () => {
    const t = core.createTask({ title: 'Remote work', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');

    const claim = await http.claimNextTask({ claimedBy: 'remote-1' });
    expect(claim?.key).toBe(t.key);
    expect(claim?.status).toBe('in_progress');
    expect(claim?.branchCreated).toBe(true);

    await http.reportProgress(t.key, { message: 'working' });
    await http.addComment(t.key, { actor: 'agent', body: 'halfway' });
    await http.touchAgentSession(t.key);

    const detail = await http.submitResult(t.key, { summary: 'done', links: [{ kind: 'branch', label: 'feature/x', url: 'http://x' }] });
    expect(detail.status).toBe('in_review');
    expect(detail.resultSummary).toBe('done');

    // the same rows are visible to the local core — one DB, one truth
    expect(core.getTask(t.key).status).toBe('in_review');
  });

  it('records and reads back a runner verification exactly like a local core', async () => {
    const t = core.createTask({ title: 'Verified', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');
    const claim = (await http.claimNextTask({ claimedBy: 'remote-1' }))!;
    const input = {
      executionId: claim.executionId, status: 'failed' as const, exitCode: 1, command: 'npm test',
      headBefore: 'abc', headAfter: 'abc', cleanBefore: true, cleanAfter: true, log: 'x', truncated: false,
    };

    const recorded = await http.recordVerification(t.key, input);
    expect(recorded).toEqual(core.latestVerification(t.key, claim.executionId));
    expect(await http.latestVerification(t.key, claim.executionId)).toEqual(recorded);
    expect(recorded).toMatchObject({ ...input, submissionId: null, validForRevision: null });
    expect(await http.latestVerification(t.key, 'no-such-execution')).toBeNull();
    const run = await http.recordVerification(t.key, { ...input, base: { sha: 'b'.repeat(40), installCommand: null, setup: [] } });
    const based = await http.recordBaseCheck(t.key, { executionId: claim.executionId, verificationId: run.id, outcome: 'failed', exitCode: 1, log: 'b' });
    expect(based.base).toMatchObject({ outcome: 'failed', exitCode: 1, log: 'b' });
    expect(await http.latestVerification(t.key, claim.executionId)).toEqual(based);
    await expect(http.recordVerification(t.key, { ...input, status: 'ok' } as never)).rejects.toBeInstanceOf(ValidationError);
  });

  it('an empty queue resolves null', async () => {
    expect(await http.claimNextTask()).toBeNull();
  });

  it('completes a merged blocked delivery over HTTP and preserves the stale-observation guard', async () => {
    const task = core.createTask({ title: 'Delivery repair', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(task.key, 'queued', 'human');
    const claim = core.claimNextTask({ claimedBy: 'repair-worker' })!;
    core.submitResult(task.key, { summary: 'done' });
    core.updateStatus(task.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(task.key).submission!.id });
    core.beginDelivery(task.key, { provider: 'github', branch: claim.branch! });
    core.failDelivery(task.key, { reason: 'ci_failed', detail: 'formatting' });
    core.claimNextTask({ claimedBy: 'repair-worker' });
    core.updateStatus(task.key, 'blocked', 'agent', 'setup failed');
    const before = core.getTask(task.key);
    const expected = { status: before.status, branch: before.delivery!.branch,
      prUrl: before.delivery!.prUrl, stateChangedAt: before.delivery!.stateChangedAt };
    const observation = { expected, prUrl: 'https://github.com/acme/widgets/pull/42', prId: '#42',
      prState: 'merged' as const, checksState: 'failing' as const, failing: [{ name: 'verify', url: null }] };
    expect((await http.recordDeliveryCheck(task.key, observation)).changed).toBe(true);
    expect((await http.getTask(task.key)).status).toBe('done');
    // Old poll still has a null PR URL. It must not overwrite the observation just stored.
    expect(await http.recordDeliveryCheck(task.key, { ...observation, prState: 'open' })).toMatchObject({ skipped: true });
    expect((await http.getTask(task.key)).delivery?.prState).toBe('merged');
  });

  it('keeps missing required checks and the ciMode of a delivery check over HTTP', async () => {
    const task = core.createTask({ title: 'Required checks', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(task.key, 'queued', 'human');
    const claim = core.claimNextTask({ claimedBy: 'worker' })!;
    core.submitResult(task.key, { summary: 'done', revision: { headSha: 'a'.repeat(40), source: 'origin' } });
    core.updateStatus(task.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(task.key).submission!.id });
    const seeded = await http.beginDelivery(task.key, { provider: 'github', branch: claim.branch! });
    const expected = { status: 'delivering' as const, branch: seeded.branch, prUrl: seeded.prUrl, stateChangedAt: seeded.stateChangedAt };
    await http.recordDeliveryCheck(task.key, { expected, prUrl: 'https://github.com/acme/widgets/pull/42', prId: '#42',
      prState: 'open', checksState: 'pending', ciMode: 'required', failing: [{ name: 'build', url: null, missing: true }] });
    expect((await http.getTask(task.key)).delivery).toMatchObject({ checksState: 'pending', ciMode: 'required',
      failing: [{ name: 'build', url: null, missing: true }] });
  });

  it('carries the merge time over HTTP, so a pull request merged before the reopening does not complete the task', async () => {
    const task = core.createTask({ title: 'Reopened', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(task.key, 'queued', 'human');
    core.updateStatus(task.key, 'cancelled', 'human');
    core.updateStatus(task.key, 'queued', 'human');
    const claim = core.claimNextTask({ claimedBy: 'worker' })!;
    core.submitResult(task.key, { summary: 'done', revision: { headSha: 'a'.repeat(40), source: 'origin' } });
    core.updateStatus(task.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(task.key).submission!.id });
    await http.beginDelivery(task.key, { provider: 'github', branch: claim.branch! });
    const merged = { prUrl: 'https://github.com/acme/widgets/pull/42', prId: '#42', prState: 'merged' as const, checksState: 'passing' as const, failing: [], headSha: 'b'.repeat(40) };
    expect(await http.recordDeliveryCheck(task.key, { ...merged, mergedAt: '2020-01-01T00:00:00Z' })).toMatchObject({ skipped: true });
    expect(await http.getTask(task.key)).toMatchObject({ status: 'delivering', delivery: { prUrl: null, spentPrs: ['#42'] } });
  });

  it('records a failed provider check over HTTP as unknown revision freshness', async () => {
    const task = core.createTask({ title: 'Delivery outage', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(task.key, 'queued', 'human');
    const claim = core.claimNextTask({ claimedBy: 'worker' })!;
    core.submitResult(task.key, { summary: 'done', revision: { headSha: 'a'.repeat(40), source: 'origin' } });
    core.updateStatus(task.key, 'delivering', 'human', null, undefined, undefined, { submissionId: core.getTask(task.key).submission!.id });
    const seeded = await http.beginDelivery(task.key, { provider: 'github', branch: claim.branch! });
    const episode = { status: 'delivering' as const, branch: seeded.branch, prUrl: seeded.prUrl, stateChangedAt: seeded.stateChangedAt };
    // a failure fenced to another episode or submission is ignored; the current one is recorded
    expect(await http.recordDeliveryCheckFailure(task.key, { error: 'GitHub 503', expected: { ...episode, stateChangedAt: '1970-01-01T00:00:00.000Z' } })).toEqual({ recorded: false });
    expect(await http.recordDeliveryCheckFailure(task.key, { error: 'GitHub 503', expected: episode, submissionId: (seeded.submissionId ?? 0) + 1 })).toEqual({ recorded: false });
    expect(await http.recordDeliveryCheckFailure(task.key, { error: 'GitHub 503', expected: episode, submissionId: seeded.submissionId ?? null })).toEqual({ recorded: true });
    expect((await http.getTask(task.key)).submission).toMatchObject({ freshness: 'unknown', lastObservation: { source: 'provider', error: 'GitHub 503' } });
  });

  it('issues revision read tickets over HTTP: a late answer under an older ticket cannot overwrite a newer git observation', async () => {
    const A = 'a'.repeat(40), B = 'b'.repeat(40);
    const task = core.createTask({ title: 'Read tickets', spec: 's', acceptanceCriteria: 'a' });
    core.updateStatus(task.key, 'queued', 'human');
    const claim = core.claimNextTask({ claimedBy: 'worker' })!;
    const sub = core.submitResult(task.key, { summary: 'done', revision: { headSha: A, source: 'origin' } }).submission!;
    core.updateStatus(task.key, 'delivering', 'human', null, undefined, undefined, { submissionId: sub.id });
    const seeded = await http.beginDelivery(task.key, { provider: 'github', branch: claim.branch! });
    const episode = { status: 'delivering' as const, branch: seeded.branch, prUrl: seeded.prUrl, stateChangedAt: seeded.stateChangedAt };
    const ticket = await http.issueRevisionReadTicket(task.key, sub.id); // taken before the provider request ...
    expect(ticket).toEqual({ submissionId: sub.id, ticket: expect.any(Number) });
    const git = core.issueRevisionReadTicket(task.key, sub.id)!; // ... a git read starts later and sees the push
    core.observeRevision(task.key, { submissionId: sub.id, headSha: B, source: 'git', readTicket: git.ticket });
    const aheadStart = new Date(Date.now() + 60_000).toISOString(); // the watcher's clock runs ahead: irrelevant
    expect(await http.recordDeliveryCheckFailure(task.key, { error: 'GitHub 503', expected: episode, submissionId: sub.id, readStartedAt: aheadStart, readTicket: ticket! })).toEqual({ recorded: false });
    await http.recordDeliveryCheck(task.key, { expected: episode, prUrl: null, prId: null, prState: 'not_found', checksState: 'unknown', failing: [], headSha: A, readStartedAt: aheadStart, readTicket: ticket! });
    expect((await http.getTask(task.key)).submission).toMatchObject({ freshness: 'stale', lastObservation: { headSha: B, source: 'git', error: null } });
    // a fresh ticket records
    const next = await http.issueRevisionReadTicket(task.key, sub.id);
    const d = (await http.getTask(task.key)).delivery!;
    expect(await http.recordDeliveryCheckFailure(task.key, { error: 'GitHub 503', expected: { ...episode, stateChangedAt: d.stateChangedAt }, submissionId: sub.id, readTicket: next! })).toEqual({ recorded: true });
  });

  it('read tickets are supervisor-gated', async () => {
    const task = core.createTask({ title: 'Gate', spec: 's', acceptanceCriteria: 'a' });
    const plain = core.createApiToken({ label: 'plain', isService: true }).token;
    const app = buildApp(core, { auth: { mode: 'token' } });
    const res = await app.request(`http://board/api/agent/tasks/${task.key}/revision/read-ticket`, {
      method: 'POST', headers: { authorization: `Bearer ${plain}`, 'content-type': 'application/json' }, body: '{}',
    });
    expect(res.status).toBe(403);
  });

  it('early-prs hides watch work from older watchers without ?watch=1, and submission checks round-trip over HTTP (supervisor-gated)', async () => {
    const A = 'a'.repeat(40);
    const ghCore = openCore(':memory:', { resolveOrigin: () => 'https://github.com/acme/widgets.git' });
    ghCore.updateWorkspace('default', { draftAtReview: true, requiredChecks: ['ci'] });
    const app = buildApp(ghCore, { auth: { mode: 'token' } });
    const sup = ghCore.createApiToken({ label: 'watcher', isService: true, isSupervisor: true }).token;
    const plain = ghCore.createApiToken({ label: 'worker', isService: true }).token;
    const ghHttp = createHttpCore('http://board', sup, { fetchImpl: (u, i) => Promise.resolve(app.request(String(u), i)) });

    const task = ghCore.createTask({ title: 'CI over HTTP', spec: 's', acceptanceCriteria: 'a' });
    ghCore.updateStatus(task.key, 'queued', 'human');
    ghCore.claimNextTask({ claimedBy: 'w' });
    const sub = ghCore.submitResult(task.key, { summary: 'done', revision: { headSha: A, source: 'origin' } }).submission!;
    const r = await ghHttp.reserveEarlyPr(task.key, sub.id);
    await ghHttp.recordEarlyPr(task.key, { mark: r.mark, state: 'open', prId: '#41', prUrl: 'https://github.com/acme/widgets/pull/41' });

    // Older watcher omits ?watch=1 -> receives no watch work
    const oldRes = await app.request('http://board/api/agent/early-prs', { headers: { authorization: `Bearer ${sup}` } });
    expect(await oldRes.json()).toEqual([]);

    // Newer watcher (httpCore sends ?watch=1) -> receives watch work
    expect(await ghHttp.listEarlyPrWork()).toEqual([expect.objectContaining({ action: 'watch', key: task.key, submissionId: sub.id, headSha: A })]);

    // Supervisor-gated
    const denied = await app.request(`http://board/api/agent/tasks/${task.key}/submission-checks/ticket`, {
      method: 'POST', headers: { authorization: `Bearer ${plain}`, 'content-type': 'application/json' }, body: JSON.stringify({ submissionId: sub.id }),
    });
    expect(denied.status).toBe(403);

    // Round-trip ticket + record
    const ticket = await ghHttp.issueSubmissionCheckTicket(task.key, sub.id);
    expect(ticket).toEqual({ submissionId: sub.id, ticket: 1 });
    expect(await ghHttp.recordSubmissionChecks(task.key, {
      submissionId: sub.id, commitSha: A, state: 'passed', suitesComplete: true,
      checks: [{ name: 'ci', outcome: 'success' }], ticket: ticket!.ticket,
    })).toEqual({ recorded: true, changed: true });
    expect(ghCore.lookAtReview(task.key, null).lines).toContainEqual({ label: 'Tests', text: 'passed (CI): ci' });
    ghCore.close();
  });

  it('reads round-trip: listTasks filters, getTask, listWorkspaces', async () => {
    core.createWorkspace({ name: 'shop', repoPath: '/repo' });
    const a = core.createTask({ title: 'A', spec: 'S', acceptanceCriteria: 'A', workspace: 'shop' });
    core.updateStatus(a.key, 'queued', 'human');
    core.createTask({ title: 'B', spec: 'S', acceptanceCriteria: 'A' });

    expect((await http.listTasks({ status: 'queued', workspace: 'shop' })).map((t) => t.key)).toEqual([a.key]);
    expect((await http.getTask(a.key)).title).toBe('A');
    expect((await http.listWorkspaces()).map((w) => w.name)).toContain('shop');
  });

  it('surfaces core errors as the same typed errors', async () => {
    await expect(http.getTask('AF-9999')).rejects.toBeInstanceOf(NotFoundError);
    await expect(http.releaseClaim('AF-9999')).rejects.toBeInstanceOf(NotFoundError);

    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    await expect(http.releaseClaim(t.key)).rejects.toBeInstanceOf(InvalidTransitionError); // backlog, not in_progress
    await expect(http.updateStatus(t.key, 'done', 'agent')).rejects.toBeInstanceOf(InvalidTransitionError);
    await expect(http.createTask({ title: '', spec: '' } as never)).rejects.toBeInstanceOf(ValidationError);
  });

  it('carries the host over HTTP: a remote heartbeat and a remote claim both land with it', async () => {
    await http.recordSupervisorHeartbeat({ name: 'remote-d', kind: 'dispatcher', workspaces: ['default'], inFlight: 0, capacity: 1, pollSeconds: 15, host: 'agentvm01' });
    expect(core.listSupervisors().find((s) => s.name === 'remote-d')?.host).toBe('agentvm01');

    const t = core.createTask({ title: 'Remote work', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');
    await http.claimNextTask({ claimedBy: 'remote-1', host: 'agentvm01' });
    expect(core.listLiveAgents().find((a) => a.key === t.key)?.host).toBe('agentvm01');
    expect((await http.listLiveAgents()).find((a) => a.key === t.key)?.host).toBe('agentvm01');
  });

  it('supervisor surface: heartbeat, prompt, git-auth, PAT, release', async () => {
    core.createWorkspace({ name: 'shop', repoPath: '/repo' });
    core.updateWorkspace('shop', { pat: 'sekret' });

    await http.recordSupervisorHeartbeat({ name: 'remote-d', kind: 'dispatcher', workspaces: ['shop'], inFlight: 0, capacity: 2, pollSeconds: 15 });
    expect(core.listSupervisors().map((s) => s.name)).toContain('remote-d');

    expect(typeof (await http.resolveAgentPrompt('worker', 'shop'))).toBe('string');
    core.setEngineSettings({ codex: { enabled: false } });
    expect(await http.getEngineSettings()).toEqual({ claude: { enabled: true }, codex: { enabled: false }, antigravity: { enabled: false } });
    expect(await http.getWorkspacePat('shop')).toBe('sekret');
    await http.resolveGitAuth('shop'); // GitAuth | null — must not throw

    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A', workspace: 'shop' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ workspace: 'shop', claimedBy: 'w1' });
    const released = await http.releaseClaim(t.key);
    expect(released.status).toBe('queued');
  });

  it('agent model settings: read the board document and report file defaults', async () => {
    core.createWorkspace({ name: 'kl-dis', repoPath: '/r' });
    const doc = { global: { stages: { description: { engine: 'claude' as const, model: 'claude-opus-5-5', effort: 'high' as const } } },
      workspaces: { 'kl-dis': { reviewers: [{ engine: 'codex' as const, model: 'gpt-6.1-sol' }] } } };
    core.setAgentModels(doc);
    expect(await http.getAgentModels()).toEqual(core.getAgentModels());
    await http.reportAgentModelDefaults({ supervisor: 'remote-dispatcher', kind: 'dispatcher', roles: { stages: { implementation: { engine: 'claude', model: 'claude-opus-5-5' } } } });
    expect(core.getAgentModelDefaults()['remote-dispatcher']?.roles.stages?.implementation?.model).toBe('claude-opus-5-5');
    await expect(http.reportAgentModelDefaults({ supervisor: '', kind: 'dispatcher', roles: {} })).rejects.toBeInstanceOf(ValidationError);
  });

  it('importTask: idempotent create + queue over HTTP, attributed to the human-configured import', async () => {
    core.createWorkspace({ name: 'dis', repoPath: '/repo' });
    const input = {
      workspace: 'dis', title: 'AB#42: Export invoices', spec: 'ADO Work Item: AB#42', stage: 'description' as const,
      links: [{ kind: 'url' as const, label: 'AB#42', url: 'https://dev.azure.com/o/p/_workitems/edit/42' }],
      dedupPrefix: 'AB#42:', note: 'Imported from Azure DevOps work item AB#42.', queue: true,
    };
    const first = await http.importTask(input);
    expect(first.created).toBe(true);
    expect(first.task.status).toBe('queued');
    expect(core.getTask(first.task.key).activity.find((a) => a.toStatus === 'queued')?.actor).toBe('human');
    const again = await http.importTask(input);
    expect(again).toMatchObject({ created: false, task: { key: first.task.key } });
    await expect(http.importTask({ ...input, dedupPrefix: 'AB#7:' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('transcript + metrics land in the same stores the board reads', async () => {
    const t = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');
    await http.claimNextTask({ claimedBy: 'w1' });

    await http.appendTranscript(t.key, { attempt: 1, sessionId: 's1', engine: 'claude', chunk: '{"type":"x"}\n' });
    await http.saveTranscript(t.key, { attempt: 1, sessionId: 's1', engine: 'claude', raw: '{"type":"x"}\n' });
    await http.addTaskMetrics(t.key, { model: 'claude-fable-5', tokensIn: 100, tokensOut: 50 });

    const detail = core.getTask(t.key);
    expect(detail.metrics.tokensIn).toBe(100);
  });

  it('attachVisualization posts raw text/html and round-trips typed errors', async () => {
    const doc = '<!doctype html>\n<html><body>viz</body></html>';
    const t = core.createTask({ title: 'Viz', spec: 'S', acceptanceCriteria: 'A' });

    const meta = await http.attachVisualization(t.key, { html: doc });
    expect(meta.bytes).toBe(doc.length);
    expect(typeof meta.generatedAt).toBe('string');
    expect(core.getVisualizationHtml(t.key)).toBe(doc); // same store the board reads

    await expect(http.attachVisualization('AF-9999', { html: doc })).rejects.toBeInstanceOf(NotFoundError);
    await expect(http.attachVisualization(t.key, { html: '   ' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('attachVisualization carries the depicted revision over HTTP and refuses a replaced submission', async () => {
    const A = 'a'.repeat(40), B = 'b'.repeat(40);
    const doc = '<!doctype html><html><body>viz</body></html>';
    const t = core.createTask({ title: 'Viz rev', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    const first = core.submitResult(t.key, { summary: 'r1', revision: { headSha: A, source: 'origin' } }).submission!;
    await http.attachVisualization(t.key, { html: doc, revision: { submissionId: first.id, headSha: B } });
    expect(core.getTask(t.key).visualizationRevision).toEqual({ submissionId: first.id, headSha: B });
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(t.key, { summary: 'r2', revision: { headSha: B, source: 'origin' } });
    await expect(http.attachVisualization(t.key, { html: doc, revision: { submissionId: first.id, headSha: A } })).rejects.toBeInstanceOf(InvalidTransitionError);
  });

  it('whoami reports the token identity and supervisor capability', async () => {
    expect(await http.whoami()).toEqual({ label: 'remote-supervisor', supervisor: true, capabilities: ['execution-fence/v1'], buildVersion: buildVersion() });

    const plain = core.createApiToken({ label: 'plain-worker', isService: true }).token;
    const app = buildApp(core, { auth: { mode: 'token' } });
    const asPlain = createHttpCore('http://board', plain, {
      fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
    });
    expect(await asPlain.whoami()).toEqual({ label: 'plain-worker', supervisor: false, capabilities: ['execution-fence/v1'], buildVersion: buildVersion() });
  });

  it('whoami refuses user tokens (service-only surface)', async () => {
    const u = core.createUser({ email: 'h@x', displayName: 'H' });
    const userToken = core.createApiToken({ userId: u.id, label: 'human' }).token;
    const app = buildApp(core, { auth: { mode: 'token' } });
    const res = await app.request('/api/agent/whoami', { headers: { authorization: `Bearer ${userToken}` } });
    expect(res.status).toBe(403);
  });

  it('plain worker resolveGitAuth requires a live implementation claim in the requested workspace', async () => {
    core.createWorkspace({ name: 'shop', repoPath: '/repo' });
    core.createWorkspace({ name: 'other', repoPath: '/other' });
    const plain = core.createApiToken({ label: 'plain-worker', isService: true }).token;
    const app = buildApp(core, { auth: { mode: 'token' } });
    const asPlain = createHttpCore('http://board', plain, {
      fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
    });

    // Unscoped read by a plain worker is rejected (403)
    await expect(asPlain.resolveGitAuth('shop')).rejects.toThrow(/403/);

    const t = core.createTask({ workspace: 'shop', title: 'Impl', spec: 'S', acceptanceCriteria: 'A', stage: 'implementation' });
    core.updateStatus(t.key, 'queued', 'human');
    const claim = (await asPlain.claimNextTask({ workspace: 'shop', claimedBy: 'plain-w1' }))!;

    // Scoped to the live claim in `shop` succeeds (auto-filling executionId from claim)
    await expect(asPlain.resolveGitAuth('shop', { taskKey: claim.key })).resolves.toBeNull();
    // Cross-workspace with the same claim is rejected (403)
    await expect(asPlain.resolveGitAuth('other', { taskKey: claim.key, executionId: claim.executionId })).rejects.toThrow(/403/);

    // After submitting, the claim is no longer active → rejected (403)
    await asPlain.submitResult(claim.key, { summary: 'done', links: [] });
    await expect(asPlain.resolveGitAuth('shop', { taskKey: claim.key, executionId: claim.executionId })).rejects.toThrow(/403/);
  });

  it('evicts cached auto-fence executionId after submitResult and releaseClaim', async () => {
    const t = core.createTask({ title: 'Fence evict', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');

    const sentBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const app = buildApp(core, { auth: { mode: 'token' } });
    const spyHttp = createHttpCore('http://board', token, {
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
        if (init?.body && typeof init.body === 'string') {
          try { sentBodies.push({ path: new URL(u).pathname, body: JSON.parse(init.body) as Record<string, unknown> }); } catch { /* ignore */ }
        }
        return app.request(u, init);
      }) as typeof fetch,
    });

    // Claim → releaseClaim evicts cached executionId
    const first = await spyHttp.claimNextTask({ claimedBy: 'w1' });
    expect(first?.key).toBe(t.key);
    await spyHttp.releaseClaim(t.key);

    // Comment via spyHttp without explicit executionId — must NOT inject the stale first executionId!
    await spyHttp.addComment(t.key, { actor: 'agent', body: 'note after release' });
    const commentAfterRelease = sentBodies.filter((b) => b.path.endsWith('/comments')).at(-1);
    expect(commentAfterRelease?.body['executionId']).toBeUndefined();

    // Claim → submitResult also evicts cached executionId
    const second = await spyHttp.claimNextTask({ claimedBy: 'w2' });
    expect(second?.key).toBe(t.key);
    await spyHttp.submitResult(t.key, { summary: 'done' });
    await spyHttp.addComment(t.key, { actor: 'agent', body: 'note after submit' });
    const commentAfterSubmit = sentBodies.filter((b) => b.path.endsWith('/comments')).at(-1);
    expect(commentAfterSubmit?.body['executionId']).toBeUndefined();
  });

  it('getAttachment surfaces the server JSON error message via throwHttpError', async () => {
    await expect(http.getAttachment(999999)).rejects.toMatchObject({
      name: 'NotFoundError',
      message: expect.stringMatching(/attachment/i),
    });
  });

  it('POST /api/agent/tasks/:key/execution/reserve validates JSON body and returns 400 on malformed input', async () => {
    const t = core.createTask({ title: 'Reserve validation', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');
    const app = buildApp(core, { auth: { mode: 'token' } });
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    for (const body of ['{bad json', JSON.stringify({}), JSON.stringify({ operation: 123, maxAttempts: 2 }), JSON.stringify({ operation: 'dispatcher:implementation', maxAttempts: 0 })]) {
      const res = await app.request(`/api/agent/tasks/${t.key}/execution/reserve`, { method: 'POST', headers, body });
      expect(res.status).toBe(400);
    }
  });

  it('POST /api/tasks/:key/visualization enforces byte length (UTF-8), not UTF-16 code units', async () => {
    const t = core.createTask({ title: 'Multi-byte viz', spec: 'S', acceptanceCriteria: 'A' });
    const app = buildApp(core, { auth: { mode: 'token' } });
    // Each 3-byte UTF-8 char '€' has .length === 1, so 2M chars = 6 MB (> 4 MB byte limit, < 4M chars).
    const multiByteHtml = '<!doctype html>' + '€'.repeat(2 * 1024 * 1024);
    expect(multiByteHtml.length).toBeLessThan(4 * 1024 * 1024);
    expect(Buffer.byteLength(multiByteHtml, 'utf8')).toBeGreaterThan(4 * 1024 * 1024);

    const res = await app.request(`/api/tasks/${t.key}/visualization`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/html' },
      body: multiByteHtml,
    });
    expect(res.status).toBe(400);
  });

  it('endAgentSession with executionId uses the execution-scoped route and never ends another worker session', async () => {
    const t = core.createTask({ title: 'Scoped session end', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');
    const first = core.claimNextTask({ taskKey: t.key, claimedBy: 'worker-1' })!;
    core.updateStatus(t.key, 'queued', 'human');
    const second = core.claimNextTask({ taskKey: t.key, claimedBy: 'worker-2' })!;

    await http.endAgentSession(t.key, first.executionId);
    expect(core.listLiveAgents().map((a) => a.label)).toEqual(['worker-2']);

    await http.endAgentSession(t.key, second.executionId);
    expect(core.listLiveAgents()).toHaveLength(0);
  });

  it('endAgentSession with executionId fails with NotFoundError against an older board without falling back to ending by key', async () => {
    const t = core.createTask({ title: 'Older board', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');
    const first = core.claimNextTask({ taskKey: t.key, claimedBy: 'worker-1' })!;
    core.updateStatus(t.key, 'queued', 'human');
    core.claimNextTask({ taskKey: t.key, claimedBy: 'worker-2' });

    const seenPaths: string[] = [];
    const olderHttp = createHttpCore('http://board', token, {
      fetchImpl: (async (url: string | URL | Request) => {
        const pathname = new URL(typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url).pathname;
        seenPaths.push(pathname);
        return Response.json({ message: 'Not Found' }, { status: 404 });
      }) as typeof fetch,
    });

    await expect(olderHttp.endAgentSession(t.key, first.executionId)).rejects.toBeInstanceOf(NotFoundError);
    expect(seenPaths).toEqual([`/api/agent/tasks/${encodeURIComponent(t.key)}/executions/${encodeURIComponent(first.executionId)}/session/end`]);
    expect(core.listLiveAgents().map((a) => a.label)).toEqual(['worker-2']);
  });

  it('getExecution returns running and settled executions by id over HTTP and requires a supervisor token', async () => {
    const t = core.createTask({ title: 'Exec lookup', spec: 'S', acceptanceCriteria: 'A' });
    core.updateStatus(t.key, 'queued', 'human');
    const first = core.claimNextTask({ taskKey: t.key, claimedBy: 'worker-1' })!;
    expect(await http.getExecution(first.executionId)).toEqual(core.getExecution(first.executionId));
    expect((await http.getExecution(first.executionId))?.state).toBe('running');

    core.updateStatus(t.key, 'queued', 'human');
    expect(await http.getExecution(first.executionId)).toMatchObject({
      id: first.executionId, taskKey: t.key, state: 'cancelled', terminalReason: 'task re-queued',
    });

    const second = core.claimNextTask({ taskKey: t.key, claimedBy: 'worker-2' })!;
    core.submitResult(t.key, { summary: 'done', executionId: second.executionId });
    expect(await http.getExecution(second.executionId)).toMatchObject({
      id: second.executionId, taskKey: t.key, state: 'succeeded', terminalReason: 'result submitted',
    });

    expect(await http.getExecution('no-such-execution')).toBeNull();

    const plain = core.createApiToken({ label: 'plain-worker', isService: true }).token;
    const app = buildApp(core, { auth: { mode: 'token' } });
    const asPlain = createHttpCore('http://board', plain, {
      fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
    });
    await expect(asPlain.getExecution(first.executionId)).rejects.toThrow(/403/);
  });

  it('getExecution returns null when an older board serves index.html via the real SPA static fallback, and still throws on 5xx', async () => {
    const clientDir = mkdtempSync(join(tmpdir(), 'af-older-spa-'));
    try {
      writeFileSync(join(clientDir, 'index.html'), '<!doctype html><div id="root"></div>');
      const olderApp = new Hono();
      mountStatic(olderApp, clientDir);
      const olderHttp = createHttpCore('http://board', token, {
        fetchImpl: ((url: string | URL | Request, init?: RequestInit) => olderApp.request(url as string, init)) as typeof fetch,
      });

      const raw = await olderApp.request('/api/agent/executions/some-exec-id', { headers: { authorization: `Bearer ${token}` } });
      expect(raw.status).toBe(200);
      expect(raw.headers.get('content-type')).toContain('text/html');
      expect(await olderHttp.getExecution('some-exec-id')).toBeNull();

      const brokenHttp = createHttpCore('http://board', token, {
        fetchImpl: (async () => new Response('down', { status: 503 })) as typeof fetch,
      });
      await expect(brokenHttp.getExecution('some-exec-id')).rejects.toThrow(/503/);

      const otherJsonHttp = createHttpCore('http://board', token, {
        fetchImpl: (async () => Response.json({ ok: true })) as typeof fetch,
      });
      expect(await otherJsonHttp.getExecution('some-exec-id')).toBeNull();

      const truncatedJsonHttp = createHttpCore('http://board', token, {
        fetchImpl: (async () => new Response('{"id":"some-exec-id","state":', {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })) as typeof fetch,
      });
      await expect(truncatedJsonHttp.getExecution('some-exec-id')).rejects.toThrow();
    } finally {
      rmSync(clientDir, { recursive: true, force: true });
    }
  });

  it('keeps every run session id over HTTP across steps, engines, restarts, and killed runs (including older dispatcher calls)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'af-http-run-sid-'));
    const db = openDb(':memory:');
    runMigrations(db);
    try {
      const localCore = createCore(db);
      const app = buildApp(localCore, { auth: { mode: 'token' } });
      const tok = localCore.createApiToken({ label: 'disp', isService: true, isSupervisor: true }).token;
      const client = createHttpCore('http://board', tok, {
        fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
      });

      const repo = join(base, 'acme-http');
      mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/http-demo.git'], { cwd: repo, stdio: 'ignore' });
      const claudeDir = join(base, 'claude'), codexDir = join(base, 'codex'), outDir = join(base, 'out');
      mkdirSync(join(claudeDir, 'p'), { recursive: true });
      mkdirSync(codexDir, { recursive: true });
      const ts = '2026-12-12T10:05:00.000Z';
      const mkClaude = (sessionId: string, id: string, input: number) => JSON.stringify({
        type: 'assistant', timestamp: ts, cwd: repo, gitBranch: 'main', sessionId, requestId: `r-${id}`,
        message: { id: `m-${id}`, model: 'demo-c', stop_reason: 'end_turn', content: [], usage: { input_tokens: input, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 } },
      });

      const approveSub = (key: string) => {
        const sub = localCore.getTask(key).submission!;
        localCore.reviewApprove(key, null, null, { submissionId: sub.id, headSha: sub.headSha });
      };

      // 1. Two Claude steps in attempt 1 (omitting engine like an older dispatcher)
      const t1 = localCore.createTask({ title: 'HTTP multi-step', spec: 's', acceptanceCriteria: 'a', stage: 'description' });
      localCore.updateStatus(t1.key, 'queued', 'human');
      const c1 = (await client.claimNextTask({ taskKey: t1.key, claimedBy: `default#${t1.key}-a1`, host: 'this-box' }))!;
      await client.appendTranscript(t1.key, { attempt: 1, sessionId: 'http-c-1', chunk: '{"type":"assistant"}\n', executionId: c1.executionId });
      await client.submitResult(t1.key, { summary: 'spec', spec: 'spec', acceptanceCriteria: '- [ ] ok', executionId: c1.executionId });
      await client.saveTranscript(t1.key, { attempt: 1, sessionId: 'http-c-1', raw: '{"type":"assistant"}\n', executionId: c1.executionId });
      approveSub(t1.key);
      const c2 = (await client.claimNextTask({ taskKey: t1.key, claimedBy: `default#${t1.key}-a1`, host: 'this-box' }))!;
      await client.submitResult(t1.key, { summary: 'impl', executionId: c2.executionId });
      await client.saveTranscript(t1.key, { attempt: 1, sessionId: 'http-c-2', raw: '{"type":"assistant"}\n', executionId: c2.executionId });

      // 2. Claude spec -> Codex implementation (attempt 1) + restart in same attempt + killed run (appendTranscript only)
      const t2 = localCore.createTask({ title: 'HTTP mixed + restart + kill', spec: 's', acceptanceCriteria: 'a', stage: 'description' });
      localCore.updateStatus(t2.key, 'queued', 'human');
      const m1 = (await client.claimNextTask({ taskKey: t2.key, claimedBy: `default#${t2.key}-a1`, host: 'this-box' }))!;
      await client.submitResult(t2.key, { summary: 'spec', spec: 'spec', acceptanceCriteria: '- [ ] ok', executionId: m1.executionId });
      await client.saveTranscript(t2.key, { attempt: 1, sessionId: 'http-mixed-claude', engine: 'claude', raw: '{"type":"assistant"}\n', executionId: m1.executionId });
      approveSub(t2.key);
      // Run 2a: Codex implementation, restarted in attempt 1
      const m2 = (await client.claimNextTask({ taskKey: t2.key, claimedBy: `default#${t2.key}-a1`, host: 'this-box' }))!;
      await client.appendTranscript(t2.key, { attempt: 1, sessionId: 'disp-rand-1', engine: 'codex', chunk: '{"type":"thread.started","thread_id":"http-codex-1"}\n', executionId: m2.executionId });
      await client.releaseClaim(t2.key, undefined, m2.executionId);
      // Run 2b: Codex implementation again in attempt 1, killed after live tail (no saveTranscript)
      const m3 = (await client.claimNextTask({ taskKey: t2.key, claimedBy: `default#${t2.key}-a1`, host: 'this-box' }))!;
      await client.appendTranscript(t2.key, { attempt: 1, sessionId: 'disp-rand-2', engine: 'codex', chunk: '{"type":"thread.started","thread_id":"http-codex-killed"}\n', executionId: m3.executionId });
      await client.endAgentSession(t2.key, m3.executionId);

      db.prepare("UPDATE agent_session SET started_at = '2026-12-12T10:00:00.000Z', ended_at = '2026-12-12T10:10:00.000Z'").run();

      writeFileSync(join(claudeDir, 'p', 'http.jsonl'), [
        mkClaude('http-c-1', '1', 100),
        mkClaude('http-c-2', '2', 200),
        mkClaude('http-mixed-claude', '3', 300),
      ].join('\n') + '\n', 'utf8');
      for (const [sid, rid, input] of [['http-codex-1', 'xr1', 40], ['http-codex-killed', 'xr2', 60]] as const) {
        writeFileSync(join(codexDir, `rollout-${sid}.jsonl`), [
          JSON.stringify({ type: 'session_meta', payload: { session_id: sid, cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/http-demo.git', branch: 'main' } } }),
          JSON.stringify({ type: 'token_usage_record', timestamp: ts, payload: { response_id: rid, model: 'demo-x', usage: { input_tokens: input, output_tokens: 5 } } }),
        ].join('\n') + '\n', 'utf8');
      }

      const [doc] = await readDaysUsage(['2026-12-12'], {
        db, outDir, claudeDir, codexSessionsDir: codexDir, codexArchivedDir: join(base, 'no-ca'), antigravityDir: join(base, 'no-a'),
        host: 'this-box', now: () => '2026-12-13T02:00:00.000Z',
      });
      expect(doc!.boardRunsUncertain).toBe(0);
      expect(doc!.rows).toContainEqual(expect.objectContaining({ project: 'github.com/acme/http-demo', program: 'claude', onBoard: true, input: 600, responses: 3 }));
      expect(doc!.rows).toContainEqual(expect.objectContaining({ project: 'github.com/acme/http-demo', program: 'codex', onBoard: true, input: 100, responses: 2 }));
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('keeps an unclaimed Codex run across a same-attempt retry over HTTP', async () => {
    const base = mkdtempSync(join(tmpdir(), 'af-http-unclaimed-'));
    const db = openDb(':memory:');
    runMigrations(db);
    try {
      const localCore = createCore(db);
      const app = buildApp(localCore, { auth: { mode: 'token' } });
      const tok = localCore.createApiToken({ label: 'disp', isService: true, isSupervisor: true }).token;
      const client = createHttpCore('http://board', tok, {
        fetchImpl: ((url: string | URL | Request, init?: RequestInit) => app.request(url as string, init)) as typeof fetch,
      });

      const repo = join(base, 'acme-http-u');
      mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/http-u.git'], { cwd: repo, stdio: 'ignore' });
      const codexDir = join(base, 'codex'), outDir = join(base, 'out');
      mkdirSync(codexDir, { recursive: true });
      const ts = '2026-12-12T10:05:00.000Z';

      const t = localCore.createTask({ title: 'HTTP unclaimed Codex', spec: 's', acceptanceCriteria: 'a' });
      localCore.updateStatus(t.key, 'queued', 'human');
      const e1 = (await client.reserveExecution(t.key, { operation: 'dispatcher:implementation', maxAttempts: 3, owner: `default#${t.key}`, startImmediately: true }))!;
      await client.saveTranscript(t.key, { attempt: 1, sessionId: 'rand-hu1', engine: 'codex', raw: '{"type":"thread.started","thread_id":"http-codex-unclaimed"}\n', executionId: e1.id });
      await client.settleRetry(e1.id, { state: 'cancelled', reason: 'exited clean without claiming' });
      const e2 = (await client.reserveExecution(t.key, { operation: 'dispatcher:implementation', maxAttempts: 3, owner: `default#${t.key}`, startImmediately: true }))!;
      const cl2 = (await client.claimNextTask({ taskKey: t.key, claimedBy: `default#${t.key}-a1`, host: 'this-box', executionId: e2.id }))!;
      await client.submitResult(t.key, { summary: 'done', executionId: cl2.executionId });
      await client.saveTranscript(t.key, { attempt: 1, sessionId: 'rand-hu2', engine: 'codex', raw: '{"type":"thread.started","thread_id":"http-codex-claimed"}\n', executionId: cl2.executionId });

      db.prepare("UPDATE agent_session SET started_at = '2026-12-12T10:00:00.000Z', ended_at = '2026-12-12T10:10:00.000Z'").run();
      for (const [sid, rid, input] of [['http-codex-unclaimed', 'hu1', 35], ['http-codex-claimed', 'hu2', 65]] as const) {
        writeFileSync(join(codexDir, `rollout-${sid}.jsonl`), [
          JSON.stringify({ type: 'session_meta', payload: { session_id: sid, cwd: repo, source: 'exec', git: { repository_url: 'https://github.com/acme/http-u.git', branch: 'main' } } }),
          JSON.stringify({ type: 'token_usage_record', timestamp: ts, payload: { response_id: rid, model: 'demo-x', usage: { input_tokens: input, output_tokens: 5 } } }),
        ].join('\n') + '\n', 'utf8');
      }

      const [doc] = await readDaysUsage(['2026-12-12'], {
        db, outDir, claudeDir: join(base, 'no-c'), codexSessionsDir: codexDir, codexArchivedDir: join(base, 'no-ca'), antigravityDir: join(base, 'no-a'),
        host: 'this-box', now: () => '2026-12-13T02:00:00.000Z',
      });
      expect(doc!.boardRunsUncertain).toBe(0);
      expect(doc!.rows).toContainEqual(expect.objectContaining({ project: 'github.com/acme/http-u', program: 'codex', onBoard: true, input: 100, responses: 2 }));
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
