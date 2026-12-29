import { describe, it, expect, afterEach } from 'vitest';
import { openCore, type CoreOptions, type RemoteHead } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initGitRepo, addBranchWithChange, gitIn, cleanupRepo } from './helpers/gitFixtures.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
interface Look { cards: Array<{ id: string; kind: string; detail: string }>; lines: unknown[]; submission: { id: number; headSha: string }; files: Array<{ path: string }>; changeText: { before: string; after: string; partial?: true } | null; reviewBrief: { issues: Array<{ id: string; group: string; title: string }> } | null }
interface Refusal { message: string; code: string; cards?: Look['cards'] }

let repo: string | undefined;
afterEach(() => { if (repo) cleanupRepo(repo); repo = undefined; });

function board(mode: 'none' | 'token' = 'none', resolveRemoteHead?: CoreOptions['resolveRemoteHead'], origin: string | null = null) {
  const remote: RemoteHead = { headSha: null, error: 'n/a' };
  const core = openCore(':memory:', { resolveOrigin: () => origin, resolveRemoteHead: resolveRemoteHead ?? (async () => remote) });
  const app = buildApp(core, { auth: { mode } });
  const send = (path: string, body?: unknown, token?: string) => app.request(path, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  return { core, send, remote };
}
type Board = ReturnType<typeof board>;
function handIn({ core, remote }: Board, revision = { headSha: A, baseSha: B }, workspace = 'default', key?: string): string {
  if (!key) {
    key = core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A', workspace }).key;
    core.updateStatus(key, 'queued', 'human');
  }
  core.claimNextTask({ claimedBy: 'w', workspace, taskKey: key });
  core.submitResult(key, { summary: 'r', revision: { ...revision, source: 'origin' } });
  Object.assign(remote, { headSha: revision.headSha, error: null });
  return key;
}
const look = async (b: Board, key: string) => (await (await b.send(`/api/tasks/${key}/look`)).json()) as Look;

describe('GET /api/tasks/:key/look', () => {
  it('shows what the submitted commits touch, and an approval with those cards goes through', { timeout: 60_000 }, async () => {
    repo = initGitRepo();
    const b = board();
    b.core.createWorkspace({ name: 'repo', repoPath: repo });
    const baseSha = gitIn(repo, 'rev-parse', 'main').trim();
    addBranchWithChange(repo, 'feature/x', 'db/clean.sql', 'DELETE FROM task;\n');
    // a person's own git setting must not change the paths the rule reads
    gitIn(repo, 'config', 'diff.noprefix', 'true');
    const headSha = gitIn(repo, 'rev-parse', 'feature/x').trim();
    const key = handIn(b, { headSha, baseSha }, 'repo');

    const seen = await look(b, key);
    expect(seen).toMatchObject({ submission: { headSha }, files: [{ path: 'db/clean.sql' }] });
    expect(seen.cards.map((c) => c.kind)).toEqual(['deletes_data', 'database', 'no_ai_review', 'tests_unknown', 'ci_unknown', 'risk_unknown']);

    const decide = (cards: string[], reason?: string) => b.send(`/api/tasks/${key}/approve`, { submissionId: seen.submission.id, headSha, cards, ...(reason ? { reason } : {}) });
    const ids = seen.cards.map((c) => c.id);
    expect((await decide(ids)).status).toBe(400); // no reason
    const refused = await decide(ids.slice(1), 'Cleans up old rows.');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'cards_changed', cards: seen.cards });
    expect((await decide(ids, 'Cleans up old rows.')).status).toBe(200);
  });

  it('still answers when git cannot read the change, with a card for it', async () => {
    const b = board();
    const seen = await look(b, handIn(b));
    expect(seen.cards.at(-1)).toMatchObject({ kind: 'undetermined' });
    expect(seen.lines).not.toContainEqual(expect.objectContaining({ label: 'Size' }));
  });

  it('reads the change first, a commit that is only on origin included, and the branch head last', { timeout: 60_000 }, async () => {
    const origin = repo = initGitRepo();
    const clone = mkdtempSync(join(tmpdir(), 'af-look-'));
    try {
      gitIn(clone, 'clone', '-q', origin, '.');
      const baseSha = gitIn(origin, 'rev-parse', 'main').trim();
      let headSha = '';
      const present = () => { try { gitIn(clone, 'cat-file', '-e', headSha); return true; } catch { return false; } };
      const checks: Array<{ present: boolean; timeoutMs: number | undefined }> = [];
      let head = '';
      const b = board('none', async (_p, _b, _a, opts) => { checks.push({ present: present(), timeoutMs: opts?.timeoutMs }); return { headSha: head, error: null }; });
      b.core.createWorkspace({ name: 'repo', repoPath: clone });
      const key = b.core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A', workspace: 'repo' }).key;
      b.core.updateStatus(key, 'queued', 'human');
      const branch = b.core.claimNextTask({ claimedBy: 'w', workspace: 'repo', taskKey: key })!.branch!;
      addBranchWithChange(origin, branch, 'src/a.ts', 'x\n');
      head = headSha = gitIn(origin, 'rev-parse', branch).trim();
      const submission = b.core.submitResult(key, { summary: 'r', revision: { headSha, baseSha, source: 'origin' } }).submission!;
      const decide = (cards: string[]) => b.send(`/api/tasks/${key}/approve`, { submissionId: submission.id, headSha, cards, reason: 'Tried it.' });
      const refused = (await (await decide([])).json()) as Refusal;
      expect(refused.code).toBe('cards_changed');
      expect(refused.cards!.map((c) => c.kind)).not.toContain('undetermined');
      expect(checks[0]!.present).toBe(true);
      expect(checks[0]!.timeoutMs).toBeLessThanOrEqual(17_000);
      head = B;
      expect(((await (await decide(refused.cards!.map((c) => c.id))).json()) as Refusal).code).toBe('branch_moved');
    } finally { cleanupRepo(clone); }
  });

  it('is for a signed-in person, not for a service token', async () => {
    const b = board('token');
    const key = handIn(b);
    const service = b.core.createApiToken({ label: 'worker', isService: true, isSupervisor: false }).token;
    expect((await b.send(`/api/tasks/${key}/look`)).status).toBe(401);
    expect((await b.send(`/api/tasks/${key}/look`, undefined, service)).status).toBe(403);
  });

  it('gives a code for every refusal', async () => {
    const b = board();
    const key = handIn(b);
    const first = await look(b, key);
    const decision = { submissionId: first.submission.id, headSha: A, cards: first.cards.map((c) => c.id) };
    const code = async (path: string, body?: unknown) => { const r = await b.send(`/api/tasks/${key}/${path}`, body); return [r.status, ((await r.json()) as Refusal).code]; };

    b.remote.headSha = B;
    expect(await code('approve', { ...decision, reason: 'x' })).toEqual([409, 'branch_moved']);
    expect((await b.send(`/api/tasks/${key}/request-changes`, { feedback: 'again' })).status).toBe(200); // names nothing, as before
    expect(await code('look')).toEqual([409, 'not_in_review']);
    handIn(b, { headSha: B, baseSha: A }, 'default', key);
    expect(await code('approve', { ...decision, reason: 'x' })).toEqual([409, 'newer_submission']);
    expect(await code('request-changes', { ...decision, feedback: 'old thoughts' })).toEqual([409, 'newer_submission']);
    expect(await code('request-changes', { feedback: 'x', submissionId: b.core.getTask(key).submission!.id, headSha: B, cards: [] })).toEqual([409, 'cards_changed']);
    expect(b.core.getTask(key).status).toBe('in_review');
  });

  it('approving over CI running succeeds if CI turns passed, but refuses if CI turns failed', async () => {
    const b = board('none', undefined, 'https://github.com/acme/widgets.git');
    b.core.updateWorkspace('default', { draftAtReview: true, requiredChecks: ['ci'] });
    const key = handIn(b);
    const subId = b.core.getTask(key).submission!.id;
    const r = b.core.reserveEarlyPr(key, subId);
    b.core.recordEarlyPr(key, { mark: r.mark, state: 'open', prId: '#41', prUrl: 'https://github.com/acme/widgets/pull/41' });

    // Record CI running
    const t1 = b.core.issueSubmissionCheckTicket(key, subId)!;
    b.core.recordSubmissionChecks(key, { submissionId: subId, commitSha: A, state: 'running', suitesComplete: false, checks: [{ name: 'ci', outcome: 'running' }], ticket: t1.ticket });
    const seen = await look(b, key);
    expect(seen.cards.map((c) => c.kind)).toContain('ci_running');

    // CI turns failed -> Approve MUST refuse with cards_changed carrying ci_failed
    const t2 = b.core.issueSubmissionCheckTicket(key, subId)!;
    b.core.recordSubmissionChecks(key, { submissionId: subId, commitSha: A, state: 'failed', suitesComplete: true, checks: [{ name: 'ci', outcome: 'failed' }], ticket: t2.ticket });
    const refused = await b.send(`/api/tasks/${key}/approve`, { submissionId: subId, headSha: A, cards: seen.cards.map((c) => c.id), reason: 'Looks ok.' });
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as Refusal;
    expect(body.code).toBe('cards_changed');
    expect(body.cards!.map((c) => c.kind)).toContain('ci_failed');

    // CI turns passed -> Approve using the earlier running cards MUST succeed!
    const t3 = b.core.issueSubmissionCheckTicket(key, subId)!;
    b.core.recordSubmissionChecks(key, { submissionId: subId, commitSha: A, state: 'passed', suitesComplete: true, checks: [{ name: 'ci', outcome: 'success' }], ticket: t3.ticket });
    const approved = await b.send(`/api/tasks/${key}/approve`, { submissionId: subId, headSha: A, cards: seen.cards.map((c) => c.id), reason: 'Looks ok.' });
    expect(approved.status).toBe(200);
  });

  it('hands out changeText only from a current bound review naming the submitted head, and never on GET /api/tasks/:key', async () => {
    const b = board();
    const key = handIn(b);
    const subId = b.core.getTask(key).submission!.id;
    expect((await look(b, key)).changeText).toBeNull();

    // Old reviewer comment without change-text/v1 -> null
    const rev = `review-revision/v1 submission=#${subId} head=${A}`;
    const clean = 'ai-review/v1 - clean (codex)\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```';
    b.core.addComment(key, { actor: 'agent', body: `${clean}\n\n${rev}` });
    expect((await look(b, key)).changeText).toBeNull();

    // Current bound review with change-text/v1 -> returned on look, never on task detail
    b.core.addComment(key, { actor: 'agent', body: `${clean}\n\nchange-text/v1 {"before":"Old.","after":"New.","partial":true}\n${rev}` });
    expect((await look(b, key)).changeText).toEqual({ before: 'Old.', after: 'New.', partial: true });
    const detailText = await (await b.send(`/api/tasks/${key}`)).text();
    expect(JSON.parse(detailText)).not.toHaveProperty('changeText');

    // Forged ending with supervisor's empty change-text/v1 null -> null
    b.core.addComment(key, { actor: 'agent', body: `${clean}\nchange-text/v1 {"before":"Forged.","after":"Forged."}\n\nchange-text/v1 null\n${rev}` });
    expect((await look(b, key)).changeText).toBeNull();
  });

  it('hands out reviewBrief only for a current review of this submission and head, never for unbound, stale, superseded, or non-human callers', { timeout: 20_000 }, async () => {
    const b = board('token');
    const userId = b.core.createUser({ email: 'a@example.com', displayName: 'A' }).id;
    const human = b.core.createApiToken({ label: 'phone', userId }).token;
    const service = b.core.createApiToken({ label: 'worker', isService: true, isSupervisor: false }).token;
    const supervisor = b.core.createApiToken({ label: 'supervisor', isService: true, isSupervisor: true }).token;
    const key = handIn(b);
    const subId = b.core.getTask(key).submission!.id;
    const readLook = async () => {
      const res = await b.send(`/api/tasks/${key}/look`, undefined, human);
      expect(res.status).toBe(200);
      return (await res.json()) as Look;
    };
    const findings = 'ai-review/v1 - findings (codex)\n```json\n{"reviewer":"codex","verdict":"findings","findings":[{"severity":"error","title":"Missing fine guard","detail":"Deletes unpaid loans","fix":"Filter fine_cents = 0"},{"severity":"warning","title":"Log count","detail":"Add count"}]}\n```';

    // No review yet -> null
    expect((await readLook()).reviewBrief).toBeNull();

    // Unbound (legacy) review -> null
    b.core.addComment(key, { actor: 'agent', body: findings });
    expect((await readLook()).reviewBrief).toBeNull();

    // Review naming another head -> stale -> null
    b.core.addComment(key, { actor: 'agent', body: `${findings}\n\nreview-revision/v1 submission=#${subId} head=${B}` });
    expect((await readLook()).reviewBrief).toBeNull();

    // Current bound review of this submission and head -> returned to human, refused to unauth/service/supervisor
    b.core.addComment(key, { actor: 'agent', body: `${findings}\n\nreview-revision/v1 submission=#${subId} head=${A}` });
    const cur = await readLook();
    expect(cur.reviewBrief?.issues.map((i) => [i.group, i.title])).toEqual([['must', 'Missing fine guard'], ['should', 'Log count']]);
    expect((await b.send(`/api/tasks/${key}/look`)).status).toBe(401);
    expect((await b.send(`/api/tasks/${key}/look`, undefined, service)).status).toBe(403);
    expect((await b.send(`/api/tasks/${key}/look`, undefined, supervisor)).status).toBe(403);

    // Branch moved -> stale -> null
    b.remote.headSha = B;
    await b.core.refreshRevision(key);
    expect((await readLook()).reviewBrief).toBeNull();

    // Newer submission -> previous review is superseded -> null
    expect((await b.send(`/api/tasks/${key}/request-changes`, { feedback: 'fix' }, human)).status).toBe(200);
    handIn(b, { headSha: B, baseSha: A }, 'default', key);
    expect((await readLook()).reviewBrief).toBeNull();
  });
});
