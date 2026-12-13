import { describe, it, expect } from 'vitest';
import {
  attributeActivities,
  type ActivityStageStep,
  type AttributionMetric,
  type AttributionSession,
} from '../src/activityAttribution.js';
import type { Activity, ActivityType, Actor, Status } from '../src/types.js';
import {
  addComment, addTaskMetrics, claimNextTask, createTask, formatReviewRevision, getTask, submitResult, updateStatus,
} from '../src/index.js';
import { makeTestDb } from './helpers.js';

const BASE = Date.parse('2026-12-11T10:00:00.000Z');
const at = (sec: number) => new Date(BASE + sec * 1000).toISOString();

function act(
  id: number,
  sec: number,
  type: ActivityType,
  actor: Actor,
  opts: { from?: Status | null; to?: Status | null; body?: string; actorUserId?: number | null; actorName?: string | null } = {},
): Activity {
  return {
    id,
    taskId: 1,
    type,
    actor,
    fromStatus: opts.from ?? null,
    toStatus: opts.to ?? null,
    body: opts.body ?? '',
    createdAt: at(sec),
    actorUserId: opts.actorUserId ?? null,
    actorName: opts.actorName ?? null,
    actorDelegate: null,
  };
}

const toSteps = (rows: Activity[]): ActivityStageStep[] =>
  rows.map((r) => ({ id: r.id, type: r.type, fromStatus: r.fromStatus, toStatus: r.toStatus, body: r.body, createdAt: r.createdAt }));

describe('attributeActivities', () => {
  it('attributes stage, role, engine, and primary model across spec and implementation stages', () => {
    const activities: Activity[] = [
      act(1, 0, 'status_change', 'human', { from: null, to: 'backlog' }),
      act(2, 5, 'status_change', 'human', { from: 'backlog', to: 'queued' }),
      act(3, 20, 'status_change', 'agent', { from: 'queued', to: 'in_progress', body: 'ws#AF-1-a1' }),
      act(4, 120, 'result', 'agent', { body: 'Wrote spec' }),
      act(5, 120, 'status_change', 'agent', { from: 'in_progress', to: 'in_review' }),
      act(6, 240, 'comment', 'agent', {
        body: 'ai-review/v1 - clean (antigravity)\n```json\n{"reviewer":"antigravity","verdict":"clean","findings":[]}\n```',
      }),
      act(7, 240, 'status_change', 'agent', {
        from: 'in_review', to: 'queued', body: 'auto-approved: clean AI review; stage description → implementation',
      }),
      act(8, 300, 'status_change', 'agent', { from: 'queued', to: 'in_progress', body: 'ws#AF-1-a1' }),
      act(9, 600, 'result', 'agent', { body: 'Implemented feature' }),
      act(10, 600, 'comment', 'agent', { body: 'criteria-claims/v1\n\n```json\n{"claims":[{"id":"AC1","claim":"done"}]}\n```' }),
      act(11, 600, 'comment', 'agent', { body: 'verify: npm test passed' }),
      act(12, 600, 'status_change', 'agent', { from: 'in_progress', to: 'in_review' }),
      act(13, 720, 'comment', 'agent', {
        body: 'ai-review/v1 - clean (codex)\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```',
      }),
      act(14, 800, 'status_change', 'human', { from: 'in_review', to: 'delivering', body: 'approved', actorUserId: 2, actorName: 'Alvin' }),
      act(15, 1200, 'status_change', 'agent', { from: 'delivering', to: 'done', body: 'PR #42 merged' }),
    ];

    const sessions: AttributionSession[] = [
      { stage: 'description', startedAt: at(20), endedAt: at(120) },
      { stage: 'implementation', startedAt: at(300), endedAt: at(600) },
    ];

    const metrics: AttributionMetric[] = [
      // Spec worker: primary claude-fable-5-2 + minor haiku helper sub-call
      { id: 1, model: 'claude-fable-5-2', reportedBy: 'otel:claude-code', role: 'worker', tokensIn: 500_000, tokensOut: 4_000, createdAt: at(18) },
      { id: 2, model: 'claude-haiku-5-5', reportedBy: 'otel:claude-code', role: 'worker', tokensIn: 12_000, tokensOut: 300, createdAt: at(60) },
      // Spec review: antigravity gemini-4-neon
      { id: 3, model: 'gemini-4-neon', reportedBy: 'antigravity:ws#AF-1-r1', role: 'review', tokensIn: 200_000, tokensOut: 2_000, createdAt: at(239) },
      // Implementation worker: claude-opus-5-5
      { id: 4, model: 'claude-opus-5-5', reportedBy: 'otel:claude-code', role: 'worker', tokensIn: 1_200_000, tokensOut: 10_000, createdAt: at(450) },
      // Visualization (must NOT bleed into review)
      { id: 5, model: 'gpt-6.2-astra', reportedBy: 'otel:codex', role: 'visualization', tokensIn: 30_000, tokensOut: 1_500, createdAt: at(650) },
      // Implementation review: codex gpt-6.1-sol
      { id: 6, model: 'gpt-6.1-sol', reportedBy: 'otel:codex', role: 'review', tokensIn: 80_000, tokensOut: 1_200, createdAt: at(710) },
    ];

    const out = attributeActivities({ activities, allSteps: toSteps(activities), currentStage: 'implementation', sessions, metrics });
    const summary = out.map((a) => ({ id: a.id, stage: a.stage, role: a.role, agent: a.agent, model: a.model }));

    expect(summary).toEqual([
      { id: 1, stage: 'description', role: null, agent: null, model: null },
      { id: 2, stage: 'description', role: null, agent: null, model: null },
      { id: 3, stage: 'description', role: 'worker', agent: 'claude', model: 'claude-fable-5-2' },
      { id: 4, stage: 'description', role: 'worker', agent: 'claude', model: 'claude-fable-5-2' },
      { id: 5, stage: 'description', role: 'worker', agent: 'claude', model: 'claude-fable-5-2' },
      { id: 6, stage: 'description', role: 'review', agent: 'antigravity', model: 'gemini-4-neon' },
      { id: 7, stage: 'description', role: 'review', agent: null, model: null },
      { id: 8, stage: 'implementation', role: 'worker', agent: 'claude', model: 'claude-opus-5-5' },
      { id: 9, stage: 'implementation', role: 'worker', agent: 'claude', model: 'claude-opus-5-5' },
      { id: 10, stage: 'implementation', role: 'worker', agent: 'claude', model: 'claude-opus-5-5' },
      { id: 11, stage: 'implementation', role: 'worker', agent: 'claude', model: 'claude-opus-5-5' },
      { id: 12, stage: 'implementation', role: 'worker', agent: 'claude', model: 'claude-opus-5-5' },
      { id: 13, stage: 'implementation', role: 'review', agent: 'codex', model: 'gpt-6.1-sol' },
      { id: 14, stage: 'implementation', role: null, agent: null, model: null },
      { id: 15, stage: 'implementation', role: 'watcher', agent: null, model: null },
    ]);
  });

  it('handles consensus ai-review/v2, failure/v1 sources, system-reap, and intake skip-spec', () => {
    const consensusJson = JSON.stringify({
      reviewer: 'codex/gpt-6.1-sol (high) + claude/claude-opus-5-5 (high)',
      verdict: 'clean',
      findings: [],
      consensus: {
        participants: ['codex/gpt-6.1-sol (high)', 'claude/claude-opus-5-5 (high)'],
        status: 'agreed',
        candidates: [],
        history: [],
      },
    });
    const activities: Activity[] = [
      act(1, 0, 'status_change', 'agent', {
        from: 'queued', to: 'queued', body: 'Task Intelligence: simple task (trivial, low risk); stage description → implementation',
      }),
      act(2, 10, 'status_change', 'human', {
        from: 'in_progress', to: 'queued', body: 'system-reap: released a stranded claim', actorUserId: null,
      }),
      act(3, 20, 'comment', 'agent', {
        body: 'failure/v1 — timed out\n```json\n{"reason":"timeout","source":"dispatcher"}\n```',
      }),
      act(4, 30, 'comment', 'agent', {
        body: 'failure/v1 — PR has merge conflicts\n```json\n{"reason":"merge_conflict","source":"watcher"}\n```',
      }),
      act(5, 40, 'comment', 'agent', {
        body: 'failure/v1 — reviewer crashed\n```json\n{"reason":"review_failed","source":"reviewer"}\n```',
      }),
      act(6, 50, 'comment', 'agent', {
        body: `ai-review/v2 - clean: 0 confirmed findings\n\n\`\`\`json\n${consensusJson}\n\`\`\``,
      }),
      act(7, 60, 'comment', 'agent', {
        body: 'Post-merge checks failed on PR #99; follow-up AF-99 tracks the repair.',
      }),
    ];

    const out = attributeActivities({
      activities,
      allSteps: toSteps(activities),
      currentStage: 'implementation',
      sessions: [],
      metrics: [],
    });

    expect(out.map((a) => ({ id: a.id, stage: a.stage, role: a.role, agent: a.agent, model: a.model }))).toEqual([
      { id: 1, stage: 'description', role: 'intake', agent: null, model: null },
      { id: 2, stage: 'implementation', role: 'dispatcher', agent: null, model: null },
      { id: 3, stage: 'implementation', role: 'dispatcher', agent: null, model: null },
      { id: 4, stage: 'implementation', role: 'watcher', agent: null, model: null },
      { id: 5, stage: 'implementation', role: 'review', agent: null, model: null },
      { id: 6, stage: 'implementation', role: 'review', agent: null, model: 'codex/gpt-6.1-sol (high) + claude/claude-opus-5-5 (high)' },
      { id: 7, stage: 'implementation', role: 'watcher', agent: null, model: null },
    ]);
  });

  it('preserves accurate stage past the recentActivity cap using full history allSteps', () => {
    const olderAdvance = act(1, 0, 'status_change', 'agent', {
      from: 'in_review', to: 'queued', body: 'auto-approved: clean AI review; stage description → implementation',
    });
    const recentEntry = act(60, 100, 'status_change', 'human', { from: 'in_review', to: 'done' });
    const out = attributeActivities({
      activities: [recentEntry],
      allSteps: toSteps([olderAdvance, recentEntry]),
      currentStage: 'implementation',
      sessions: [],
      metrics: [],
    });
    expect(out[0]?.stage).toBe('implementation');
  });

  it('falls back to legacy role=null metrics matched by engine for older tasks', () => {
    const activities: Activity[] = [
      act(1, 10, 'status_change', 'agent', { from: 'queued', to: 'in_progress', body: 'ws#AF-1-a1' }),
      act(2, 100, 'result', 'agent', { body: 'Done' }),
      act(3, 100, 'status_change', 'agent', { from: 'in_progress', to: 'in_review' }),
      act(4, 200, 'comment', 'agent', {
        body: 'ai-review/v1 - clean (codex)\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```',
      }),
    ];
    const sessions: AttributionSession[] = [{ stage: 'implementation', startedAt: at(10), endedAt: at(100) }];
    const metrics: AttributionMetric[] = [
      { id: 1, model: 'claude-opus-4-8', reportedBy: 'otel:claude-code', role: null, tokensIn: 100_000, tokensOut: 2_000, createdAt: at(50) },
      { id: 2, model: 'gpt-5.6-luna', reportedBy: 'otel:codex', role: null, tokensIn: 40_000, tokensOut: 1_000, createdAt: at(180) },
    ];
    const out = attributeActivities({ activities, allSteps: toSteps(activities), currentStage: 'implementation', sessions, metrics });
    expect(out[0]).toMatchObject({ role: 'worker', agent: 'claude', model: 'claude-opus-4-8' });
    expect(out[1]).toMatchObject({ role: 'worker', agent: 'claude', model: 'claude-opus-4-8' });
    expect(out[3]).toMatchObject({ role: 'review', agent: 'codex', model: 'gpt-5.6-luna' });
  });

  it('populates activity attribution end-to-end on getTask()', () => {
    const db = makeTestDb();
    try {
      let tick = BASE;
      const clock = () => { tick += 1000; return new Date(tick).toISOString(); };
      const created = createTask(db, { title: 'Attribution e2e', spec: 'Spec text', stage: 'description' }, clock);
      updateStatus(db, created.key, 'queued', 'human', clock);
      const claimed = claimNextTask(db, 'worker-1', clock);
      expect(claimed).not.toBeNull();
      addTaskMetrics(db, created.key, {
        model: 'claude-fable-5-2', reportedBy: 'otel:claude-code', role: 'worker', tokensIn: 10_000, tokensOut: 500,
        executionId: claimed!.executionId,
      }, clock);
      const submitted = submitResult(db, created.key, {
        summary: 'Refined spec',
        spec: 'Detailed spec',
        acceptanceCriteria: '1. AC1 — works',
        claimAt: claimed!.claimedAt!,
        executionId: claimed!.executionId,
      }, clock);
      addTaskMetrics(db, created.key, {
        model: 'gemini-4-neon', reportedBy: 'antigravity:worker-r1', role: 'review', tokensIn: 5_000, tokensOut: 200,
      }, clock);
      const revLine = formatReviewRevision({ submissionId: submitted.submission!.id, headSha: null });
      addComment(db, created.key, {
        actor: 'agent',
        body: `ai-review/v1 - clean (antigravity)\n\`\`\`json\n{"reviewer":"antigravity","verdict":"clean","findings":[]}\n\`\`\`\n\n${revLine}`,
      }, clock);

      const detail = getTask(db, created.key);
      const claimRow = detail.activity.find((a) => a.toStatus === 'in_progress');
      const resultRow = detail.activity.find((a) => a.type === 'result');
      const reviewRow = detail.activity.find((a) => a.type === 'comment' && a.body.startsWith('ai-review/v1'));
      const autoApproveRow = detail.activity.find((a) => a.fromStatus === 'in_review' && a.toStatus === 'queued');

      expect(claimRow).toMatchObject({ stage: 'description', role: 'worker', agent: 'claude', model: 'claude-fable-5-2' });
      expect(resultRow).toMatchObject({ stage: 'description', role: 'worker', agent: 'claude', model: 'claude-fable-5-2' });
      expect(reviewRow).toMatchObject({ stage: 'description', role: 'review', agent: 'antigravity', model: 'gemini-4-neon' });
      expect(autoApproveRow).toMatchObject({ stage: 'description', role: 'review' });
    } finally {
      db.close();
    }
  });
});
