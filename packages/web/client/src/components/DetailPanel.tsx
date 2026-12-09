import { useState, useCallback, useEffect, useRef, type ReactElement } from 'react';
import type { Task, TaskDetail, TaskDetailView, Activity, LinkKind } from '../types.js';
import { STATUS_LABELS, STATUS_COLORS, STAGE_LABELS, STAGE_COLORS } from '../status.js';
import { api } from '../api.js';
import { AttachmentLink } from './AttachmentImg.js';
import { timeAgo, shortTime } from '../time.js';
import { useEventStream } from '../useEventStream.js';
import { CommentBox } from './CommentBox.js';
import { ReviewActions } from './ReviewActions.js';
import { ReviewPanel } from './ReviewPanel.js';
import { NextAction } from './NextAction.js';
import { nextAction } from '../reviewConcerns.js';
import { CopyButton } from './CopyButton.js';
import { queueBlockMessage } from '../queueGate.js';
import { composePrReview } from '../composePrReview.js';
import { parseCriteriaClaims } from '../criteriaClaims.js';
import { activityActor } from '../actor.js';
import { LiveSection } from './LiveSection.js';
import { TranscriptSection } from './TranscriptSection.js';
import { VisualizationFrame } from './VisualizationModal.js';
import { AiReviewChip } from './AiReviewChip.js';
import { DeliveryChip } from './DeliveryChip.js';
import { DeliveringFeedback } from './DeliveringFeedback.js';
import { FailureBanner } from './FailureBanner.js';
import { BlockedBanner } from './BlockedBanner.js';
import { AttentionPanel } from './AttentionPanel.js';
import { StatusTrail } from './StatusTrail.js';
import { TaskForm } from './TaskForm.js';
import { Changes } from './Changes.js';
import { TaskMetrics } from './TaskMetrics.js';
import { TaskDependencies } from './TaskDependencies.js';
import { IntakePanel } from './IntakePanel.js';
import { TaskText } from './TaskText.js';
import { I } from '../icons.js';
import { useEscapeToClose } from '../useEscapeToClose.js';
import { useTaskDiff } from '../useTaskDiff.js';

interface Props {
  taskKey: string;
  tasks?: readonly Task[];
  workspaces?: string[];
  onOpenTask?: (key: string) => void;
  onClose: () => void;
  onChanged: () => void;
}

/** Tabs of the task detail dialog. */
const DETAIL_TABS = ['overview', 'changes', 'logs', 'metrics', 'activity'] as const;
type DetailTab = typeof DETAIL_TABS[number];
const DETAIL_TAB_LABELS: Record<DetailTab, string> = {
  overview: 'Overview', changes: 'Changes', logs: 'Logs', metrics: 'Metrics', activity: 'Activity',
};

const LINK_ICON: Record<LinkKind, (p: object) => ReactElement> = {
  branch: I.branch, pr: I.link, worktree: I.folder, log: I.link, url: I.link,
};

/** Only http(s) URLs may render as clickable `<a href>` links; everything else renders as plain text. */
export function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function uniqueDisplayLinks(links: TaskDetail['links']): TaskDetail['links'] {
  const seen = new Set<string>();
  return links.filter((link) => {
    const key = `${link.kind}\0${link.url.trim()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** An activity body: an ai-review/v2 discussion and the agent's criterion claims collapse to a
 *  summary line (their raw JSON is long); everything else renders as written. */
function ActivityBody({ body }: { body: string }) {
  if (/^ai-review\/v2\b/i.test(body.trimStart()))
    return <details className="af-tl-text"><summary>{body.split('\n')[0]}</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit' }}>{body}</pre></details>;
  const claims = parseCriteriaClaims(body);
  if (claims)
    return (
      <details className="af-tl-text af-tl-claims">
        <summary>Reported on {claims.length} acceptance {claims.length === 1 ? 'criterion' : 'criteria'}</summary>
        <ul>{claims.map((c) => <li key={c.id}><strong>{c.id}</strong> {c.claim}</li>)}</ul>
      </details>
    );
  return <div className="af-tl-text">{body}</div>;
}

/** The latest result summary at the top of the review's second column, clamped until expanded. */
function WorkerSummary({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const long = text.split('\n').length > 6 || text.length > 480;
  return (<>
    <div className="af-sl">Worker's summary</div>
    <div className={'af-result' + (long && !all ? ' af-rv-clamp' : '')}>{text}</div>
    {long && <button className="af-dt-more" onClick={() => setAll(!all)}>{all ? 'Show less' : 'Show all'}</button>}
  </>);
}

function ActivityItem({ entry }: { entry: Activity }) {
  // prefer the attributed human name (Phase 1 actor_user_id, plus any delegate); fall back to the machine axis
  const who = activityActor(entry);
  return (
    <div className="af-tl-i">
      <span className={'af-tl-dot ' + entry.actor}>{entry.actor === 'agent' ? I.bot({}) : I.person({})}</span>
      <div className="af-tl-main">
        <div className="af-tl-line">
          <span className={'who ' + entry.actor}>{who}</span> <span className="kind">· {entry.type}</span>
          {entry.fromStatus && entry.toStatus && (
            <span className="mv"> · {STATUS_LABELS[entry.fromStatus]} → {STATUS_LABELS[entry.toStatus]}</span>
          )}
        </div>
        {entry.body && <ActivityBody body={entry.body} />}
      </div>
      <span className="af-tl-time">{shortTime(entry.createdAt)}</span>
    </div>
  );
}

export function DetailPanel({ taskKey, tasks = [], workspaces = [], onOpenTask, onClose, onChanged }: Props) {
  const [task, setTask] = useState<TaskDetailView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [tab, setTab] = useState<DetailTab>('overview');
  const [showViz, setShowViz] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const currentTaskKey = useRef(taskKey);
  const requestGeneration = useRef(0);
  currentTaskKey.current = taskKey;

  const refetch = useCallback(() => {
    const requestedKey = taskKey;
    const generation = ++requestGeneration.current;
    api.getTask(requestedKey)
      .then((t) => {
        if (currentTaskKey.current !== requestedKey || requestGeneration.current !== generation) return;
        setTask(t);
        setError(null);
      })
      .catch((e: Error) => {
        if (currentTaskKey.current !== requestedKey || requestGeneration.current !== generation) return;
        setError(e.message);
      });
  }, [taskKey]);

  useEffect(() => {
    setTask(null);
    setEditing(false);
    setConfirmingDelete(false);
    setConfirmingCancel(false);
    setTab('overview');
    setShowViz(false);
    setQueueError(null);
    setActionError(null);
    refetch();
  }, [refetch]);

  useEventStream(refetch);

  // Modals layered over the drawer (DiffModal, TranscriptModal, VisualizationModal, ReviewDialog)
  // register on the same `useEscapeToClose` stack, so only the top-most dialog closes on Escape.
  useEscapeToClose(onClose);

  const afterMutation = () => {
    setActionError(null);
    refetch();
    onChanged();
  };
  const runAction = (p: Promise<unknown>, fallback = 'Action failed.'): void => {
    setActionError(null);
    void p.then(afterMutation).catch((e: unknown) => {
      setActionError(e instanceof Error && e.message ? e.message : fallback);
    });
  };

  const hue = task ? STATUS_COLORS[task.status] : 'var(--ink-2)';
  const branchLink = task?.links.filter((l) => l.kind === 'branch').at(-1);
  const visibleLinks = task ? uniqueDisplayLinks(task.links) : [];
  // Fetch & parse the task's diff once for ReviewPanel + Overview Changes + Changes tab.
  const sharedDiff = useTaskDiff(
    task?.key ?? null,
    branchLink?.label ?? null,
    task?.updatedAt ?? null,
    task !== null && (branchLink !== undefined || (task.status === 'in_review' && task.kind === 'code')),
  );

  // the `#task=KEY` deep link App follows; the key itself links there (open in a new tab, copy address)
  const { origin, pathname, search } = window.location;
  const head = (
    <div className="af-drawer-head">
      <a className="af-key" href={`#task=${taskKey}`} title="Link to this task">{taskKey}</a>
      {task && <span className="af-wsbadge">{task.workspace}</span>}
      <CopyButton body={`${origin}${pathname}${search}#task=${taskKey}`} label="Copy link" />
      <button className="af-x" onClick={onClose} aria-label="Close">✕</button>
    </div>
  );

  const renderTask = (task: TaskDetailView) => {
    const pills = (<>
      <span className="af-pill" style={{ color: hue, background: `color-mix(in srgb, ${hue} 16%, transparent)` }}>
        <span className="d" style={{ background: hue }}></span>{STATUS_LABELS[task.status]}
      </span>
      {task.kind === 'pr-review' ? (
        <span
          className="af-pill"
          style={{ marginLeft: 6, color: 'var(--accent-2)', background: 'color-mix(in srgb, var(--accent-2) 16%, transparent)' }}
          title="A PR-review task — review a teammate's pull request. Done when you've given your review."
        >
          <span className="d" style={{ background: 'var(--accent-2)' }}></span>PR review
        </span>
      ) : (
        <span
          className="af-pill"
          style={{ marginLeft: 6, color: STAGE_COLORS[task.stage], background: `color-mix(in srgb, ${STAGE_COLORS[task.stage]} 16%, transparent)` }}
          title="Pipeline stage: spec → implementation → PR"
        >
          <span className="d" style={{ background: STAGE_COLORS[task.stage] }}></span>{STAGE_LABELS[task.stage]}
        </span>
      )}
      {task.archivedAt && (
        <span
          className="af-pill"
          style={{ marginLeft: 6, color: 'var(--ink-2)', background: 'color-mix(in srgb, var(--ink-2) 16%, transparent)' }}
          title="Archived — hidden from the active board; unarchive to make it active again."
        >
          <span className="d" style={{ background: 'var(--ink-2)' }}></span>Archived
        </span>
      )}
    </>);

    const title = (<>
      <h2 className="af-d-title">{task.title}</h2>
    </>);

    // Task Intelligence may refuse to queue a backlog/cancelled task (intake queue gate)
    const queueBlocked = queueBlockMessage(task);
    const queue = (to: 'queued' | 'in_review' = 'queued') => {
      setQueueError(null);
      api.setStatus(task.key, to).then(afterMutation).catch((e: Error) => setQueueError(e.message));
    };
    const tags = (<>
      <div className="af-d-tags">
        {task.status === 'backlog' && (<>
          <button className="af-mini go" disabled={queueBlocked !== null} title={queueBlocked ?? undefined} onClick={() => queue()}>
            Queue task
          </button>
          {!editing && <button className="af-mini" onClick={() => setEditing(true)}>Edit</button>}
        </>)}
        {task.status === 'in_progress' && (<>
          <span className="af-claimline">
            Claimed{task.claimedBy && <> by <strong>{task.claimedBy}</strong></>}{task.claimedAt && <> · {timeAgo(task.claimedAt)}</>}
          </span>
          <button
            className="af-mini"
            onClick={() => runAction(api.setStatus(task.key, 'queued'), 'Could not release claim.')}
            title="Worker gone? Re-queue the task; history is preserved for the next claimant."
          >
            Release claim
          </button>
        </>)}
        {task.status === 'queued' && !editing && <button className="af-mini" onClick={() => setEditing(true)}>Edit</button>}
        {task.status === 'queued' && task.kind === 'pr-review' && (
          <button
            className="af-mini go"
            onClick={() => runAction(api.setStatus(task.key, 'in_review'), 'Could not move to review.')}
            title="A pr-review task belongs in review, not the worker queue — move it back to in_review."
          >
            Move to review
          </button>
        )}
        {task.status === 'done' && !task.archivedAt && (<>
          {/* A pr-review closes via "Mark reviewed" — let the curated review still be copied
              afterward (the copy affordance otherwise lives only on the in_review actions). */}
          {task.kind === 'pr-review' && (task.aiReview?.items?.length ?? 0) > 0 && (
            <CopyButton body={composePrReview(task.aiReview!.items, '')} label="Copy review for the PR" />
          )}
          <button
            className="af-mini"
            onClick={() => runAction(api.setStatus(task.key, task.kind === 'pr-review' ? 'in_review' : 'queued'), 'Could not reopen task.')}
            title={task.kind === 'pr-review'
              ? 'Reopen the review (e.g. the PR was updated) — moves it back to in_review to review again.'
              : 'PR build failed? Comment the failure first, then reopen — the next claimant gets the full history and pushes to the same branch/PR.'}
          >
            Reopen
          </button>
          <button
            className="af-mini"
            onClick={() => runAction(api.archive(task.key), 'Could not archive task.')}
            title="Hide this task from the active board. Everything is kept; find it in the Archive view."
          >
            Archive
          </button>
        </>)}
        {task.status === 'cancelled' && !task.archivedAt && (<>
          <NextAction sentence={nextAction(task)} />
          <button
            className="af-mini"
            disabled={queueBlocked !== null}
            onClick={() => queue(task.kind === 'pr-review' ? 'in_review' : 'queued')}
            title={queueBlocked ?? (task.kind === 'pr-review'
              ? 'Reopen the cancelled review — moves it back to in_review.'
              : 'Reopen the cancelled task — moves it back to the queue with a fresh retry budget.')}
          >
            Reopen
          </button>
          <button
            className="af-mini"
            onClick={() => runAction(api.archive(task.key), 'Could not archive task.')}
            title="Hide this task from the active board. Everything is kept; find it in the Archive view."
          >
            Archive
          </button>
        </>)}
        {/* A human can always drop a task — whatever is running on it is stopped on the
            supervisors' next tick. Two clicks, like Delete, because it kills live work. */}
        {task.status !== 'cancelled' && !task.archivedAt && (
          <button
            className={'af-mini danger' + (confirmingCancel ? ' armed' : '')}
            onClick={() => {
              if (!confirmingCancel) { setConfirmingCancel(true); return; }
              setActionError(null);
              void api.setStatus(task.key, 'cancelled')
                .then(afterMutation)
                .catch((e: unknown) => setActionError(e instanceof Error && e.message ? e.message : 'Could not cancel task.'))
                .finally(() => setConfirmingCancel(false));
            }}
            title="Stop all work on this task and set it aside. Running agents are killed; history is kept and you can reopen it."
          >
            {confirmingCancel ? 'Confirm cancel?' : 'Cancel task'}
          </button>
        )}
        {task.archivedAt && (
          <button
            className="af-mini"
            onClick={() => runAction(api.unarchive(task.key), 'Could not unarchive task.')}
            title="Restore this task to the active board."
          >
            Unarchive
          </button>
        )}
      </div>
      {queueBlocked && <p className="af-d-queuegate">{queueBlocked}. Edit the task; it is re-assessed automatically.</p>}
      {queueError && <p className="af-err" role="alert">{queueError}</p>}
      {actionError && <p className="af-err" role="alert">{actionError}</p>}
    </>);

    const dependencies = (<>
      <div className="af-sl">Dependencies</div>
      <TaskDependencies
        key={task.key}
        task={task}
        tasks={tasks}
        onOpenTask={onOpenTask}
        onMutated={afterMutation}
      />
    </>);

    const banners = (<>
      <AttentionPanel key={`attention:${task.key}`} taskKey={task.key} />
      {task.status === 'blocked' && (
        <BlockedBanner
          activity={task.activity}
          taskKey={task.key}
          block={task.block}
          onAnswered={afterMutation}
          next={nextAction(task)}
          onUnblock={() => runAction(api.setStatus(task.key, 'queued'), 'Could not unblock task.')}
        />
      )}

      {task.failure && (
        <FailureBanner
          taskKey={task.key}
          failure={task.failure}
          activity={task.activity}
          triage={task.failureTriage ?? null}
          onChanged={afterMutation}
          repairExhausted={task.delivery?.repairExhausted === true}
          {...(task.failure.skipListed || task.delivery?.repairExhausted
            ? { onRestart: () => {
              const requestedKey = task.key;
              setError(null);
              void api.restart(requestedKey)
                .then(afterMutation)
                .catch((e: Error) => {
                  if (currentTaskKey.current === requestedKey) setError(e.message);
                });
            } }
            : {})}
        />
      )}
    </>);

    const live = (<>
      {task.status === 'in_progress' && <LiveSection taskKey={task.key} />}
    </>);

    // A code task in review gets the review panel; a pr-review keeps its own actions,
    // and every other status keeps the plain verdict chip.
    const reviewing = task.status === 'in_review' && task.kind === 'code';
    const aiReviewRow = (<>
      {!reviewing && task.reviewBrief && (
        <div className="af-airev-row"><AiReviewChip brief={task.reviewBrief} /></div>
      )}
    </>);

    const reviewActions = (<>
      {task.status === 'in_review' && task.kind === 'pr-review' && (
        <ReviewActions
          aiReview={task.aiReview ?? undefined}
          onMarkReviewed={(review) => runAction(api.markPrReviewed(task.key, review), 'Could not mark PR reviewed.')}
        />
      )}
      {reviewing && (
        <ReviewPanel
          key={task.key}
          task={task}
          willDeliver={task.stage === 'implementation' && task.branch != null}
          sharedDiff={sharedDiff}
          onApprove={(reason) => (task.submission
            // approve exactly the submission shown; the board refuses it if it was superseded or pushed over
            ? api.approve(task.key, reason, { submissionId: task.submission.id, headSha: task.submission.headSha })
            : api.approve(task.key, reason)).then(afterMutation)}
          onMarkDone={(reason, prUrl) => (task.submission
            ? api.markDone(task.key, reason, prUrl, { submissionId: task.submission.id, headSha: task.submission.headSha })
            : api.markDone(task.key, reason, prUrl)).then(afterMutation)}
          onRequestChanges={(fb) => api.requestChanges(task.key, fb).then(afterMutation)}
          onOpenChanges={() => setTab('changes')}
        />
      )}
    </>);

    const delivery = (<>
      {task.delivery && (
        <div className="af-delivery-sec">
          <div className="hd">
            <DeliveryChip delivery={task.delivery} />
            {task.delivery.checkedAt && (
              <span className="checked">last checked {timeAgo(task.delivery.checkedAt)}</span>
            )}
          </div>
          {task.delivery.failing.length > 0 && (
            <ul className="af-delivery-fails">
              {task.delivery.failing.map((c, i) => (
                <li key={i}>
                  {c.url
                    ? <a href={c.url} target="_blank" rel="noreferrer">{c.name}</a>
                    : <span>{c.name}</span>}
                </li>
              ))}
            </ul>
          )}
          {task.status === 'delivering' && (
            <>
              <div className="af-delivery-acts">
                <NextAction sentence={nextAction(task)} />
                {task.createPrUrl && (
                  <a
                    className="af-mini go"
                    href={task.createPrUrl}
                    target="_blank"
                    rel="noreferrer"
                    title="Opens the git host's create-PR page with this task's branch preselected; the watcher picks the PR up on its next poll."
                  >
                    {task.delivery.provider === 'azdo' ? 'Open PR in Azure DevOps' : 'Open PR on GitHub'}
                  </a>
                )}
                <button
                  className="af-mini go"
                  onClick={() => runAction(api.setStatus(task.key, 'done'), 'Could not mark task done.')}
                  title="Force-complete — use when there is no CI or the watcher is down."
                >
                  Mark done
                </button>
                <button
                  className="af-mini"
                  onClick={() => runAction(api.setStatus(task.key, 'queued'), 'Could not re-queue task.')}
                  title="Pull the task back to the queue for rework."
                >
                  Re-queue
                </button>
              </div>
              <DeliveringFeedback task={task} onMutated={afterMutation} />
            </>
          )}
        </div>
      )}
    </>);

    const editForm = (<>
      {/* The brief stays editable until claimed; moving workspace is backlog-only (core rule). */}
      {editing && (task.status === 'backlog' || task.status === 'queued') && (
        <TaskForm
          mode="edit"
          initial={task}
          workspaces={task.status === 'backlog' ? workspaces : []}
          initialWorkspace={task.workspace}
          onSubmit={(fields, images, removedIds) =>
            api.updateTask(task.key, fields)
              .then(async () => {
                for (const id of removedIds) await api.deleteAttachment(id);
                for (const img of images) await api.addAttachment(task.key, img);
              })
              .then(() => { setEditing(false); afterMutation(); })
            // let failures reject so the form surfaces them (no silent swallow)
          }
          onCancel={() => setEditing(false)}
        />
      )}
    </>);

    const journey = (<>
      <div className="af-sl">Journey</div>
      <StatusTrail activity={task.activity} current={task.status} currentStage={task.stage} />
    </>);

    const intake = (<>
      <IntakePanel task={task} onChanged={afterMutation} />
    </>);

    const result = (<>
      {!reviewing && task.resultSummary && (<>
        <div className="af-sl">Result summary</div>
        <div className="af-result">{task.resultSummary}</div>
      </>)}
    </>);

    const spec = (<>
      <div className="af-sl">Spec</div>
      <TaskText className="af-d-body" text={task.spec} />
      {task.attachments.length > 0 && (
        <div className="af-atts">
          {task.attachments.map((a) => (
            <AttachmentLink key={a.id} id={a.id} filename={a.filename} className="af-att" />
          ))}
        </div>
      )}
    </>);

    // while the review panel shows the criteria table, each row expands to the full text
    const criteria = (<>
      {!(reviewing && (task.reviewBrief?.criteria.length ?? 0) > 0) && (<>
        <div className="af-sl">Acceptance criteria</div>
        <TaskText className="af-d-body" text={task.acceptanceCriteria} />
      </>)}
    </>);

    const original = (<>
      {task.originalSpec && (<>
        <div className="af-sl">Original description</div>
        <TaskText className="af-d-body" text={task.originalSpec ?? ''} />
        <div className="af-sl">Original acceptance criteria</div>
        <TaskText className="af-d-body" text={task.originalAcceptanceCriteria ?? ''} />
      </>)}
    </>);

    const plan = (<>
      {task.plan && (<>
        <div className="af-sl">Plan</div>
        <TaskText className="af-d-body" text={task.plan} />
      </>)}
    </>);

    const metrics = (<>
      <div className="af-sl">Metrics</div>
      <TaskMetrics metrics={task.metrics} />
    </>);

    const links = (<>
      {visibleLinks.length > 0 && (<>
        <div className="af-sl">Links</div>
        <div className="af-links">
          {visibleLinks.map((link) => (
            isSafeHttpUrl(link.url) ? (
              <a key={link.id} className="af-link" href={link.url} target="_blank" rel="noreferrer" aria-label={link.label}>
                {LINK_ICON[link.kind]({})}
                <span className="lk">{link.label}</span>
                <span className="ty">{link.kind}</span>
              </a>
            ) : (
              <span key={link.id} className="af-link" aria-label={link.label}>
                {LINK_ICON[link.kind]({})}
                <span className="lk">{link.label}</span>
                <span className="ty">{link.kind}</span>
              </span>
            )
          ))}
        </div>
      </>)}
    </>);

    const details = (<>
      <div className="af-sl">Details</div>
      <dl className="af-def">
        <dt>Workspace</dt><dd>{task.workspace}</dd>
        <dt>Repo</dt><dd className="mono">{task.repoPath}</dd>
        <dt>Owner</dt><dd>{task.claimedAt ? (task.claimedBy ?? 'agent') : 'you'}</dd>
        <dt>Updated</dt><dd>{timeAgo(task.updatedAt)}</dd>
      </dl>
    </>);

    const activity = (<>
      <div className="af-sl">Activity</div>
      <div className="af-tl">
        {task.activity.map((entry) => <ActivityItem key={entry.id} entry={entry} />)}
        {task.activity.length === 0 && (
          <div style={{ color: 'var(--ink-3)', fontSize: 13 }}>No activity yet.</div>
        )}
      </div>
    </>);

    const comment = (<>
      <CommentBox onSubmit={(b) => api.addComment(task.key, b).then(afterMutation)} />
    </>);

    const danger = (<>
      {task.status !== 'in_progress' && (
        <div className="af-danger-row">
          <button
            className={'af-danger' + (confirmingDelete ? ' armed' : '')}
            onClick={() => {
              if (!confirmingDelete) { setConfirmingDelete(true); return; }
              setActionError(null);
              void api.deleteTask(task.key)
                .then(() => { onChanged(); onClose(); })
                .catch((e: unknown) => {
                  setConfirmingDelete(false);
                  setActionError(e instanceof Error && e.message ? e.message : 'Could not delete task.');
                });
            }}
            title="Permanently deletes this task with its activity and links."
          >
            {confirmingDelete ? 'Confirm delete?' : 'Delete task'}
          </button>
        </div>
      )}
    </>);

    // A fixed header (title + tabs) over one scrolling tab panel. Overview is an
    // Azure-DevOps-style sheet — a wide narrative column, then two equal field columns.
    const recent = task.activity.slice(-3);
    return (
      <>
        <div className="af-dt-top">
          <div>{pills}</div>
          {title}
          <div className="af-dt-strip">
            {tags}
            <div className="af-dt-tabs" role="tablist" aria-label="Task detail sections">
              {DETAIL_TABS.map((t, i) => (
                <button
                  key={t}
                  role="tab"
                  id={`af-dt-tab-${t}`}
                  aria-controls="af-dt-panel"
                  aria-selected={tab === t}
                  tabIndex={tab === t ? 0 : -1}
                  className="af-dt-tab"
                  onClick={() => setTab(t)}
                  onKeyDown={(e) => {
                    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
                    if (step === 0) return;
                    e.preventDefault();
                    const next = DETAIL_TABS[(i + step + DETAIL_TABS.length) % DETAIL_TABS.length]!;
                    setTab(next);
                    document.getElementById(`af-dt-tab-${next}`)?.focus();
                  }}
                >
                  {DETAIL_TAB_LABELS[t]}
                  {t === 'activity' && task.activity.length > 0 && <span className="n">{task.activity.length}</span>}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="af-dt-main" role="tabpanel" id="af-dt-panel" aria-labelledby={`af-dt-tab-${tab}`}>
          {tab === 'overview' && (
            <div className="af-dt-sheet">
              <div className="af-dt-col">
                {banners}{aiReviewRow}{reviewActions}{delivery}{editForm}
                {reviewing
                  ? <>{spec}{criteria}{original}{plan}{journey}</>
                  : <>{journey}{result}{spec}{criteria}{original}{plan}</>}
                <div className="af-sl">Discussion</div>
                {comment}
                <div className="af-tl">
                  {recent.map((entry) => <ActivityItem key={entry.id} entry={entry} />)}
                </div>
                {task.activity.length > recent.length && (
                  <button className="af-dt-more" onClick={() => setTab('activity')}>
                    All {task.activity.length} activity entries →
                  </button>
                )}
              </div>
              <div className="af-dt-col">
                {reviewing && task.resultSummary && <WorkerSummary text={task.resultSummary} />}
                {details}{intake}{metrics}
              </div>
              <div className="af-dt-col">
                {links}
                {branchLink && (
                  <Changes taskKey={task.key} branchLabel={branchLink.label} updatedAt={task.updatedAt} sharedDiff={sharedDiff} onViewDiff={() => setTab('changes')} />
                )}
                {dependencies}{danger}
              </div>
            </div>
          )}

          {tab === 'changes' && (
            <>
              {task.hasVisualization && (
                <div className="af-dt-seg" role="group" aria-label="Changes view">
                  <button aria-pressed={!showViz} onClick={() => setShowViz(false)}>Diff</button>
                  <button aria-pressed={showViz} onClick={() => setShowViz(true)}>Visual change</button>
                </div>
              )}
              {task.hasVisualization && showViz
                ? <div className="af-dt-viz"><VisualizationFrame taskKey={task.key} /></div>
                : branchLink
                  ? <Changes taskKey={task.key} branchLabel={branchLink.label} updatedAt={task.updatedAt} sharedDiff={sharedDiff} inline
                      submitted={task.submission ? { id: task.submission.id, headSha: task.submission.headSha } : null} />
                  : <div className="af-dt-empty">No branch linked yet — changes appear once the agent pushes one.</div>}
            </>
          )}

          {tab === 'logs' && (<>{live}<TranscriptSection taskKey={task.key} status={task.status} inline /></>)}

          {tab === 'metrics' && metrics}

          {tab === 'activity' && (<>{activity}{comment}</>)}
        </div>
      </>
    );
  };


  const body = (
    <div className="af-drawer-body af-dt-body">
      {error && <div style={{ color: 'var(--st-blocked)' }}>{error}</div>}
      {!task && !error && <div style={{ color: 'var(--ink-3)' }}>Loading…</div>}
      {task && renderTask(task)}
    </div>
  );

  return (
    <div className="af-overlay" onClick={onClose}>
      <div className="af-modal af-detail-modal" onClick={(e) => e.stopPropagation()}>
        {head}
        {body}
      </div>
    </div>
  );
}
