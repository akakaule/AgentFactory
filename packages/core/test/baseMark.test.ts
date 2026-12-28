import { describe, expect, it } from 'vitest';
import { makeTestDb } from './helpers.js';
import { claimsOlderFailure } from '../src/baseMark.js';
import { createTask } from '../src/ops/createTask.js';
import { updateStatus } from '../src/ops/updateStatus.js';
import { claimNextTask } from '../src/ops/claimNextTask.js';
import { submitResult } from '../src/ops/submitResult.js';
import { recordBaseCheck, recordVerification } from '../src/ops/verification.js';
import { createWorkspace } from '../src/ops/createWorkspace.js';
import { updateWorkspace } from '../src/ops/updateWorkspace.js';
import { getTask } from '../src/ops/getTask.js';
import { listTasks } from '../src/ops/listTasks.js';
import type { RecordBaseCheckInput, RecordVerificationInput, VerificationStatus } from '../src/types.js';

type DB = ReturnType<typeof makeTestDb>;
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const CLAIM = 'One test fails on main too.';

function claimed(db: DB, workspace?: string) {
  const task = createTask(db, { title: 'T', spec: 'S', acceptanceCriteria: 'A', stage: 'implementation', ...(workspace ? { workspace } : {}) });
  updateStatus(db, task.key, 'queued', 'human');
  const claim = claimNextTask(db, { claimedBy: `w-${task.key}`, ...(workspace ? { workspace } : {}) })!;
  return { key: task.key, executionId: claim.executionId };
}
const record = (db: DB, t: { key: string; executionId: string }, over: { status?: VerificationStatus; sha?: string; command?: string; installCommand?: string | null; setup?: string[]; run?: Partial<RecordVerificationInput> } = {}) =>
  recordVerification(db, t.key, {
    executionId: t.executionId, command: over.command ?? 'npm test', status: over.status ?? 'failed', exitCode: 1,
    headBefore: HEAD, headAfter: HEAD, cleanBefore: true, cleanAfter: true, log: 'branch log', truncated: false, ...over.run,
    base: { sha: over.sha ?? BASE, installCommand: over.installCommand ?? null, setup: over.setup ?? ['node_modules/'] },
  });
const answer = (db: DB, t: { key: string; executionId: string }, verificationId: number, over: Partial<RecordBaseCheckInput> = {}) =>
  recordBaseCheck(db, t.key, { executionId: t.executionId, verificationId, outcome: 'failed', exitCode: 1, log: 'base log', ...over });

describe('claimsOlderFailure', () => {
  it.each([
    'The test board.spec fails on main too.',
    'Two failures are pre-existing.',
    'npm test: 1 test failed, and it is red on `main`.',
    'Done. The build is broken on the base commit. Nothing else.',
    'The failing check predates my work.',
    'This test failure is older than my change.',
    'The test fails not only here, also on main.',
    'The test failure is not caused by this change, it is pre-existing.',
  ])('is a claim: %s', (text) => expect(claimsOlderFailure(text)).toBe(true));

  it.each([
    'All tests pass.',
    'The request that already failed is retried.',
    'The test was already there and it failed once.',
    'Retries a failed upload. The banner is shown on main.',
    'The export failed for empty files on main pages.',
    'Fixed the failing test on main.',
    'The pre-existing test no longer fails.',
    'All checks green on main, 0 failed.',
    'Failed uploads keep their pre-existing name.',
    'Base64 input failed the check; it works now.',
    'The red badge is shown on main.',
    'Tests fail here but pass on main.',
    'The failing test does not fail on main.',
    'One test fails here and is green on main.',
    'This failure is not pre-existing.',
    'The test fails here, not on main.',
    "The failing test isn't pre-existing.",
    'Two tests fail here, none on main.',
    'The test fails here rather than on main.',
    'The failing check does not predate my change.',
  ])('is no claim: %s', (text) => expect(claimsOlderFailure(text)).toBe(false));
});

describe('a known base result', () => {
  it('answers another task\'s failed run on the same base, commands and workspace', () => {
    const db = makeTestDb();
    const first = claimed(db);
    const v = record(db, first);
    expect(v.base).toEqual({ sha: BASE, installCommand: null, outcome: null, reason: null, exitCode: null, log: null });
    answer(db, first, v.id);
    expect(record(db, claimed(db)).base).toMatchObject({ sha: BASE, outcome: 'failed', exitCode: 1, log: 'base log' });
  });

  it('does not answer for another base, verify command, install command or workspace', () => {
    const db = makeTestDb();
    const t = claimed(db);
    answer(db, t, record(db, t).id);
    expect(record(db, t, { sha: 'c'.repeat(40) }).base!.outcome).toBeNull();
    expect(record(db, t, { command: 'npm run lint' }).base!.outcome).toBeNull();
    expect(record(db, t, { installCommand: 'npm ci' }).base!.outcome).toBeNull();
    createWorkspace(db, { name: 'other', repoPath: '/other' });
    expect(record(db, claimed(db, 'other')).base!.outcome).toBeNull();
  });

  it('neither a fail nor a pass answers a run with another setup', () => {
    const db = makeTestDb();
    const t = claimed(db);
    answer(db, t, record(db, t).id);
    expect(record(db, t, { setup: ['.env', 'node_modules/'] }).base!.outcome).toBeNull();
    answer(db, t, record(db, t, { sha: HEAD }).id, { outcome: 'passed', exitCode: 0 });
    expect(record(db, t, { sha: HEAD, setup: ['.env'] }).base!.outcome).toBeNull();
    expect(record(db, t, { sha: HEAD }).base!.outcome).toBe('passed');
  });

  it('could not be run counts only within the same execution', () => {
    const db = makeTestDb();
    const t = claimed(db);
    answer(db, t, record(db, t).id, { outcome: 'not_run', reason: 'missing: node_modules/' });
    expect(record(db, t).base).toMatchObject({ outcome: 'not_run', reason: 'missing: node_modules/' });
    expect(record(db, claimed(db)).base!.outcome).toBeNull();
  });

  it('a run that finished keeps its own result and log, also when another task was first', () => {
    const db = makeTestDb();
    const [a, b] = [claimed(db), claimed(db)];
    const [va, vb] = [record(db, a), record(db, b)];
    answer(db, a, va.id, { outcome: 'passed', exitCode: 0 });
    expect(answer(db, b, vb.id, { log: 'own log' }).base).toMatchObject({ outcome: 'failed', exitCode: 1, log: 'own log' });
  });

  it('is refused for a run of another execution, a run that did not fail, or an ended execution', () => {
    const db = makeTestDb();
    const [a, b] = [claimed(db), claimed(db)];
    const va = record(db, a);
    expect(() => answer(db, b, va.id)).toThrow(/verification/);
    expect(() => answer(db, a, record(db, a, { status: 'timed_out' }).id)).toThrow(/verification/);
    submitResult(db, a.key, { summary: 's', executionId: a.executionId });
    expect(() => answer(db, a, va.id)).toThrow();
  });
});

describe('the base mark of a submission', () => {
  function submitted(o: { base?: Partial<RecordBaseCheckInput>; text?: string; summary?: string; status?: VerificationStatus; noRun?: boolean; baseSha?: string | null; headSha?: string; run?: Partial<RecordVerificationInput> }) {
    const db = makeTestDb();
    const t = claimed(db);
    if (!o.noRun) {
      const v = record(db, t, { ...(o.status ? { status: o.status } : {}), ...(o.run ? { run: o.run } : {}) });
      if (o.base) answer(db, t, v.id, o.base);
    }
    submitResult(db, t.key, { summary: o.summary ?? 'Did it.', executionId: t.executionId, verification: o.text ?? 'see the run',
      revision: { headSha: o.headSha ?? HEAD, baseSha: o.baseSha === undefined ? BASE : o.baseSha, source: 'origin' } });
    const detail = getTask(db, t.key).baseMark ?? null;
    const card = listTasks(db)[0]!.baseMark ?? null;
    expect(card && [card.kind, card.text]).toEqual(detail && [detail.kind, detail.text]);
    expect(card?.baseLog).toBeUndefined();
    return detail;
  }

  it.each([
    [{ base: { outcome: 'failed' as const } }, 'fails', 'shown: fails on base bbbbbbb too'],
    [{ base: { outcome: 'passed' as const } }, 'passes', 'shown: passes on base bbbbbbb'],
    [{ base: { outcome: 'passed' as const }, text: CLAIM }, 'claimed_passes', 'claimed, but passes on base bbbbbbb'],
    [{ base: { outcome: 'not_run' as const, reason: 'missing: dist/' } }, 'not_run', 'base could not be run'],
    [{ base: { outcome: 'not_run' as const }, text: CLAIM }, 'claimed', 'claimed, not shown (base could not be run)'],
    [{}, 'not_checked', 'fails; base not checked'],
    [{ text: CLAIM }, 'claimed', 'claimed, not shown'],
    [{ noRun: true, summary: CLAIM }, 'claimed', 'claimed, not shown'],
    [{ base: { outcome: 'failed' as const }, baseSha: 'd'.repeat(40) }, 'not_checked', 'fails; base not checked'],
    [{ base: { outcome: 'failed' as const }, baseSha: null }, 'not_checked', 'fails; base not checked'],
    [{ base: { outcome: 'failed' as const }, headSha: 'e'.repeat(40), text: CLAIM }, 'claimed', 'claimed, not shown'],
    [{ base: { outcome: 'failed' as const }, run: { headBefore: 'e'.repeat(40) }, text: CLAIM }, 'claimed', 'claimed, not shown'],
    [{ base: { outcome: 'failed' as const }, run: { cleanBefore: false }, text: CLAIM }, 'claimed', 'claimed, not shown'],
    [{ base: { outcome: 'failed' as const }, run: { cleanAfter: false }, text: CLAIM }, 'claimed', 'claimed, not shown'],
  ])('%j reads %s', (o, kind, text) => expect(submitted(o)).toMatchObject({ kind, text }));

  it('has no mark without a failure and without a claim, or when the submitted commit is proven', () => {
    expect(submitted({ noRun: true })).toBeNull();
    expect(submitted({ status: 'passed', text: CLAIM })).toBeNull();
  });

  it('carries the reason and the end of both logs on the detail', () => {
    expect(submitted({ base: { outcome: 'not_run', reason: 'missing: dist/' } })).toMatchObject({ reason: 'missing: dist/', runLog: 'branch log', baseLog: 'base log' });
  });
});

describe('the install command for the base run', () => {
  it('is set, trimmed and cleared like the verify command, and rides on the task', () => {
    const db = makeTestDb();
    expect(updateWorkspace(db, 'default', { baseInstallCommand: ' npm ci ' }).baseInstallCommand).toBe('npm ci');
    const t = claimed(db);
    expect(getTask(db, t.key).baseInstallCommand).toBe('npm ci');
    expect(updateWorkspace(db, 'default', { baseInstallCommand: '  ' }).baseInstallCommand).toBeNull();
  });
});
