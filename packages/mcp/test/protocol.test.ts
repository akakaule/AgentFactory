import { describe, it, expect } from 'vitest';
import { buildProtocol, PROTOCOL_VERSION } from '../src/protocol.js';

it.each([true, false])('requires isolated npm workspace dependencies before verification (managed Git: %s)', (managedGit) => {
  const p = buildProtocol({ stage: 'implementation', repoPath: 'C:/Git/AgentFactory', key: 'AF-147',
    branch: 'feature/AF-147-notifications', branchCreated: false, managedGit });
  const setup = p.setup.join('\n');
  expect(setup).toContain('npm ci --cache .npm-cache');
  expect(setup).toContain('package-lock.json');
  expect(setup).toContain('worktree');
  expect(setup).toContain('parent checkout');
  expect(setup).toContain('build before running tests');
});

// Windows repoPaths (c:\Git\...) pasted into a POSIX shell lose their backslashes —
// the worktree lands at a mangled relative path. The protocol must only ever emit
// forward-slash paths, quoted in command strings.
describe('buildProtocol path hygiene', () => {
  it('normalizes a Windows backslash repoPath to forward slashes everywhere', () => {
    const p = buildProtocol({
      stage: 'implementation',
      repoPath: 'c:\\Git\\AgentFactory',
      key: 'AF-13',
      branch: 'feature/AF-13-x',
      branchCreated: true,
    });
    expect(p.worktree).toBe('c:/Git/AgentFactory/.worktrees/AF-13');
    for (const cmd of [...p.setup, ...p.finish]) expect(cmd).not.toContain('\\');
  });

  it('quotes the worktree path in commands so paths with spaces survive', () => {
    const p = buildProtocol({
      stage: 'implementation',
      repoPath: 'c:/My Repos/App',
      key: 'AF-9',
      branch: 'feature/AF-9-y',
      branchCreated: false,
    });
    expect(p.setup[0]).toBe(
      'git worktree add "c:/My Repos/App/.worktrees/AF-9" feature/AF-9-y || git worktree add "c:/My Repos/App/.worktrees/AF-9" -b feature/AF-9-y',
    );
    expect(p.finish).toContain('git worktree remove "c:/My Repos/App/.worktrees/AF-9" && git worktree prune');
  });

  it('trims trailing slashes on repoPath before composing', () => {
    const p = buildProtocol({
      stage: 'implementation',
      repoPath: 'c:\\Git\\AgentFactory\\',
      key: 'AF-1',
      branch: 'feature/AF-1-z',
      branchCreated: true,
    });
    expect(p.worktree).toBe('c:/Git/AgentFactory/.worktrees/AF-1');
  });
});

// One protocol per stage: doc stages carry no git at all — their deliverable goes
// through submit_result fields; only the implementation stage gets branch/worktree.
describe('buildProtocol stage shapes', () => {
  it('description stage: no branch, no worktree, no git commands, doc-submit finish', () => {
    const p = buildProtocol({ stage: 'description', repoPath: 'c:\\Git\\App', key: 'AF-2' });
    expect(p.version).toBe(13);
    expect(p.stage).toBe('description');
    expect(p.setup).toEqual([]);
    expect('branch' in p).toBe(false);
    expect('worktree' in p).toBe(false);
    const finish = p.finish.join('\n');
    expect(finish).toContain('acceptanceCriteria');
    expect(finish).toContain('submit_result');
    expect(finish).toContain('Write the spec'); // the spec stage: implementation follows it directly
    expect(finish).not.toMatch(/git /);
  });

  it('plan stage: read-only repo reference (forward slashes), plan-submit finish', () => {
    const p = buildProtocol({ stage: 'plan', repoPath: 'c:\\Git\\App', key: 'AF-3' });
    expect(p.version).toBe(13);
    expect(p.stage).toBe('plan');
    expect(p.setup).toEqual([]);
    const finish = p.finish.join('\n');
    expect(finish).toContain('c:/Git/App');
    expect(finish).not.toContain('\\');
    expect(finish).toContain('plan');
    expect(finish).toContain('submit_result');
    expect(finish).not.toMatch(/git worktree|git push|git commit/);
  });

  it('description stage keeps the spec proportionate and adds no scope', () => {
    const finish = buildProtocol({ stage: 'description', repoPath: 'c:/Git/App', key: 'AF-5' }).finish.join('\n');
    expect(finish).toMatch(/proportionate/i);
    expect(finish).toMatch(/do not add criteria for work the task did not ask for/i);
    expect(finish).toMatch(/at most 8 acceptance criteria/i);
    // no author criteria to keep: the writer defines them
    expect(finish).not.toMatch(/already has acceptance criteria/i);
  });

  it('description stage keeps acceptance criteria the task already has, only sharpening them', () => {
    const finish = buildProtocol({ stage: 'description', repoPath: 'c:/Git/App', key: 'AF-6', existingCriteria: true }).finish.join('\n');
    expect(finish).toMatch(/already has acceptance criteria/i);
    expect(finish).toMatch(/keep them/i);
    expect(finish).toMatch(/do not grow the list past 8/i);
    expect(finish).toMatch(/proportionate/i);
  });

  // The board wraps text itself; column-wrapped prose renders as a ragged narrow block there.
  it.each(['description', 'plan'] as const)('%s stage tells the writer not to hard-wrap prose', (stage) => {
    const p = buildProtocol({ stage, repoPath: 'c:/Git/App', key: 'AF-4' });
    expect(p.finish.join(' ')).toMatch(/do NOT hard-wrap/);
  });

  it('implementation stage carries the stage discriminator alongside branch/worktree', () => {
    const p = buildProtocol({
      stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-4',
      branch: 'feature/AF-4-w', branchCreated: true,
    });
    expect(p.version).toBe(13);
    expect(p.stage).toBe('implementation');
    expect(p.branch).toBe('feature/AF-4-w');
    expect(p.worktree).toBe('c:/Git/App/.worktrees/AF-4');
  });

  it('v9: a task whose spec stage was skipped asks the worker to write and submit acceptance criteria', () => {
    const p = buildProtocol({
      stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-7',
      branch: 'feature/AF-7-typo', branchCreated: true, defineCriteria: true,
    });
    expect(p.setup.join('\n')).toMatch(/skipped the spec stage/);
    expect(p.setup.join('\n')).toMatch(/2–5 acceptance criteria/);
    const submit = p.finish.at(-1)!;
    expect(submit).toMatch(/`acceptanceCriteria`/);
    expect(submit).toMatch(/`criteria`: one `\{ id, claim \}` per criterion you wrote/);
  });

  it('a task with real criteria is not asked to write them', () => {
    const p = buildProtocol({
      stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-8',
      branch: 'feature/AF-8-x', branchCreated: true, criteria: [{ id: 'AC1', name: 'Race' }],
    });
    expect(p.setup.join('\n')).not.toMatch(/skipped the spec stage/);
    expect(p.finish.at(-1)!).not.toMatch(/`acceptanceCriteria`/);
    expect(p.finish.at(-1)!).toMatch(/Ids: AC1 Race/);
  });

  it('implementation finish runs the workspace verify command before push and worktree removal', () => {
    const p = buildProtocol({
      stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-6',
      branch: 'feature/AF-6-x', branchCreated: true, verifyCommand: 'npm test && npm run build',
    });
    if (p.stage !== 'implementation') throw new Error('expected implementation protocol');
    const verifyIdx = p.finish.findIndex((s) => s.includes('npm test && npm run build'));
    const pushIdx = p.finish.findIndex((s) => s.includes('git push'));
    const removeIdx = p.finish.findIndex((s) => s.includes('git worktree remove'));
    expect(verifyIdx).toBeGreaterThanOrEqual(0);
    expect(verifyIdx).toBeLessThan(pushIdx);   // must pass before pushing
    expect(verifyIdx).toBeLessThan(removeIdx); // runs while the worktree still exists
    expect(p.finish.join('\n')).toContain('verification');
  });

  it('implementation finish includes CI lint, formatting and type checks before push by default', () => {
    const p = buildProtocol({
      stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-7',
      branch: 'feature/AF-7-y', branchCreated: true,
    });
    expect(p.finish.join('\n')).toMatch(/tests and build/i);
    const verifyIdx = p.finish.findIndex(s => /formatting/.test(s));
    expect(verifyIdx).toBeGreaterThanOrEqual(0);
    expect(verifyIdx).toBeLessThan(p.finish.findIndex(s => s.includes('git push')));
    expect(p.finish[verifyIdx]).toMatch(/lint.*formatting.*type checks/);
  });
});

// A fresh task branch is created from the latest default branch; reclaims reuse the
// existing pushed branch untouched (re-basing would diverge from its open PR).
describe('buildProtocol worktree base', () => {
  const impl = (extra: Record<string, unknown>) =>
    buildProtocol({ stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-5', branch: 'feature/AF-5-a', ...extra } as Parameters<typeof buildProtocol>[0]);

  it('first claim with a fetchable base: git fetch, then create the branch from that ref', () => {
    const p = impl({ branchCreated: true, base: { ref: 'origin/main', fetch: true } });
    expect(p.setup.slice(0, -1)).toEqual([
      'git fetch origin',
      'git worktree add "c:/Git/App/.worktrees/AF-5" -b feature/AF-5-a origin/main',
    ]);
  });

  it('first claim with a no-fetch base (local default, no origin): create from the ref, no fetch', () => {
    const p = impl({ branchCreated: true, base: { ref: 'master', fetch: false } });
    expect(p.setup.slice(0, -1)).toEqual(['git worktree add "c:/Git/App/.worktrees/AF-5" -b feature/AF-5-a master']);
  });

  it('first claim without a resolvable base: falls back to branching from current HEAD', () => {
    const p = impl({ branchCreated: true });
    expect(p.setup.slice(0, -1)).toEqual(['git worktree add "c:/Git/App/.worktrees/AF-5" -b feature/AF-5-a']);
  });

  it('reclaim reuses the existing branch first, and only a missing one is created from the base', () => {
    const p = impl({ branchCreated: false, base: { ref: 'origin/main', fetch: true } });
    // reuse-first so a real reclaim keeps its commits. The fetch lets git restore a branch that
    // is only on origin (its local copy is removed when a task is cancelled); the fallback creates
    // one that exists nowhere from the default branch, not from whatever the main checkout is on.
    expect(p.setup.slice(0, -1)).toEqual([
      'git fetch origin',
      'git worktree add "c:/Git/App/.worktrees/AF-5" feature/AF-5-a || git worktree add "c:/Git/App/.worktrees/AF-5" -b feature/AF-5-a origin/main',
    ]);
  });

  it('reclaim with a no-fetch base (no origin): no fetch, the fallback still names the base', () => {
    const p = impl({ branchCreated: false, base: { ref: 'master', fetch: false } });
    expect(p.setup.slice(0, -1)).toEqual([
      'git worktree add "c:/Git/App/.worktrees/AF-5" feature/AF-5-a || git worktree add "c:/Git/App/.worktrees/AF-5" -b feature/AF-5-a master',
    ]);
  });

  it('reclaim recovers (does not strand) when the named branch was never created', () => {
    // Stranding scenario: first claim persisted the branch name, then died before its
    // `git worktree add -b` ran, so the ref does not exist. The reclaim setup must contain a
    // create fallback so `git worktree add <wt> <branch>` failing does not brick the task.
    const p = impl({ branchCreated: false });
    expect(p.setup.slice(0, -1)).toHaveLength(1);
    expect(p.setup[0]).toContain(' || git worktree add ');
    expect(p.setup[0]!.endsWith('-b feature/AF-5-a')).toBe(true);
  });

  it('rejects an unsafe base ref (defense-in-depth) and falls back to current HEAD', () => {
    const p = impl({ branchCreated: true, base: { ref: '--upload-pack=evil', fetch: false } });
    expect(p.setup.slice(0, -1)).toEqual(['git worktree add "c:/Git/App/.worktrees/AF-5" -b feature/AF-5-a']);
  });
});

// Protocol v7: the worker never opens a PR. It pushes before review; the watcher opens the PR
// after the implementation review is approved (GitHub and Azure DevOps alike).
describe('buildProtocol: criterion claims (v8)', () => {
  const impl = (criteria?: Array<{ id: string; name: string | null }>) =>
    buildProtocol({ stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-9', branch: 'feature/AF-9-x', branchCreated: true, ...(criteria ? { criteria } : {}) });

  it('the submit step asks for one claim per criterion and lists the task\'s ids', () => {
    const submit = impl([{ id: 'AC1', name: 'Race' }, { id: 'AC2', name: null }, { id: 'AC3', name: 'Logs' }]).finish.find((s) => s.includes('submit_result'))!;
    expect(submit).toContain('`criteria`: one `{ id, claim }` per acceptance criterion');
    expect(submit).toContain('which test proves it');
    expect(submit).toContain('Ids: AC1 Race, AC2, AC3 Logs.');
  });

  it('asks for no claims when the task has no criteria', () => {
    for (const p of [impl(), impl([])]) expect(p.finish.join('\n')).not.toContain('`criteria`');
  });

  it('the spec stage asks for numbered, named acceptance criteria so they parse', () => {
    const finish = buildProtocol({ stage: 'description', repoPath: 'c:/Git/App', key: 'AF-2' }).finish.join('\n');
    expect(finish).toContain('Write the acceptance criteria as a numbered list, one verifiable criterion per item, each starting with a short name and a dash (`4. Race — two supervisors …`).');
  });
});

describe('buildProtocol: no worker PR step (v7)', () => {
  const impl = (extra: Record<string, unknown>) =>
    buildProtocol({ stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-8', branch: 'feature/AF-8-pr', branchCreated: true, ...extra } as Parameters<typeof buildProtocol>[0]);

  it('emits no gh pr step and asks for no PR link, plain or managed git', () => {
    for (const p of [impl({}), impl({ managedGit: true })]) {
      const all = [...p.setup, ...p.finish].join('\n');
      expect(all).not.toContain('gh pr');
      expect(all).not.toContain("(kind 'pr')");
    }
  });

  it('still pushes before removing the worktree and submitting (push before review)', () => {
    const p = impl({});
    const pushIdx = p.finish.findIndex((s) => s.includes('git push'));
    const removeIdx = p.finish.findIndex((s) => s.includes('git worktree remove'));
    const submitIdx = p.finish.findIndex((s) => s.includes('submit_result'));
    expect(pushIdx).toBeGreaterThanOrEqual(0);
    expect(pushIdx).toBeLessThan(removeIdx);
    expect(removeIdx).toBeLessThan(submitIdx);
  });
});

// v10: a managed-git worker runs the verify command through task_git, which records the run and
// binds it to the submission — so the worker neither runs it in a shell nor reports an outcome.
describe('buildProtocol v10 managed-git verify', () => {
  const impl = (managedGit: boolean) => buildProtocol({
    stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-9',
    branch: 'feature/AF-9-v', branchCreated: true, managedGit, verifyCommand: 'npm test',
  });

  it('PROTOCOL_VERSION is 12', () => {
    expect(PROTOCOL_VERSION).toBe(13);
    expect(impl(true).version).toBe(13);
  });

  it('v11: every stage tells the worker how to ask a human decision', () => {
    for (const p of [impl(true), buildProtocol({ stage: 'description', repoPath: 'c:/Git/App', key: 'AF-9' }), buildProtocol({ stage: 'plan', repoPath: 'c:/Git/App', key: 'AF-9' })]) {
      expect(p.blocked).toMatch(/update_status/);
      expect(p.blocked).toMatch(/decision/);
      expect(p.blocked).toMatch(/feedback/);
    }
  });

  it('managed git calls task_git verify before task_git push', () => {
    const steps = impl(true).finish.join('\n');
    const verifyIdx = steps.indexOf('action: "verify"');
    expect(verifyIdx).toBeGreaterThanOrEqual(0);
    expect(verifyIdx).toBeLessThan(steps.indexOf('action: "push"'));
    expect(steps.indexOf('action: "commit"')).toBeLessThan(verifyIdx);
  });

  it.each([true, false])('says when a failure may be called older than the change (managed Git: %s)', (managedGit) => {
    expect(impl(managedGit).finish.join('\n')).toContain('Say that a failure is older than your change only when it was shown on the base commit.');
  });

  it('managed git is not asked to report a verification outcome', () => {
    const steps = impl(true).finish.join('\n');
    expect(steps).not.toContain('Report its outcome via submit_result');
    expect(steps).not.toContain('`verification`');
  });

  it('non-managed workers keep the shell verify step and the verification deliverable', () => {
    const p = impl(false);
    const steps = p.finish.join('\n');
    expect(steps).toContain('Run `npm test` from the worktree root; it MUST pass before you push. Report its outcome via submit_result `verification`.');
    expect(p.finish.at(-1)).toContain('the `verification` outcome');
    expect(steps).not.toContain('action: "verify"');
  });

  it('every stage instructs workers to keep the result summary short and concise', () => {
    for (const p of [
      impl(true),
      buildProtocol({ stage: 'description', repoPath: 'c:/Git/App', key: 'AF-9' }),
      buildProtocol({ stage: 'plan', repoPath: 'c:/Git/App', key: 'AF-9' }),
    ]) {
      expect(p.finish.join('\n')).toMatch(/short and concise/i);
    }
  });

  it('v12: asks for stakeholderSummary in the User Story language only on ADO-linked implementation tasks', () => {
    const ado = buildProtocol({
      stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-9',
      branch: 'feature/AF-9-v', branchCreated: true, adoLinked: true,
    });
    const plain = impl(true);
    expect(ado.finish.at(-1)).toContain('`stakeholderSummary`');
    expect(ado.finish.at(-1)).toMatch(/same language as the User Story/i);
    expect(ado.finish.at(-1)).toMatch(/non-technical/i);
    expect(plain.finish.join('\n')).not.toContain('stakeholderSummary');
  });

  it('adds containerized Dagger CI guidance when verifyCommand invokes dagger (managed and unmanaged)', () => {
    for (const managedGit of [true, false]) {
      const p = buildProtocol({
        stage: 'implementation', repoPath: 'c:/Git/App', key: 'AF-9',
        branch: 'feature/AF-9-v', branchCreated: true, managedGit,
        verifyCommand: 'dagger --progress=plain call ci',
      });
      const finish = p.finish.join('\n');
      expect(finish).toContain('dagger --progress=plain call ci');
      expect(finish).toMatch(/containerized Dagger CI pipeline/i);
    }
    expect(impl(true).finish.join('\n')).not.toMatch(/containerized Dagger CI/i);
  });
});
