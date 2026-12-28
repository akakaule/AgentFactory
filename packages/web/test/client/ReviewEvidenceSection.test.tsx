import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReviewEvidenceSection, verificationStatus } from '../../client/src/components/ReviewEvidenceSection.js';
import { remainingConcerns } from '../../client/src/reviewConcerns.js';
import type { EvidenceItem, TaskDetailView } from '../../client/src/types.js';

const item = (over: Partial<EvidenceItem> & Pick<EvidenceItem, 'source' | 'state'>): EvidenceItem =>
  ({ headSha: null, at: 't', label: '', ...over });

function task(over: Partial<TaskDetailView> = {}): TaskDetailView {
  return {
    id: 172, key: 'AF-172', title: 't', spec: 's', acceptanceCriteria: '1. A — a',
    status: 'in_review', stage: 'implementation', kind: 'code', resultSummary: 'done', seq: 1, workspace: 'agentfactory',
    unmetDependencyCount: 0, claimedBy: null, claimedAt: null, archivedAt: null,
    aiReview: null, reviewBrief: null, failure: null, delivery: null,
    createdAt: 't', updatedAt: 'u', activity: [], links: [], attachments: [], dependencies: [], dependents: [],
    repoPath: '.', branch: null, plan: null, originalSpec: null, originalAcceptanceCriteria: null, policy: null,
    verifyCommand: null, hasVisualization: false, visualizationGeneratedAt: null,
    metrics: { queueMin: 0, workMin: 0, reviewMin: 0, blockedMin: 0, deliveringMin: 0, rounds: 0, reopened: false, claimCount: 0, doneAt: null, model: null, tokensIn: null, tokensOut: null, costUsd: null },
    criteriaClaims: null, evidence: [],
    ...over,
  } as TaskDetailView;
}

/** AF-248's shape: two older runs (stale), a pass on the reviewed commit, two worker reports. */
const AF248: EvidenceItem[] = [
  item({ source: 'runner', state: 'stale', headSha: '37cfe05aaaa', at: '2026-11-30T10:00:00Z', label: 'dotnet test' }),
  item({ source: 'runner', state: 'stale', headSha: '0943b5faaaa', at: '2026-11-30T12:00:00Z', label: 'dotnet test' }),
  item({ source: 'runner', state: 'passed', headSha: '6abdc3eaaaa', at: '2026-11-30T14:00:00Z', label: 'dotnet test' }),
  item({ source: 'reported', state: 'unverified', label: 'passed: all tests passed' }),
  item({ source: 'reported', state: 'unverified', label: 'passed: 312 tests' }),
];

const status = () => screen.getByLabelText('Verification status');
const history = () => within(screen.getByLabelText('Evidence')).queryAllByRole('listitem').map((li) => li.textContent);

describe('the base mark', () => {
  it('is shown with its reason next to the verification status', () => {
    render(<ReviewEvidenceSection evidence={[]} baseMark={{ kind: 'not_run', text: 'base could not be run', reason: 'missing in the base folder: dist/' }} />);
    expect(screen.getByLabelText('Base commit').textContent).toBe('base could not be run · missing in the base folder: dist/');
  });
  it('is absent when there is nothing to say', () => {
    render(<ReviewEvidenceSection evidence={[]} baseMark={null} />);
    expect(screen.queryByLabelText('Base commit')).toBeNull();
  });
});

describe('verificationStatus', () => {
  it('a pass on the reviewed commit is the headline, whatever older runs said', () => {
    expect(verificationStatus(AF248)).toEqual({ tone: 'passed', text: 'Tests passed on 6abdc3e' });
  });
  it('a failure on the reviewed commit', () => {
    expect(verificationStatus([item({ source: 'runner', state: 'timed_out', headSha: 'abc1234def' })])).toEqual({ tone: 'failed', text: 'Tests timed out on abc1234' });
  });
  it('only older runs', () => {
    expect(verificationStatus([item({ source: 'runner', state: 'stale', headSha: 'abc1234def' })])).toEqual({ tone: 'stale', text: 'Last test run was on an older commit (abc1234)' });
  });
  it('only the agent\'s own word', () => {
    expect(verificationStatus([item({ source: 'reported', state: 'unverified', label: 'passed' })])).toEqual({ tone: 'unverified', text: 'No test run recorded; only the agent\'s own report' });
  });
  it('nothing at all', () => {
    expect(verificationStatus([])).toEqual({ tone: 'unverified', text: 'No verification evidence' });
  });
});

describe('ReviewEvidenceSection', () => {
  it('leads with the reviewed commit\'s result and keeps the rest in a collapsed history', async () => {
    render(<ReviewEvidenceSection evidence={AF248} />);
    expect(status().textContent).toBe('Tests passed on 6abdc3e');
    const details = screen.getByText('History (4)').closest('details')!;
    expect(details.open).toBe(false);
    await userEvent.setup().click(screen.getByText('History (4)'));
    expect(history()).toEqual([
      'Test run · older commit · 0943b5f',
      'Test run · older commit · 37cfe05',
      'Agent report · unverified',
      'Agent report · unverified',
    ]);
  });

  it('never shows a worker report as a pass', () => {
    render(<ReviewEvidenceSection evidence={[item({ source: 'reported', state: 'unverified', label: 'passed: all tests passed' })]} />);
    expect(screen.getByLabelText('Evidence').textContent).not.toMatch(/passed/i);
  });

  it('names CI checks by name', () => {
    render(<ReviewEvidenceSection evidence={[item({ source: 'runner', state: 'passed', headSha: 'abc1234' }), item({ source: 'provider', state: 'failed', label: 'build' })]} />);
    expect(history()).toEqual(['CI check · failed · build']);
  });

  it('has no history when the headline is the only item', () => {
    render(<ReviewEvidenceSection evidence={[item({ source: 'runner', state: 'passed', headSha: 'abc1234' })]} />);
    expect(screen.queryByText(/^History/)).toBeNull();
  });
});

describe('remainingConcerns · verification evidence', () => {
  it('flags verification for an older commit only when no run covers the reviewed commit', () => {
    const t = task({ verifyCommand: 'npm test', evidence: [item({ source: 'runner', state: 'stale', headSha: 'abc1234' })] });
    expect(remainingConcerns(t)).toContain('Verification is for an older commit');
    expect(remainingConcerns(t)).not.toContain('No runner verification');
  });

  it('older runs next to a pass on the reviewed commit raise nothing (AF-248)', () => {
    expect(remainingConcerns(task({ verifyCommand: 'npm test', evidence: AF248 }))).toEqual([]);
  });

  it('flags a failed run on the reviewed commit', () => {
    expect(remainingConcerns(task({ evidence: [
      item({ source: 'runner', state: 'passed', headSha: 'abc1234', at: '2026-01-01T00:00:00Z' }),
      item({ source: 'runner', state: 'failed', headSha: 'abc1234', at: '2026-01-02T00:00:00Z' }),
    ] }))).toEqual(['Verification failed on the reviewed commit']);
  });

  it('flags a missing runner item only when the workspace has a verify command', () => {
    expect(remainingConcerns(task({ verifyCommand: 'npm test', evidence: [] }))).toContain('No runner verification');
    expect(remainingConcerns(task({ verifyCommand: 'npm test', evidence: [item({ source: 'reported', state: 'unverified' })] })))
      .toContain('No runner verification');
    expect(remainingConcerns(task({ verifyCommand: null, evidence: [] }))).not.toContain('No runner verification');
  });

  it('does not flag a missing runner item outside the implementation stage', () => {
    expect(remainingConcerns(task({ stage: 'description', verifyCommand: 'npm test', evidence: [] }))).not.toContain('No runner verification');
  });

  it('a current passing runner item raises nothing', () => {
    expect(remainingConcerns(task({ verifyCommand: 'npm test', evidence: [item({ source: 'runner', state: 'passed', headSha: 'abc1234' })] }))).toEqual([]);
  });
});
