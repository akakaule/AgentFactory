import { describe, it, expect } from 'vitest';
import {
  evaluateSubmissionCi,
  type SubmissionCheckItem,
  type SubmissionChecksRecord,
  type SubmissionCiVerdict,
} from '../src/submissionCi.js';
import type { CiMode } from '../src/types.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const sub = { id: 3, headSha: A };

const rec = (over: Partial<SubmissionChecksRecord> = {}): SubmissionChecksRecord => ({
  submissionId: 3,
  commitSha: A,
  state: 'passed',
  suitesComplete: true,
  checks: [],
  error: null,
  ...over,
});

const ok = (name: string): SubmissionCheckItem => ({ name, outcome: 'success' });
const fail = (name: string): SubmissionCheckItem => ({ name, outcome: 'failed' });
const run = (name: string): SubmissionCheckItem => ({ name, outcome: 'running' });
const skip = (name: string): SubmissionCheckItem => ({ name, outcome: 'skipped' });
const neut = (name: string): SubmissionCheckItem => ({ name, outcome: 'neutral' });

describe('evaluateSubmissionCi (strict pass rule)', () => {
  const cases: Array<[
    string,
    { submission?: { id: number; headSha: string | null } | null; record?: SubmissionChecksRecord | null; ciMode?: CiMode | null; requiredChecks?: string[] | null },
    SubmissionCiVerdict,
  ]> = [
    ['no record', { record: null }, { state: 'not_run', countsAsTests: false, checks: [], reason: 'none' }],
    ['no submission', { submission: null, record: rec({ checks: [ok('ci')] }) }, { state: 'not_run', countsAsTests: false, checks: [], reason: 'none' }],
    ['submission without commit', { submission: { id: 3, headSha: null }, record: rec({ checks: [ok('ci')] }) }, { state: 'not_run', countsAsTests: false, checks: [], reason: 'none' }],
    ['CI ignored in workspace', { ciMode: 'none', requiredChecks: ['ci'], record: rec({ checks: [ok('ci')] }) }, { state: 'not_run', countsAsTests: false, checks: [], reason: 'none' }],
    ['different submission id', { record: rec({ submissionId: 2, checks: [ok('ci')] }), requiredChecks: ['ci'] }, { state: 'not_run', countsAsTests: false, checks: [], reason: 'none' }],
    ['draft head is another commit', { record: rec({ commitSha: B, state: 'not_run', suitesComplete: false, checks: [] }), requiredChecks: ['ci'] }, { state: 'not_run', countsAsTests: false, checks: [], reason: 'head_mismatch', recordedCommitSha: B }],
    ['passing checks on another commit do not count', { record: rec({ commitSha: B, checks: [ok('ci')] }), requiredChecks: ['ci'] }, { state: 'not_run', countsAsTests: false, checks: [], reason: 'head_mismatch', recordedCommitSha: B }],
    ['case-insensitive commit match works', { record: rec({ commitSha: A.toUpperCase(), checks: [ok('ci')] }), requiredChecks: ['ci'] }, { state: 'passed', countsAsTests: true, checks: ['ci'] }],
    ['unreadable on this commit', { record: rec({ state: 'unreadable', suitesComplete: false, error: 'GitHub rate limit reached; try again later.' }) }, { state: 'unreadable', countsAsTests: false, error: 'GitHub rate limit reached; try again later.' }],
    ['unreadable on another commit is ignored', { record: rec({ commitSha: B, state: 'unreadable', suitesComplete: false, error: 'GitHub is not reachable right now.' }) }, { state: 'not_run', countsAsTests: false, checks: [], reason: 'head_mismatch', recordedCommitSha: B }],

    // Listed required checks
    ['listed required checks all success and suite complete -> counts as tests', { requiredChecks: ['ci', 'lint'], record: rec({ checks: [ok('ci'), ok('lint')] }) }, { state: 'passed', countsAsTests: true, checks: ['ci', 'lint'] }],
    ['listed required checks pass even if an unlisted check was skipped', { requiredChecks: ['ci'], record: rec({ checks: [ok('ci'), skip('docs')] }) }, { state: 'passed', countsAsTests: true, checks: ['ci'] }],
    ['listed required check missing is not passed', { requiredChecks: ['ci', 'lint'], record: rec({ checks: [ok('ci')] }) }, { state: 'not_run', countsAsTests: false, checks: ['lint (missing)'], reason: 'incomplete_required' }],
    ['listed required check skipped is not passed', { requiredChecks: ['ci'], record: rec({ checks: [skip('ci')] }) }, { state: 'not_run', countsAsTests: false, checks: ['ci (skipped)'], reason: 'incomplete_required' }],
    ['listed required check neutral is not passed', { requiredChecks: ['ci'], record: rec({ checks: [neut('ci')] }) }, { state: 'not_run', countsAsTests: false, checks: ['ci (neutral)'], reason: 'incomplete_required' }],
    ['listed required checks all success but suite not complete -> running', { requiredChecks: ['ci'], record: rec({ suitesComplete: false, checks: [ok('ci')] }) }, { state: 'running', countsAsTests: false, checks: [] }],
    ['listed required check failed -> failed', { requiredChecks: ['ci'], record: rec({ state: 'failed', checks: [fail('ci')] }) }, { state: 'failed', countsAsTests: false, checks: ['ci'] }],
    ['unlisted check failed while required check passed -> failed', { requiredChecks: ['ci'], record: rec({ state: 'failed', checks: [ok('ci'), fail('deploy')] }) }, { state: 'failed', countsAsTests: false, checks: ['deploy'] }],
    ['duplicate check name: worst outcome wins (failed beats success)', { requiredChecks: ['ci'], record: rec({ checks: [ok('ci'), fail('ci')] }) }, { state: 'failed', countsAsTests: false, checks: ['ci'] }],
    ['duplicate check name: running beats success', { requiredChecks: ['ci'], record: rec({ suitesComplete: false, checks: [ok('ci'), run('ci')] }) }, { state: 'running', countsAsTests: false, checks: ['ci'] }],
    ['duplicate check name: skipped beats success', { requiredChecks: ['ci'], record: rec({ checks: [ok('ci'), skip('ci')] }) }, { state: 'not_run', countsAsTests: false, checks: ['ci (skipped)'], reason: 'incomplete_required' }],

    // No required checks listed
    ['no required checks listed, suite complete, >=1 success -> passed (does not count as tests)', { requiredChecks: null, record: rec({ checks: [ok('build'), skip('docs')] }) }, { state: 'passed', countsAsTests: false, checks: ['build'] }],
    ['no required checks listed, only skipped checks -> not_run', { requiredChecks: null, record: rec({ checks: [skip('ci')] }) }, { state: 'not_run', countsAsTests: false, checks: ['ci'], reason: 'only_non_passing' }],
    ['no required checks listed, only neutral checks -> not_run', { requiredChecks: null, record: rec({ checks: [neut('ci')] }) }, { state: 'not_run', countsAsTests: false, checks: ['ci'], reason: 'only_non_passing' }],
    ['no required checks listed, completed suite with 0 checks -> not_run', { requiredChecks: null, record: rec({ checks: [] }) }, { state: 'not_run', countsAsTests: false, checks: [], reason: 'none' }],
    ['no required checks listed, check passed but suite incomplete -> running', { requiredChecks: null, record: rec({ suitesComplete: false, checks: [ok('build')] }) }, { state: 'running', countsAsTests: false, checks: [] }],

    // Running / empty after opening
    ['empty answer right after opening (state running, suitesComplete false) -> running', { requiredChecks: ['ci'], record: rec({ state: 'running', suitesComplete: false, checks: [] }) }, { state: 'running', countsAsTests: false, checks: [] }],
    ['check running with suite incomplete -> running naming the check', { requiredChecks: ['ci'], record: rec({ state: 'running', suitesComplete: false, checks: [run('ci')] }) }, { state: 'running', countsAsTests: false, checks: ['ci'] }],
    ['check failed while another still running -> failed beats running', { requiredChecks: ['ci'], record: rec({ state: 'failed', suitesComplete: false, checks: [fail('lint'), run('ci')] }) }, { state: 'failed', countsAsTests: false, checks: ['lint'] }],
    ['not_run record with suitesComplete false and no checks -> not_run', { requiredChecks: ['ci'], record: rec({ state: 'not_run', suitesComplete: false, checks: [] }) }, { state: 'not_run', countsAsTests: false, checks: [], reason: 'none' }],
  ];

  it.each(cases)('%s', (_name, input, expected) => {
    expect(evaluateSubmissionCi({
      submission: input.submission === undefined ? sub : input.submission,
      record: input.record === undefined ? rec() : input.record,
      ciMode: input.ciMode ?? null,
      requiredChecks: input.requiredChecks ?? null,
    })).toEqual(expected);
  });

  describe('freshness (30-minute limit)', () => {
    const t0 = '2030-01-01T00:00:00.000Z';
    const baseMs = Date.parse(t0);
    const MIN = 60_000;

    it('turns passed (with or without requiredChecks) and running into stale after 30 minutes', () => {
      expect(evaluateSubmissionCi({ submission: sub, record: rec({ checks: [ok('ci')], checkedAt: t0 }), ciMode: null, requiredChecks: ['ci'], nowMs: baseMs + 30 * MIN }))
        .toEqual({ state: 'passed', countsAsTests: true, checks: ['ci'] });
      expect(evaluateSubmissionCi({ submission: sub, record: rec({ checks: [ok('ci')], checkedAt: t0 }), ciMode: null, requiredChecks: ['ci'], nowMs: baseMs + 30 * MIN + 1 }))
        .toEqual({ state: 'stale', countsAsTests: false, checkedAt: t0 });
      expect(evaluateSubmissionCi({ submission: sub, record: rec({ checks: [ok('build')], checkedAt: t0 }), ciMode: null, requiredChecks: null, nowMs: baseMs + 31 * MIN }))
        .toEqual({ state: 'stale', countsAsTests: false, checkedAt: t0 });
      expect(evaluateSubmissionCi({ submission: sub, record: rec({ state: 'running', suitesComplete: false, checks: [run('ci')], checkedAt: t0 }), ciMode: null, requiredChecks: ['ci'], nowMs: baseMs + 31 * MIN }))
        .toEqual({ state: 'stale', countsAsTests: false, checkedAt: t0 });
    });

    it('keeps a stored failure as failed even after 30 minutes', () => {
      expect(evaluateSubmissionCi({ submission: sub, record: rec({ state: 'failed', checks: [fail('ci')], checkedAt: t0 }), ciMode: null, requiredChecks: ['ci'], nowMs: baseMs + 120 * MIN }))
        .toEqual({ state: 'failed', countsAsTests: false, checks: ['ci'] });
    });
  });
});
