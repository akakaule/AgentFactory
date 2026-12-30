import { describe, it, expect, vi } from 'vitest';
import { resolve } from 'node:path';
import { openCore } from '@agentfactory/core';
import { Reviewer, sanitizeReviewEnv } from '../src/reviewer.js';
import { makeCore, seedInReview, aiReviewBody, makeConfig, makeDeps, makeFakeSpawn, makeFakeConsole } from './helpers.js';
import { expectedRevisionOf } from '@agentfactory/core';

// ---------------------------------------------------------------------------
// delivering-feedback evaluation
// ---------------------------------------------------------------------------
describe('delivering-feedback evaluation', () => {
  it('evaluates a forwarded PR comment on a delivering task and posts a feedback-eval/v1 verdict', async () => {
    // a github origin so approve routes in_review → delivering
    const core = openCore(':memory:', { resolveOrigin: () => 'https://github.com/o/r' });
    core.createWorkspace({ name: 'ws', repoPath: '/repo/ws' });
    const key = seedInReview(core, 'ws', 'Delivered feature', 'implementation');
    core.reviewApprove(key, undefined, undefined, expectedRevisionOf(core.getTask(key)));
    expect(core.getTask(key).status).toBe('delivering');
    core.addPrFeedback(key, { feedback: 'the null check is missing' });

    const verdict = 'feedback-eval/v1 - warranted\nreal issue\n```json\n{"disposition":"warranted","reasoning":"npe","suggestedChange":"add a guard"}\n```';
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { readOutput: () => verdict, console: makeFakeConsole() }));

    await r.tick();
    expect(calls.length).toBe(1);
    expect(calls[0]!.req.stdin).toContain('the null check is missing'); // the eval prompt carries the feedback
    expect(calls[0]!.req.stdin).toContain('feedback-eval/v1 - <disposition>'); // the eval output contract

    await calls[0]!.child.exit(0); // the engine finishes → reviewer reaps + posts the verdict
    const comments = core.getTask(key).activity.filter((a) => a.type === 'comment');
    expect(comments.some((a) => a.body.startsWith('feedback-eval/v1 - warranted'))).toBe(true);

    // a second tick does not re-evaluate (a later feedback-eval now exists)
    await r.tick();
    expect(calls.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// repoPath overrides (#46 remote review)
// ---------------------------------------------------------------------------
describe('repoPathOverrides', () => {
  const LOCAL = process.platform === 'win32' ? 'C:\\clones\\ws' : '/clones/ws';

  it.each([false, true])('plan prompt supplies the absolute local repository (override: %s)', async (override) => {
    const core = makeCore('ws', './target-repo');
    seedInReview(core, 'ws', 'Grounded plan', 'plan');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(override ? { repoPathOverrides: { ws: LOCAL } } : {}),
      makeDeps(core, spawn, { console: makeFakeConsole() }));
    await r.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.req.stdin).toContain(resolve(override ? LOCAL : './target-repo'));
    expect(calls[0]!.req.stdin).toContain('Inspect the relevant files read-only');
    expect(calls[0]!.req.cwd).toBe('/logs');
    if (override) expect(calls[0]!.req.stdin).not.toContain('./target-repo');
  });

  it('computeDiff runs against the machine-local clone when an override is set', async () => {
    const core = makeCore('ws', '/board-machine/ws');
    seedInReview(core, 'ws', 'Remote diff', 'implementation', undefined, false);
    const { spawn } = makeFakeSpawn();
    const diffRepos: string[] = [];
    const computeDiff = async (repoPath: string, _branch: string) => {
      diffRepos.push(repoPath);
      return { baseRef: 'main', diff: 'diff --git a/a b/a\n+x', commits: 1 };
    };
    const r = new Reviewer(
      makeConfig({ db: undefined, board: { url: 'http://b' }, repoPathOverrides: { ws: LOCAL } }),
      makeDeps(core, spawn, { computeDiff, console: makeFakeConsole() }),
    );

    await r.tick();
    expect(diffRepos).toEqual([LOCAL]);
  });

  it('without an override the board path is used, as before', async () => {
    const core = makeCore('ws', '/board-machine/ws');
    seedInReview(core, 'ws', 'Local diff', 'implementation', undefined, false);
    const { spawn } = makeFakeSpawn();
    const diffRepos: string[] = [];
    const computeDiff = async (repoPath: string, _branch: string) => {
      diffRepos.push(repoPath);
      return { baseRef: 'main', diff: 'diff --git a/a b/a\n+x', commits: 1 };
    };
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { computeDiff, console: makeFakeConsole() }));

    await r.tick();
    expect(diffRepos).toEqual(['/board-machine/ws']);
  });
});

// ---------------------------------------------------------------------------
// poll + spawn + dedup
// ---------------------------------------------------------------------------
describe('poll + spawn', () => {
  it('spawns nothing when no task is in_review', async () => {
    const core = makeCore();
    seedInReview(core, 'ws', 'Done already'); // in_review, but we will skip after reviewing
    const { spawn, calls } = makeFakeSpawn();
    // pre-mark it reviewed so the queue is effectively empty
    const key = core.listTasks({ status: 'in_review' })[0]!.key;
    core.addComment(key, { actor: 'agent', body: aiReviewBody(1) });
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));
    await r.tick();
    expect(calls.length).toBe(0);
  });

  it('reports the version of its own build with its heartbeat', async () => {
    const core = makeCore();
    const { spawn } = makeFakeSpawn();
    const r = new Reviewer(makeConfig({ name: 'reviewer-vm' }), { ...makeDeps(core, spawn, { console: makeFakeConsole() }), version: '0.3.0-2-gabc1234' });
    await r.tick();
    expect(core.listSupervisors().find((s) => s.name === 'reviewer-vm')?.version).toBe('0.3.0-2-gabc1234');
  });

  it('reports the host it runs on with its heartbeat', async () => {
    const core = makeCore();
    const { spawn } = makeFakeSpawn();
    const r = new Reviewer(makeConfig({ name: 'reviewer-vm' }), { ...makeDeps(core, spawn, { console: makeFakeConsole() }), host: 'agentvm01' });
    await r.tick();
    expect(core.listSupervisors().find((s) => s.name === 'reviewer-vm')?.host).toBe('agentvm01');
  });

  it('a second reviewer racing for the same task spawns nothing and does not skip-list it', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Contended review', 'implementation');
    const first = makeFakeSpawn();
    const second = makeFakeSpawn();
    const secondLog = makeFakeConsole();
    const r1 = new Reviewer(makeConfig(), makeDeps(core, first.spawn, { console: makeFakeConsole() }));
    const r2 = new Reviewer(makeConfig(), makeDeps(core, second.spawn, { console: secondLog }));

    await r1.tick();
    await r2.tick(); // budget remains, but r1's live review execution owns the task

    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
    expect(r2.isSkipListed(key)).toBe(false);
    expect(secondLog.errors).toEqual([]);
    expect(core.getRetryBudget(key, 'reviewer:implementation')).toMatchObject({ attemptsUsed: 1 });
  });

  it("never cancels a dispatcher's live pre-claim execution between the dispatcher's own ticks", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const T0 = Date.parse('2026-10-22T12:00:00.000Z');
      vi.setSystemTime(T0);
      const core = makeCore();
      const t = core.createTask({ title: 'Queued for a worker', spec: 'S', acceptanceCriteria: 'A', workspace: 'ws' });
      core.updateStatus(t.key, 'queued', 'human');
      // a dispatcher polling every 60s reserved + spawned at T0; its worker has not claimed yet
      const execution = core.reserveExecution(t.key, { operation: 'dispatcher:implementation', maxAttempts: 2, owner: `ws#${t.key}`, startImmediately: true })!;
      vi.setSystemTime(T0 + 45_000);

      const { spawn } = makeFakeSpawn();
      await new Reviewer(makeConfig(), makeDeps(core, spawn, { now: () => Date.now(), console: makeFakeConsole() })).tick();

      expect(core.getCurrentExecution(t.key)?.id).toBe(execution.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a tick overlapping a slow diff does not double-spawn the same review', async () => {
    const core = makeCore();
    seedInReview(core, 'ws', 'Slow diff', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    // computeDiff slower than the poll interval — the second safeTick fires mid-diff,
    // before the first tick has registered the session in `running`
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const computeDiff = async () => {
      await gate;
      return { baseRef: 'main', diff: 'diff --git a/a.ts b/a.ts\n+code', commits: 1 };
    };
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole(), computeDiff }));

    const first = r.safeTick();
    const second = r.safeTick(); // must be a no-op, not a duplicate review
    release();
    await Promise.all([first, second]);

    expect(calls.length).toBe(1);
  });

  it('spawns a codex review with the prompt on stdin and the diff in the prompt', async () => {
    const core = makeCore();
    seedInReview(core, 'ws', 'Build it', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await r.tick();
    expect(calls.length).toBe(1);
    const req = calls[0]!.req;
    expect(req.command).toBe('codex.exe');
    expect(req.args[0]).toBe('exec');
    expect(req.args).toContain('--output-last-message');
    expect(req.args.at(-1)).toBe('-'); // prompt rides stdin, not argv
    expect(req.cwd).toBe('/logs'); // neutral dir — not the repo
    expect(req.stdin).toContain('=== DIFF ==='); // implementation prompt carries the diff
    expect(req.stdin).toContain('diff --git'); // the computed diff body
    expect(req.stdin).toContain('ai-review/v1 - <N> findings (codex)'); // the output contract
  });

  it('resolves a decorated branch-link label to a clean git ref before diffing', async () => {
    const core = makeCore();
    // The agent decorated the branch link's label with a trailing annotation — the whole
    // string must NOT reach git as a ref (it would fail SAFE_REF and skip-list the review).
    seedInReview(core, 'ws', 'Conflict fix', 'implementation', 'feature/af-x (PR 4703 source — conflict fix pushed here)', false);
    let seen: string | undefined;
    const computeDiff = async (_repo: string, branch: string) => {
      seen = branch;
      return { baseRef: 'main', diff: 'diff --git a/a.ts b/a.ts\n+code', commits: 1 };
    };
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { computeDiff, console: makeFakeConsole() }));

    await r.tick();
    expect(seen).toBe('feature/af-x'); // bare ref, annotation stripped
    expect(calls.length).toBe(1); // review prepared, not burned/skip-listed
  });

  it('does not re-review a task that already has a current verdict (dedup)', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Reviewed', 'implementation');
    core.addComment(key, { actor: 'agent', body: aiReviewBody(1) }); // findings, current
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await r.tick();
    expect(calls.length).toBe(0);
  });

  it('does not double-spawn a task whose review is still in flight', async () => {
    const core = makeCore();
    seedInReview(core, 'ws', 'Slow review', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await r.tick();
    await r.tick(); // still running (no exit) → no second spawn
    expect(calls.length).toBe(1);
  });

  it('re-reviews a task whose verdict is pending (a newer result superseded the review)', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Reopened', 'implementation');
    core.addComment(core.getTask(key).key, { actor: 'agent', body: aiReviewBody(1) }); // review R
    core.reviewRequestChanges(key, { feedback: 'please redo' }); // in_review → queued
    core.claimNextTask({ workspace: 'ws', claimedBy: 'worker-2' }); // → in_progress
    core.submitResult(key, {
      summary: 'redone',
      links: [{ kind: 'branch', label: 'feature/af-x', url: 'https://example.test/b' }],
    }); // result B (newest) → in_review, superseding R

    expect(core.getTask(key).aiReview?.verdict).toBe('pending'); // precondition
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await r.tick();
    expect(calls.length).toBe(1); // pending ⇒ re-reviewed
  });
});

// ---------------------------------------------------------------------------
// otel token capture (bind the review's usage to the task)
// ---------------------------------------------------------------------------
describe('otel token capture', () => {
  it('codex review: injects the otlp-http exporter via -c with the literal task key (and keeps AF_TASK_KEY as a session marker)', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Build it', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const cfg = makeConfig({ engine: 'codex', otel: { endpoint: 'http://localhost:8787', token: 'svc' } });
    const r = new Reviewer(cfg, makeDeps(core, spawn, { console: makeFakeConsole() }));

    await r.tick();
    const { args, env } = calls[0]!.req;
    const override = args[args.indexOf('-c') + 1]!;
    expect(override).toContain('otel.exporter={otlp-http={endpoint="http://localhost:8787/v1/logs"');
    expect(override).toContain(`X-Task-Key="${key}"`);
    expect(override).toContain('Authorization="Bearer svc"');
    expect(override).toContain('X-AF-Role="review"');
    expect(env['AF_TASK_KEY']).toBe(key);
    expect(env['AF_OTEL_TOKEN']).toBe('svc');
    expect(env['OTEL_RESOURCE_ATTRIBUTES']).toBeUndefined(); // codex gets -c config, not the OTLP env
  });

  it('claude review: sets the OTLP env + a task.key resource attribute', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Build it', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const cfg = makeConfig({ engine: 'claude', otel: { endpoint: 'http://localhost:8787', token: 'svc' } });
    const r = new Reviewer(cfg, makeDeps(core, spawn, { console: makeFakeConsole() }));

    await r.tick();
    const env = calls[0]!.req.env;
    expect(env['OTEL_EXPORTER_OTLP_ENDPOINT']).toBe('http://localhost:8787');
    expect(env['OTEL_EXPORTER_OTLP_HEADERS']).toContain('Bearer svc');
    expect(env['OTEL_RESOURCE_ATTRIBUTES']).toContain(`task.key=${key}`);
    expect(env['OTEL_RESOURCE_ATTRIBUTES']).toContain('af.worker=');
    expect(env['OTEL_RESOURCE_ATTRIBUTES']).toContain('af.role=review');
    expect(env['AF_TASK_KEY']).toBeUndefined(); // claude reads the env, not config.toml
  });

  it('no otel block: spawns without any OTel env (unattributed, as before)', async () => {
    const core = makeCore();
    seedInReview(core, 'ws', 'Build it', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await r.tick();
    const env = calls[0]!.req.env;
    expect(env['AF_TASK_KEY']).toBeUndefined();
    expect(env['OTEL_RESOURCE_ATTRIBUTES']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// posting verdicts (codex: verdict from the output file)
// ---------------------------------------------------------------------------
describe('posting verdicts', () => {
  it('a clean DOC-stage verdict auto-advances the task off in_review', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Describe it', 'description');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { readOutput: () => aiReviewBody(0), console: makeFakeConsole() }));

    await r.tick();
    expect(calls[0]!.req.stdin).toContain('=== SPEC (the deliverable under review) ===');
    await calls[0]!.child.exit(0); // codex finished; its output file holds a clean verdict

    const t = core.getTask(key);
    expect(t.status).toBe('queued'); // advanced off in_review by the add_comment hook
    expect(t.stage).toBe('implementation'); // spec (description) → implementation
  });

  it('an IMPLEMENTATION verdict posts but stays in_review (human-gated)', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Build it', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { readOutput: () => aiReviewBody(0), console: makeFakeConsole() }));

    await r.tick();
    await calls[0]!.child.exit(0);

    const t = core.getTask(key);
    expect(t.status).toBe('in_review'); // implementation never auto-advances
    expect(t.aiReview?.verdict).toBe('clean');
  });

  it('error findings on a DOC stage post and keep the task in_review', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Plan it', 'plan');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { readOutput: () => aiReviewBody(2, 'codex', 'error'), console: makeFakeConsole() }));

    await r.tick();
    await calls[0]!.child.exit(0);

    const t = core.getTask(key);
    expect(t.status).toBe('in_review'); // a must-fix finding escalates to a human
    expect(t.aiReview?.verdict).toBe('findings');
    expect(t.aiReview?.findings).toBe(2);
  });

  it('warnings on a DOC stage post and the task still advances', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Plan it', 'plan');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { readOutput: () => aiReviewBody(2), console: makeFakeConsole() }));

    await r.tick();
    await calls[0]!.child.exit(0);

    const t = core.getTask(key);
    expect(t.status).toBe('queued');
    expect(t.stage).toBe('implementation');
  });

  it('prepends the ai-review/v1 marker when the engine output lacks it', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'No marker', 'implementation');
    const raw = 'I reviewed the diff.\n```json\n{"reviewer":"codex","verdict":"clean","findings":[]}\n```';
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig(), makeDeps(core, spawn, { readOutput: () => raw, console: makeFakeConsole() }));

    await r.tick();
    await calls[0]!.child.exit(0);

    const t = core.getTask(key);
    const comment = t.activity.find((a) => a.type === 'comment');
    expect(comment!.body.startsWith('ai-review/v1')).toBe(true);
    expect(t.aiReview?.verdict).toBe('clean'); // still parses into a clean verdict
  });

  it('claude engine: the verdict comes from stdout, args are the headless json form', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Build it', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(makeConfig({ engine: 'claude' }), makeDeps(core, spawn, { console: makeFakeConsole() }));

    await r.tick();
    const req = calls[0]!.req;
    expect(req.command).toBe('claude.exe');
    expect(req.args).toEqual(['-p', '--output-format', 'json', '--permission-mode', 'plan', '--strict-mcp-config']);
    expect(req.stdin).toContain('ai-review/v1');

    calls[0]!.child.emitStdout(aiReviewBody(0, 'claude')); // claude streams the verdict on stdout
    await calls[0]!.child.exit(0);
    expect(core.getTask(key).aiReview?.verdict).toBe('clean');
  });
});

// ---------------------------------------------------------------------------
// failure paths — advisory (no verdict, no status change) but posts a failure/v1
// note so the operator sees the auto-review didn't run; burn an attempt, skip-list
// ---------------------------------------------------------------------------
describe('failure paths', () => {
  const failureNote = (t: { activity: { type: string; body: string }[] }) =>
    t.activity.some((a) => a.type === 'comment' && a.body.startsWith('failure/v1'));

  it('clears a prior Codex output file before starting a reused attempt number', async () => {
    const core = makeCore();
    seedInReview(core, 'ws', 'Fresh output', 'implementation');
    const { spawn } = makeFakeSpawn();
    const cleared: string[] = [];
    const deps = {
      ...makeDeps(core, spawn),
      clearOutput: (path: string) => void cleared.push(path),
    };
    const r = new Reviewer(makeConfig(), deps);

    await r.tick();

    expect(cleared).toEqual(['/logs/AF-1-review-1.out']);
  });

  it('an empty verdict posts a failure note, burns an attempt, and skip-lists at maxAttempts', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Empties', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const r = new Reviewer(makeConfig({ maxAttempts: 2 }), makeDeps(core, spawn, { readOutput: () => '', console: log }));

    await r.tick(); // attempt 1 — engine exits 0 but wrote nothing
    await calls[0]!.child.exit(0);
    let t = core.getTask(key);
    expect(failureNote(t)).toBe(true); // failure/v1 note posted
    expect(t.failure?.reason).toBe('review_failed'); // surfaces as the task's current failure
    expect(t.failure?.source).toBe('reviewer');
    expect(t.failure?.skipListed).toBe(false);
    expect(t.status).toBe('in_review'); // advisory — no status change
    expect(t.aiReview).toBeNull(); // no verdict
    expect(r.isSkipListed(key)).toBe(false);

    await r.tick(); // attempt 2 — same, burns the last attempt
    expect(calls.length).toBe(2);
    expect(calls[1]!.req.args).toContain('exec'); // a fresh codex review
    await calls[1]!.child.exit(0);
    t = core.getTask(key);
    expect(t.failure?.skipListed).toBe(true); // out of attempts ⇒ needs a human
    expect(r.isSkipListed(key)).toBe(true);
    expect(log.warnings.some((w) => w.includes('maxAttempts'))).toBe(true);

    await r.tick(); // skip-listed — no further spawns
    expect(calls.length).toBe(2);
  });

  it('accepts a completed Codex verdict visible at the timeout boundary', async () => {
    let nowMs = 0;
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Finished at the boundary', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const terminated: unknown[] = [];
    const deps = {
      ...makeDeps(core, spawn, { now: () => nowMs, readOutput: () => aiReviewBody(0), console: log }),
      terminateProcessTree: (child: unknown) => {
        terminated.push(child);
        calls[0]!.child.kill('SIGKILL');
      },
    };
    const r = new Reviewer(
      makeConfig({ reviewMinutes: 10 }),
      deps,
    );

    await r.tick(); // spawn at t=0
    expect(calls.length).toBe(1);

    nowMs = 11 * 60_000; // past the 10-minute cap
    await r.tick();

    expect(terminated).toEqual([calls[0]!.child]);
    expect(core.getTask(key).aiReview?.verdict).toBe('clean');
    expect(core.getTask(key).failure).toBeNull();
    expect(r.isSkipListed(key)).toBe(false);
  });

  it('a true timeout terminates the process tree, posts a failure note, and burns an attempt', async () => {
    let nowMs = 0;
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Hangs', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const log = makeFakeConsole();
    const terminated: unknown[] = [];
    const deps = {
      ...makeDeps(core, spawn, { now: () => nowMs, readOutput: () => '', console: log }),
      terminateProcessTree: (child: unknown) => {
        terminated.push(child);
        calls[0]!.child.kill('SIGKILL');
      },
    };
    const r = new Reviewer(makeConfig({ reviewMinutes: 10 }), deps);

    await r.tick();
    nowMs = 11 * 60_000;
    await r.tick();

    expect(terminated).toEqual([calls[0]!.child]);
    const t = core.getTask(key);
    expect(failureNote(t)).toBe(true);
    expect(t.failure?.reason).toBe('review_failed');
    expect(t.status).toBe('in_review');
    expect(r.isSkipListed(key)).toBe(false);
    expect(log.warnings.some((w) => w.includes('timed out'))).toBe(true);
  });

  it('accepts a Codex verdict that appears while the timed-out process tree is terminating', async () => {
    let nowMs = 0;
    let verdict = '';
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Finishes while terminating', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    const deps = {
      ...makeDeps(core, spawn, { now: () => nowMs, readOutput: () => verdict, console: makeFakeConsole() }),
      terminateProcessTree: () => {
        verdict = aiReviewBody(0);
        calls[0]!.child.kill('SIGKILL');
      },
    };
    const r = new Reviewer(makeConfig({ reviewMinutes: 10 }), deps);

    await r.tick();
    nowMs = 11 * 60_000;
    await r.tick();

    expect(core.getTask(key).aiReview?.verdict).toBe('clean');
    expect(core.getTask(key).failure).toBeNull();
    expect(r.isSkipListed(key)).toBe(false);
  });

  it('an operator restart clears a reviewer skip-list and retries from attempt one', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Retry review', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    let verdict = '';
    const r = new Reviewer(
      makeConfig({ maxAttempts: 2 }),
      makeDeps(core, spawn, { readOutput: () => verdict, console: makeFakeConsole() }),
    );

    await r.tick();
    await calls[0]!.child.exit(0);
    await r.tick();
    await calls[1]!.child.exit(0);
    expect(r.isSkipListed(key)).toBe(true);
    expect(core.getTask(key).failure?.skipListed).toBe(true);

    core.restartTask(key);
    await r.tick();

    expect(r.isSkipListed(key)).toBe(false);
    expect(calls.length).toBe(3);
    expect(calls[2]!.req.args).toContain('/logs/AF-1-review-1.out');
    verdict = aiReviewBody(0);
    await calls[2]!.child.exit(0);
    expect(core.getTask(key).aiReview?.verdict).toBe('clean');
    expect(core.getTask(key).failure).toBeNull();
  });

  it('a later successful review supersedes the failure note (failure cleared)', async () => {
    const core = makeCore();
    const key = seedInReview(core, 'ws', 'Recovers', 'implementation');
    const { spawn, calls } = makeFakeSpawn();
    let reviewN = 0; // codex reads its verdict from readOutput: empty first (fail), clean second
    const r = new Reviewer(makeConfig({ maxAttempts: 3 }), makeDeps(core, spawn, { readOutput: () => (reviewN++ === 0 ? '' : aiReviewBody(0)) }));

    await r.tick(); // attempt 1 — empty verdict → failure note
    await calls[0]!.child.exit(0);
    expect(core.getTask(key).failure?.reason).toBe('review_failed');

    await r.tick(); // attempt 2 — a clean verdict this time
    await calls[1]!.child.exit(0);
    const t = core.getTask(key);
    expect(t.aiReview?.verdict).toBe('clean');
    expect(t.failure).toBeNull(); // the successful review cleared the prior failure note
  });
});

// ---------------------------------------------------------------------------
// workspace selection (opt-out model)
// ---------------------------------------------------------------------------
describe('workspace selection', () => {
  // otel makes the codex spawn stamp AF_TASK_KEY, so we can assert exactly which tasks were reviewed
  const otel = { endpoint: 'http://localhost:8787' };
  const reviewedKeys = (calls: { req: { env: NodeJS.ProcessEnv } }[]): Set<string> =>
    new Set(calls.map((c) => c.req.env['AF_TASK_KEY']!));

  it('reviews in_review tasks across every DB workspace when config.workspaces is omitted', async () => {
    const core = makeCore('ws', '/repo/ws');
    core.createWorkspace({ name: 'other', repoPath: '/repo/other' });
    const a = seedInReview(core, 'ws', 'A');
    const b = seedInReview(core, 'other', 'B');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      makeConfig({ workspaces: undefined, maxConcurrent: 5, otel }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );
    await r.tick();
    expect(reviewedKeys(calls)).toEqual(new Set([a, b]));
  });

  it('excludeWorkspaces drops a workspace from review', async () => {
    const core = makeCore('ws', '/repo/ws');
    core.createWorkspace({ name: 'demo', repoPath: '/repo/demo' });
    const a = seedInReview(core, 'ws', 'A');
    seedInReview(core, 'demo', 'B'); // must NOT be reviewed
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      makeConfig({ workspaces: undefined, excludeWorkspaces: ['demo'], maxConcurrent: 5, otel }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );
    await r.tick();
    expect(reviewedKeys(calls)).toEqual(new Set([a]));
  });

  it('still honours an explicit workspaces allowlist (opt-in back-compat)', async () => {
    const core = makeCore('ws', '/repo/ws');
    core.createWorkspace({ name: 'other', repoPath: '/repo/other' });
    const a = seedInReview(core, 'ws', 'A');
    seedInReview(core, 'other', 'B'); // not in the allowlist → not reviewed
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      makeConfig({ workspaces: ['ws'], maxConcurrent: 5, otel }),
      makeDeps(core, spawn, { console: makeFakeConsole() }),
    );
    await r.tick();
    expect(reviewedKeys(calls)).toEqual(new Set([a]));
  });
});

describe('review child credential hygiene', () => {
  it('strips board tokens, configured board.tokenEnv, host PATs, and GIT_CONFIG_* from review child env', async () => {
    const core = makeCore('ws', '/repo/ws');
    seedInReview(core, 'ws', 'Scrubbed review');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      makeConfig({
        db: undefined,
        board: { url: 'http://board:8787', tokenEnv: 'REVIEWER_BOARD_TOK' },
      }),
      makeDeps(core, spawn, {
        console: makeFakeConsole(),
        baseEnv: {
          PATH: '/usr/bin',
          AGENTFACTORY_TOKEN: 'af-tok',
          AGENTFACTORY_SUPERVISOR_TOKEN: 'sup-tok',
          REVIEWER_BOARD_TOK: 'rev-tok',
          GH_TOKEN: 'gh-tok',
          GITHUB_TOKEN: 'gh-pat',
          GITHUB_TOKEN_WS: 'gh-ws-pat',
          AZDO_PAT: 'ado-pat',
          AZDO_PAT_WS: 'ado-ws-pat',
          AGENTFACTORY_GIT_PAT_WS: 'git-pat',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.x.extraheader',
          GIT_CONFIG_VALUE_0: 'Authorization: Basic abc',
        },
      }),
    );

    await r.tick();
    expect(calls).toHaveLength(1);
    const env = calls[0]!.req.env;
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['AGENTFACTORY_TOKEN']).toBeUndefined();
    expect(env['AGENTFACTORY_SUPERVISOR_TOKEN']).toBeUndefined();
    expect(env['REVIEWER_BOARD_TOK']).toBeUndefined();
    expect(env['GH_TOKEN']).toBeUndefined();
    expect(env['GITHUB_TOKEN']).toBeUndefined();
    expect(env['GITHUB_TOKEN_WS']).toBeUndefined();
    expect(env['AZDO_PAT']).toBeUndefined();
    expect(env['AZDO_PAT_WS']).toBeUndefined();
    expect(env['AGENTFACTORY_GIT_PAT_WS']).toBeUndefined();
    expect(env['GIT_CONFIG_COUNT']).toBeUndefined();
    expect(env['GIT_CONFIG_KEY_0']).toBeUndefined();
    expect(env['GIT_CONFIG_VALUE_0']).toBeUndefined();
  });

  it('strips other services token names case-insensitively while keeping non-token names and configured telemetry', async () => {
    const clean = sanitizeReviewEnv({
      PATH: '/usr/bin',
      AF_DISPATCHER_TOKEN: 'd',
      AF_WORKER_TOKEN: 'w',
      AGENTFACTORY_INTAKE_TOKEN: 'i',
      AF_TOKEN: 't',
      AF_FOO_TOKEN_BAR: 'fb',
      AF_OTEL_TOKEN: 'o',
      af_dispatcher_token: 'd2',
      AgentFactory_Intake_Token: 'i2',
      af_token_v2: 'v2',
      AF_TOKENS_PER_DAY: '100',
      AGENTFACTORY_TOKENS_LIMIT: '500',
      AF_MYTOKEN: 'keep1',
      AF_TOKENIZED: 'keep2',
      OTHER_TOKEN: 'keep3',
      GIT_CONFIG_COUNT: '1',
    });
    for (const k of ['AF_DISPATCHER_TOKEN', 'AF_WORKER_TOKEN', 'AGENTFACTORY_INTAKE_TOKEN', 'AF_TOKEN', 'AF_FOO_TOKEN_BAR', 'AF_OTEL_TOKEN', 'af_dispatcher_token', 'AgentFactory_Intake_Token', 'af_token_v2', 'GIT_CONFIG_COUNT']) {
      expect(clean[k]).toBeUndefined();
    }
    expect(clean['PATH']).toBe('/usr/bin');
    expect(clean['AF_TOKENS_PER_DAY']).toBe('100');
    expect(clean['AGENTFACTORY_TOKENS_LIMIT']).toBe('500');
    expect(clean['AF_MYTOKEN']).toBe('keep1');
    expect(clean['AF_TOKENIZED']).toBe('keep2');
    expect(clean['OTHER_TOKEN']).toBe('keep3');

    const core = makeCore('ws', '/repo/ws');
    seedInReview(core, 'ws', 'Review with otel');
    const { spawn, calls } = makeFakeSpawn();
    const r = new Reviewer(
      makeConfig({
        db: undefined,
        board: { url: 'http://board:8787', tokenEnv: 'AF_REVIEWER_TOKEN' },
        otel: { endpoint: 'http://board:8787', token: 'otel-svc' },
      }),
      makeDeps(core, spawn, {
        console: makeFakeConsole(),
        baseEnv: {
          PATH: '/usr/bin',
          AF_REVIEWER_TOKEN: 'rev-secret',
          AF_DISPATCHER_TOKEN: 'disp-secret',
          AGENTFACTORY_INTAKE_TOKEN: 'intake-secret',
          AF_OTEL_TOKEN: 'ambient-otel',
          AF_TOKENS_PER_DAY: '42',
        },
      }),
    );

    await r.tick();
    const env = calls[0]!.req.env;
    expect(env['AF_OTEL_TOKEN']).toBe('otel-svc');
    expect(env['AF_TOKENS_PER_DAY']).toBe('42');
    for (const k of ['AF_REVIEWER_TOKEN', 'AF_DISPATCHER_TOKEN', 'AGENTFACTORY_INTAKE_TOKEN']) {
      expect(env[k]).toBeUndefined();
    }
  });
});
