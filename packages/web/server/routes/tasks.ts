import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { validated } from '../validate.js';
import type { Core } from '../types.js';
import { compressPayload, etagMatches, negotiateEncoding } from '../compress.js';
import { NotFoundError, ReviewRefusedError, ValidationError, type UpdateTaskInput, type AddTaskMetricsInput } from '@agentfactory/core';
import { createBody, updateBody, commentBody, statusBody, reassignBody, feedbackBody, answerBody, approveBody, markDoneBody, prReviewedBody, prFeedbackBody, listQuery, metricsBody, attachmentBody, archiveAllBody, intakeOverrideBody, failureTriageFeedbackBody, failureTriageHistoryQuery, activityIdParam } from '../schemas.js';
import { branchDiff } from '../git.js';
import { refFromLabel, fetchRemoteRef, revisionDiff, parseRemoteUrl, pullRequestCreateUrl, type TaskDetail } from '@agentfactory/core';
import { createChangeReader } from '../changeReader.js';
import { createOriginCache, type OriginUrlResolver, type SharedOriginCache } from '../originCache.js';
import { actorUserIdOf, actorDelegateOf, actorOf, rejectService } from '../auth.js';

// Generous ceiling for an attached visualization (self-contained HTML compresses well; a real one
// is tens of KB). Bounds a runaway/abusive upload without rejecting a legitimately rich page.
const MAX_VISUALIZATION_BYTES = 4 * 1024 * 1024;

const APPROVE_MS = 17_000; // for reading the change and the branch head together: the browser waits 20 s

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The revision a visualization depicts, from its upload headers (the body is the raw HTML). */
function visualizationRevision(submissionId: string | undefined, headSha: string | undefined): { submissionId: number; headSha: string | null } | null {
  if (submissionId === undefined) {
    if (headSha !== undefined) throw new ValidationError('x-agentfactory-head-sha needs x-agentfactory-submission-id');
    return null;
  }
  if (!/^[1-9]\d{0,15}$/.test(submissionId)) throw new ValidationError('x-agentfactory-submission-id must be a positive integer');
  if (headSha !== undefined && !FULL_SHA.test(headSha)) throw new ValidationError('x-agentfactory-head-sha must be a full commit SHA');
  return { submissionId: Number(submissionId), headSha: headSha ?? null };
}

export interface TaskRouteOptions {
  /** Injectable origin-URL resolver for the create-PR deep link (tests pass a fake). */
  resolveOrigin?: OriginUrlResolver | undefined;
  /** Shared bounded TTL origin cache (shared with workspaceRoutes when wired through buildApp). */
  originCache?: SharedOriginCache | undefined;
}

/** A task detail plus the board-only `createPrUrl` affordance (see withCreatePrUrl). */
export type TaskDetailView = TaskDetail & { createPrUrl?: string };

export function taskRoutes(core: Core, opts: TaskRouteOptions = {}) {
  const r = new Hono();
  const originCache = opts.originCache ?? createOriginCache(opts.resolveOrigin);

  /** The exact revision handed over (base..head from task_submission). */
  const submissionDiff = async (task: TaskDetail, deadline?: number): Promise<Awaited<ReturnType<typeof revisionDiff>>> => {
    const sub = task.submission;
    if (!sub || sub.headSha === null || sub.baseSha === null)
      throw new NotFoundError(`no submitted revision recorded for ${task.key}`);
    const at = () => revisionDiff(task.repoPath, sub.baseSha!, sub.headSha!, deadline === undefined ? {} : { deadline });
    try {
      return await at();
    } catch (err) {
      // the submitted commits may exist only on origin (pushed from another clone): fetch once
      if (!(err instanceof NotFoundError) || task.branch === null) throw err;
      await fetchRemoteRef(task.repoPath, task.branch, { auth: core.resolveGitAuth(task.workspace), ...(deadline === undefined ? {} : { timeoutMs: Math.max(1, deadline - Date.now()) }) });
      return at();
    }
  };
  const readChange = createChangeReader(async (task, deadline) => (await submissionDiff(task, deadline)).diff);

  // A delivering task whose watcher poll found no PR gets a deep link to the git host's
  // create-PR page — Azure DevOps has no PR step in the finish protocol (that's gh-only), so
  // the human opens it in the browser and the watcher picks it up on its next poll.
  const withCreatePrUrl = async (task: TaskDetail): Promise<TaskDetailView> => {
    if (task.status !== 'delivering' || task.delivery?.prState !== 'not_found') return task;
    const remote = parseRemoteUrl((await originCache.resolve(task.repoPath)) ?? '');
    return remote ? { ...task, createPrUrl: pullRequestCreateUrl(remote, task.delivery.branch) } : task;
  };

  interface CachedTaskList {
    stamp: string;
    dispatcherStamp: string | null;
    expiresAt: number;
    etag: string;
    raw: Buffer;
    br: Buffer | null;
    gzip: Buffer | null;
  }
  const listCache = new Map<string, CachedTaskList>();
  const LIST_CACHE_MAX = 16;
  // Some fields change with time alone (a dispatcher's health, an intake hold), so no entry lives longer.
  const LIST_CACHE_MAX_AGE_MS = 5_000;

  const healthyDispatcherStamp = (): string =>
    core.listSupervisors()
      .filter((s) => s.kind === 'dispatcher' && s.healthy)
      .map((s) => `${(s.host ?? '').toLowerCase()}:${[...s.workspaces].sort().join(',')}`)
      .sort()
      .join('|');

  r.get('/', validated('query', listQuery), (c) => {
    const { status, workspace, archived, delivery } = c.req.valid('query');
    const isDelivery = delivery === 'true';
    // `delivery=true` is watcher-only and depends on rolling wall-clock window; skip caching there.
    if (isDelivery || typeof core.getCacheStamp !== 'function') {
      return c.json(core.listTasks({ status, workspace, archived: archived === 'true' ? true : undefined, delivery: isDelivery ? true : undefined }));
    }

    const cacheKey = `${status ?? ''}|${workspace ?? ''}|${archived === 'true' ? '1' : '0'}`;
    const dbStamp = core.getCacheStamp();
    const now = Date.now();
    let entry = listCache.get(cacheKey);
    if (
      entry
      && entry.stamp === dbStamp
      && now < entry.expiresAt
      && (entry.dispatcherStamp === null || entry.dispatcherStamp === healthyDispatcherStamp())
    ) {
      // Cache hit — promote in LRU order.
      listCache.delete(cacheKey);
      listCache.set(cacheKey, entry);
    } else {
      const dispatcherStamp = healthyDispatcherStamp(); // before the list: one that expires meanwhile must not match
      const tasks = core.listTasks({ status, workspace, archived: archived === 'true' ? true : undefined });
      const raw = Buffer.from(JSON.stringify(tasks), 'utf8');
      let expiresAt = now + LIST_CACHE_MAX_AGE_MS;
      let hasBoundQueued = false;
      for (const t of tasks) {
        if (t.intakeHold) {
          const until = Date.parse(t.intakeHold.until);
          if (Number.isFinite(until) && until < expiresAt) expiresAt = until;
        }
        if (t.status === 'queued' && t.workerHost !== null) hasBoundQueued = true;
      }
      const hash = createHash('sha1').update(raw).digest('base64url').slice(0, 16);
      entry = {
        stamp: dbStamp,
        dispatcherStamp: hasBoundQueued ? dispatcherStamp : null,
        expiresAt,
        etag: `W/"${hash}"`,
        raw,
        br: null,
        gzip: null,
      };
      listCache.delete(cacheKey);
      if (listCache.size >= LIST_CACHE_MAX) {
        const oldest = listCache.keys().next().value;
        if (oldest !== undefined) listCache.delete(oldest);
      }
      listCache.set(cacheKey, entry);
    }

    const headers = new Headers();
    headers.set('content-type', 'application/json; charset=utf-8');
    headers.set('cache-control', 'no-cache');
    headers.set('etag', entry.etag);
    headers.set('vary', 'Accept-Encoding');

    if (etagMatches(c.req.header('if-none-match'), entry.etag)) {
      return new Response(null, { status: 304, headers });
    }

    let body = entry.raw;
    if (entry.raw.length >= 1024) {
      const enc = negotiateEncoding(c.req.header('accept-encoding'));
      if (enc === 'br') {
        entry.br ??= compressPayload(entry.raw, 'br', false);
        body = entry.br;
        headers.set('content-encoding', 'br');
      } else if (enc === 'gzip') {
        entry.gzip ??= compressPayload(entry.raw, 'gzip', false);
        body = entry.gzip;
        headers.set('content-encoding', 'gzip');
      }
    }
    headers.set('content-length', String(body.length));
    return new Response(body, { status: 200, headers });
  });

  // registered before the /:key routes so the static segment is never read as a task key.
  // rejectService: the bulk variant of archive is as human-only as the per-task one.
  r.post('/archive-done', rejectService, validated('json', archiveAllBody), (c) =>
    c.json(core.archiveDoneTasks({ workspace: c.req.valid('json').workspace })));

  r.get('/:key', async (c) => c.json(await withCreatePrUrl(core.getTask(c.req.param('key')))));
  r.get('/:key/intake/history', (c) => c.json(core.intakeHistory(c.req.param('key'))));
  r.post('/:key/intake/override', rejectService, validated('json', intakeOverrideBody), (c) => {
    const b = c.req.valid('json');
    return c.json(core.overrideIntake(c.req.param('key'), { expectedRevision: b.expectedRevision, ...(b.reason !== undefined ? { reason: b.reason } : {}), actorUserId: actorUserIdOf(c), actorDelegate: actorDelegateOf(c) }));
  });

  // Advisory failure triage (human-only; the label itself rides Task.failureTriage). Feedback
  // identity comes from the principal, never the body.
  r.get('/:key/failure-triage/history', rejectService, validated('query', failureTriageHistoryQuery), (c) =>
    c.json(core.failureTriageHistory(c.req.param('key'), c.req.valid('query'))));
  r.get('/:key/failure-triage/source/:activityId', rejectService, validated('param', activityIdParam), (c) =>
    c.json(core.getFailureTriageSource(c.req.param('key'), c.req.valid('param').activityId)));
  r.post('/:key/failure-triage/feedback', rejectService, validated('json', failureTriageFeedbackBody), (c) => {
    const b = c.req.valid('json');
    return c.json(core.recordFailureTriageFeedback(c.req.param('key'), {
      sourceActivityId: b.sourceActivityId, action: b.action, shownCategory: b.shownCategory,
      ...(b.category !== undefined ? { category: b.category } : {}), ...(b.note !== undefined ? { note: b.note } : {}),
      actorUserId: actorUserIdOf(c), actorDelegate: actorDelegateOf(c),
    }));
  });

  r.put('/:dependentKey/dependencies/:dependencyKey', rejectService, (c) =>
    c.json(core.addTaskDependency(
      c.req.param('dependentKey'),
      c.req.param('dependencyKey'),
    )));

  r.delete('/:dependentKey/dependencies/:dependencyKey', rejectService, (c) =>
    c.json(core.removeTaskDependency(
      c.req.param('dependentKey'),
      c.req.param('dependencyKey'),
    )));

  r.get('/:key/diff', async (c) => {
    const task = core.getTask(c.req.param('key'));
    // ?at=submission: the exact revision handed over (base..head from task_submission), so the
    // reviewed snapshot is reproducible after a later push or the worktree's removal.
    if (c.req.query('at') === 'submission') {
      const { baseRef, diff, commits, headSha, baseSha } = await submissionDiff(task);
      return c.json({ branch: task.branch ?? '', baseRef, diff, commits, headSha, baseSha, submissionId: task.submission!.id });
    }
    const branchLink = task.links.filter((l) => l.kind === 'branch').at(-1);
    if (!branchLink) throw new NotFoundError(`no branch link recorded for ${task.key}`);
    // Diff against the bare ref recovered from a possibly-decorated label; the raw label is
    // the fallback so a hostile/unparseable one still trips branchDiff's SAFE_REF guard (400).
    const ref = refFromLabel(branchLink.label) ?? branchLink.label;
    // A pr-review task's branch link is a teammate's PR head — not in the local store. Fetch it into
    // origin/<head> and diff that; resolveBaseRef yields origin/<default>, so the diff is
    // origin/<base>...origin/<head>. (Makes the Changes view + /visualize-task work for PR reviews.)
    let diffRef = ref;
    if (task.kind === 'pr-review') {
      await fetchRemoteRef(task.repoPath, ref, { auth: core.resolveGitAuth(task.workspace) });
      diffRef = `origin/${ref}`;
    }
    let result: Awaited<ReturnType<typeof branchDiff>>;
    try {
      result = await branchDiff(task.repoPath, diffRef);
    } catch (err) {
      // A worker pushes its branch before submit and then removes its worktree and local branch, so
      // a pushed code task's branch often lives only on origin: refresh origin/<ref> (best-effort, an
      // offline origin keeps the remote-tracking ref it has) and diff that. Gone there too → the 404.
      if (!(err instanceof NotFoundError) || task.kind === 'pr-review') throw err;
      try { await fetchRemoteRef(task.repoPath, ref, { auth: core.resolveGitAuth(task.workspace) }); } catch { /* offline/unknown: use what is here */ }
      try {
        result = await branchDiff(task.repoPath, `origin/${ref}`);
      } catch {
        throw err;
      }
    }
    const { baseRef, diff, commits, headSha, baseSha } = result;
    return c.json({ branch: branchLink.label, baseRef, diff, commits, headSha, baseSha, submissionId: task.submission?.id ?? null });
  });

  // What to look at before deciding on an implementation: cards (worst first), one line for each
  // thing that is fine, and the files. The decision sends the ids of the cards back.
  r.get('/:key/look', rejectService, async (c) => {
    const task = core.getTask(c.req.param('key'));
    core.lookAtReview(task.key, null); // nothing to read for a task that is not in review
    const change = await readChange(task);
    const look = core.lookAtReview(task.key, change);
    if (look.submission?.id !== task.submission?.id) throw new ReviewRefusedError(`${task.key} was handed in again meanwhile; load it again`, 'newer_submission');
    return c.json({ key: task.key, title: task.title, ...look, files: change.files, fileCount: change.fileCount });
  });

  // getTranscript never throws — an unknown task / no capture returns { state: 'none', … }.
  r.get('/:key/transcript', (c) => c.json(core.getTranscript(c.req.param('key'))));

  // Change visualization — a rendered view of the diff, so HTTP-only like /diff (the MCP server
  // has no visualization tool). GET serves the stored self-contained HTML; the client only calls
  // it when TaskDetail.hasVisualization is set, so a 404 here is just defensive.
  r.get('/:key/visualization', (c) => {
    const html = core.getVisualizationHtml(c.req.param('key'));
    if (html == null) throw new NotFoundError(`no visualization for ${c.req.param('key')}`);
    return c.html(html, 200, {
      'content-security-policy': 'sandbox allow-scripts',
      'x-content-type-options': 'nosniff',
    });
  });

  // POST attaches/replaces it. The body is the raw HTML (text/html, not JSON) — the producer uploads
  // with `curl --data-binary @file`. Cap the size so a runaway upload can't bloat the DB.
  // Service tokens are accepted DELIBERATELY (no rejectService): the board-mode reviewer
  // supervisor attaches its auto-generated visualizations here via HttpCore.attachVisualization —
  // the op has no actor axis (no activity row), so the human/agent guard doesn't apply.
  r.post('/:key/visualization', async (c) => {
    const html = await c.req.text();
    if (!html.trim()) throw new ValidationError('visualization HTML body is empty');
    if (Buffer.byteLength(html, 'utf8') > MAX_VISUALIZATION_BYTES) {
      throw new ValidationError(`visualization HTML exceeds ${MAX_VISUALIZATION_BYTES} bytes`);
    }
    const executionId = c.req.header('x-agentfactory-execution-id');
    const revision = visualizationRevision(c.req.header('x-agentfactory-submission-id'), c.req.header('x-agentfactory-head-sha'));
    const meta = core.attachVisualization(c.req.param('key'), { html, ...(executionId ? { executionId } : {}), ...(revision ? { revision } : {}) });
    return c.json({ ok: true, bytes: meta.bytes, generatedAt: meta.generatedAt }, 201);
  });

  // Producer bridges (service tokens) legitimately create tasks here — but the seed activity
  // must be attributed to the actor the token implies, not blanket-recorded as human.
  r.post('/', validated('json', createBody), (c) => {
    const body = c.req.valid('json');
    // Default flow: a code task sent without a stage enters at the spec (description) stage. A
    // pr-review task's only stage is implementation — core's own default — so it is left unset.
    const stage = body.stage ?? (body.kind === 'pr-review' ? undefined : 'description');
    return c.json(core.createTask({ ...body, ...(stage ? { stage } : {}), actor: actorOf(c) }), 201);
  });

  r.patch('/:key', rejectService, validated('json', updateBody), (c) => {
    const b = c.req.valid('json');
    const fields: UpdateTaskInput = {};            // build explicitly to satisfy exactOptionalPropertyTypes
    if (b.title !== undefined) fields.title = b.title;
    if (b.spec !== undefined) fields.spec = b.spec;
    if (b.acceptanceCriteria !== undefined) fields.acceptanceCriteria = b.acceptanceCriteria;
    if (b.workspace !== undefined) fields.workspace = b.workspace;
    if (b.stakeholderSummary !== undefined) fields.stakeholderSummary = b.stakeholderSummary;
    if (b.targetHost !== undefined) fields.targetHost = b.targetHost;
    return c.json(core.updateTask(c.req.param('key'), fields));
  });

  r.delete('/:key', rejectService, (c) => {
    core.deleteTask(c.req.param('key'));
    return c.body(null, 204);
  });

  r.post('/:key/comment', validated('json', commentBody), (c) =>
    // actorOf, not a hardcoded 'human': a producer bridge's service token commenting here must
    // not masquerade as a human in the activity log (the agent surface is the preferred route).
    c.json(core.addComment(c.req.param('key'), { actor: actorOf(c), mayApprove: false, body: c.req.valid('json').body, actorUserId: actorUserIdOf(c), actorDelegate: actorDelegateOf(c) }), 201));

  r.post('/:key/status', rejectService, validated('json', statusBody), async (c) => {
    const b = c.req.valid('json');
    if (b.status === 'backlog' && actorDelegateOf(c) !== null)
      throw new HTTPException(403, { res: Response.json({ message: 'Only a person can move a queued task back to Backlog.' }, { status: 403 }) });
    const from = core.getTask(c.req.param('key')).status;
    // Closing a review by status is an approval: refresh the branch head first, as /approve does,
    // so a push nobody observed yet reads stale (409) and an unreachable origin is audited.
    if (from === 'in_review' && (b.status === 'done' || b.status === 'delivering')) await core.refreshRevision(c.req.param('key'));
    if (b.status === 'queued' && (from === 'backlog' || from === 'cancelled')) {
      return c.json(core.queueWithIntakeAcknowledgment(c.req.param('key'), {
        ...(b.expectedRevision !== undefined ? { expectedRevision: b.expectedRevision } : {}),
        ...(b.reason !== undefined ? { reason: b.reason } : {}), actorUserId: actorUserIdOf(c), actorDelegate: actorDelegateOf(c),
      }));
    }
    const expected = b.submissionId === undefined ? null : { submissionId: b.submissionId, headSha: b.headSha };
    return c.json(core.updateStatus(c.req.param('key'), b.status, 'human', actorUserIdOf(c), b.note, undefined, expected, actorDelegateOf(c)));
  });

  // Its own route, not a field of /status: an older server would drop a field it does not know and
  // release whoever has the task, but it answers 404 here.
  r.post('/:key/reassign', rejectService, validated('json', reassignBody), (c) =>
    c.json(core.updateStatus(c.req.param('key'), 'queued', 'human', actorUserIdOf(c), undefined, undefined, null, actorDelegateOf(c), c.req.valid('json').agentSessionId)));

  r.post('/:key/metrics', validated('json', metricsBody), (c) => {
    const b = c.req.valid('json');
    const input: AddTaskMetricsInput = {};         // explicit build for exactOptionalPropertyTypes
    if (b.model !== undefined) input.model = b.model;
    if (b.tokensIn !== undefined) input.tokensIn = b.tokensIn;
    if (b.tokensOut !== undefined) input.tokensOut = b.tokensOut;
    if (b.costUsd !== undefined) input.costUsd = b.costUsd;
    if (b.reportedBy !== undefined) input.reportedBy = b.reportedBy;
    return c.json(core.addTaskMetrics(c.req.param('key'), input), 201);
  });

  r.post('/:key/attachments', rejectService, validated('json', attachmentBody), (c) =>
    c.json(core.addAttachment(c.req.param('key'), c.req.valid('json')), 201));

  r.post('/:key/archive', rejectService, (c) => c.json(core.archiveTask(c.req.param('key'))));

  r.post('/:key/unarchive', rejectService, (c) => c.json(core.unarchiveTask(c.req.param('key'))));

  // Restart a current skip-listed dispatcher/reviewer task without changing its lifecycle status.
  // The restart/v1 marker clears the derived failure and resets the owning supervisor's budget.
  r.post('/:key/restart', rejectService, (c) => c.json(core.restartTask(c.req.param('key'), actorUserIdOf(c), actorDelegateOf(c))));

  // a reason is required (core enforces it) when approving over must-fix issues or open decisions
  // The git adapter refreshes the branch head first, so a push made after the review reads stale
  // (409) instead of riding the old verdict; an unreachable origin reads unknown and is audited.
  r.post('/:key/approve', rejectService, validated('json', approveBody), async (c) => {
    const key = c.req.param('key');
    const { reason, submissionId, headSha, cards } = c.req.valid('json');
    // The change first (at most 10 of the seconds), the branch head last: a push meanwhile must be seen.
    const deadline = Date.now() + APPROVE_MS;
    const areas = cards ? await readChange(core.getTask(key)) : null;
    await core.refreshRevision(key, cards ? { timeoutMs: Math.max(1, deadline - Date.now()) } : {});
    return c.json(core.reviewApprove(key, actorUserIdOf(c), reason ?? null, submissionId === undefined ? null : { submissionId, headSha }, actorDelegateOf(c),
      areas && cards ? { ids: cards, areas } : null));
  });

  // Deliberate human break-glass close for a stale implementation review (e.g. merged externally).
  // Refreshes the branch head first so the audit log records the latest observed commit.
  r.post('/:key/mark-done', rejectService, validated('json', markDoneBody), async (c) => {
    const key = c.req.param('key');
    const { reason, prUrl, submissionId, headSha } = c.req.valid('json');
    await core.refreshRevision(key);
    return c.json(core.reviewMarkDone(key, {
      reason,
      ...(prUrl !== undefined ? { prUrl } : {}),
      expected: submissionId === undefined ? null : { submissionId, headSha },
      actorUserId: actorUserIdOf(c),
      actorDelegate: actorDelegateOf(c),
    }));
  });

  r.post('/:key/request-changes', rejectService, validated('json', feedbackBody), (c) => {
    const { feedback, submissionId, headSha, cards } = c.req.valid('json');
    return c.json(core.reviewRequestChanges(c.req.param('key'), {
      feedback, actorUserId: actorUserIdOf(c), actorDelegate: actorDelegateOf(c),
      expected: submissionId === undefined ? null : { submissionId, headSha }, shown: cards ?? null,
    }));
  });

  // Answer a blocked task's question (decision/v1 option and/or free text): binding feedback + unblock.
  r.post('/:key/answer', rejectService, validated('json', answerBody), (c) => {
    const { optionId, answer } = c.req.valid('json');
    return c.json(core.answerBlock(c.req.param('key'), { optionId, answer, actorUserId: actorUserIdOf(c), actorDelegate: actorDelegateOf(c) }));
  });

  // "Mark reviewed" for a pr-review: capture the review body (for the ado-bridge to post to the PR) and close.
  r.post('/:key/pr-reviewed', rejectService, validated('json', prReviewedBody), (c) =>
    c.json(core.reviewPrReviewed(c.req.param('key'), { review: c.req.valid('json').review, actorUserId: actorUserIdOf(c), actorDelegate: actorDelegateOf(c) })));

  // Delivering-feedback loop: forward a PR-review comment for evaluation, and apply a warranted verdict.
  r.post('/:key/pr-feedback', rejectService, validated('json', prFeedbackBody), (c) => {
    const b = c.req.valid('json');
    return c.json(core.addPrFeedback(c.req.param('key'), { feedback: b.feedback, author: b.author ?? null, url: b.url ?? null, actorUserId: actorUserIdOf(c), actorDelegate: actorDelegateOf(c) }), 201);
  });
  r.post('/:key/apply-feedback', rejectService, (c) => c.json(core.applyFeedbackFix(c.req.param('key'), actorUserIdOf(c), actorDelegateOf(c))));

  return r;
}
