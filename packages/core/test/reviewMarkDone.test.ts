import { describe, it, expect } from 'vitest';
import { createCore, InvalidTransitionError, ValidationError } from '../src/index.js';
import { makeTestDb } from './helpers.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

function setupStaleReview() {
  const core = createCore(makeTestDb(), { resolveOrigin: () => null });
  const user = core.createUser({ email: 'alvin@example.com', displayName: 'Alvin' });
  const t = core.createTask({ title: 'Cleanup', spec: 'Spec', acceptanceCriteria: 'AC1', stage: 'implementation' });
  core.updateStatus(t.key, 'queued', 'human');
  const claim = core.claimNextTask({ claimedBy: 'worker' })!;
  const submitted = core.submitResult(t.key, {
    summary: 'done',
    revision: { headSha: A, source: 'origin' },
    links: [{ kind: 'branch', label: claim.branch!, url: 'https://github.com/org/repo/tree/b' }],
  });
  core.observeRevision(t.key, { submissionId: submitted.submission!.id, headSha: B, source: 'git' });
  return { core, user, key: t.key, submissionId: submitted.submission!.id };
}

describe('reviewMarkDone', () => {
  it('closes a stale implementation review directly to done with reason, PR link, and audit trail', () => {
    const { core, user, key, submissionId } = setupStaleReview();

    // Normal approve stays blocked on the stale revision
    expect(() => core.reviewApprove(key, user.id, null, { submissionId, headSha: A })).toThrow(InvalidTransitionError);

    const closed = core.reviewMarkDone(key, {
      reason: 'Merged directly in PR #124 after adding Windows test fix',
      prUrl: 'https://github.com/akakaule/AgentFactory/pull/124',
      expected: { submissionId, headSha: A },
      actorUserId: user.id,
    });

    expect(closed.status).toBe('done');
    expect(closed.links.some((l) => l.kind === 'pr' && l.label === 'PR #124' && l.url === 'https://github.com/akakaule/AgentFactory/pull/124')).toBe(true);
    const statusChange = closed.activity.filter((a) => a.type === 'status_change').at(-1);
    expect(statusChange?.fromStatus).toBe('in_review');
    expect(statusChange?.toStatus).toBe('done');
    expect(statusChange?.actor).toBe('human');
    expect(statusChange?.actorUserId).toBe(user.id);
    expect(statusChange?.body).toContain(`submission #${submissionId} at ${A.slice(0, 7)}`);
    expect(statusChange?.body).toContain(`branch moved to ${B.slice(0, 7)}`);
    expect(statusChange?.body).toContain('Merged directly in PR #124');
  });

  it('requires a non-empty reason and validates PR URL scheme', () => {
    const { core, key, submissionId } = setupStaleReview();
    expect(() => core.reviewMarkDone(key, { reason: '   ', expected: { submissionId, headSha: A } })).toThrow(ValidationError);
    expect(() => core.reviewMarkDone(key, { reason: 'Merged', prUrl: 'javascript:alert(1)' })).toThrow(ValidationError);
    expect(() => core.reviewMarkDone(key, { reason: 'Merged', prUrl: 'not-a-url' })).toThrow(ValidationError);
  });

  it('refuses a superseded submission id', () => {
    const { core, key, submissionId } = setupStaleReview();
    expect(() =>
      core.reviewMarkDone(key, { reason: 'Merged', expected: { submissionId: submissionId + 1, headSha: A } }),
    ).toThrow(InvalidTransitionError);
  });

  it('refuses non-implementation or non-in_review tasks', () => {
    const core = createCore(makeTestDb(), { resolveOrigin: () => null });
    const doc = core.createTask({ title: 'Spec', spec: 'S', stage: 'description' });
    core.updateStatus(doc.key, 'queued', 'human');
    core.claimNextTask({ claimedBy: 'w' });
    core.submitResult(doc.key, { summary: 'spec', spec: 'S', acceptanceCriteria: 'AC1' });
    expect(() => core.reviewMarkDone(doc.key, { reason: 'Done' })).toThrow(InvalidTransitionError);

    const queued = core.createTask({ title: 'Q', spec: 'S', acceptanceCriteria: 'A', stage: 'implementation' });
    core.updateStatus(queued.key, 'queued', 'human');
    expect(() => core.reviewMarkDone(queued.key, { reason: 'Done' })).toThrow(InvalidTransitionError);
  });

  it('logs an override comment when closing directly over open AI review findings', () => {
    const { core, user, key, submissionId } = setupStaleReview();
    core.addComment(key, {
      actor: 'agent',
      body: `ai-review/v1\nreview-revision/v1 submission=#${submissionId} head=${A}\nSummary\n\`\`\`json\n${JSON.stringify({
        reviewer: 'codex',
        verdict: 'findings',
        findings: [{ severity: 'must', title: 'Fix X', detail: 'Details' }],
      })}\n\`\`\``,
    });

    const closed = core.reviewMarkDone(key, {
      reason: 'Fixed in e7e9ae4 and merged in PR #124',
      expected: { submissionId, headSha: A },
      actorUserId: user.id,
    });
    expect(closed.status).toBe('done');
    expect(closed.activity.some((a) => a.type === 'comment' && /override: marked done directly/.test(a.body))).toBe(true);
  });
});
