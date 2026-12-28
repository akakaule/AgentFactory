import { describe, it, expect, afterEach } from 'vitest';
import { openCore, type RemoteHead } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { initGitRepo, addBranchWithChange, gitIn, cleanupRepo } from './helpers/gitFixtures.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
interface Look { cards: Array<{ id: string; kind: string; detail: string }>; lines: unknown[]; submission: { id: number; headSha: string }; files: Array<{ path: string }> }
interface Refusal { message: string; code: string; cards?: Look['cards'] }

let repo: string | undefined;
afterEach(() => { if (repo) cleanupRepo(repo); repo = undefined; });

function board(mode: 'none' | 'token' = 'none') {
  const remote: RemoteHead = { headSha: null, error: 'n/a' };
  const core = openCore(':memory:', { resolveOrigin: () => null, resolveRemoteHead: async () => remote });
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
    expect(await code('request-changes', { feedback: 'x', submissionId: b.core.getTask(key).submission!.id, cards: [] })).toEqual([409, 'cards_changed']);
    expect(b.core.getTask(key).status).toBe('in_review');
  });
});
