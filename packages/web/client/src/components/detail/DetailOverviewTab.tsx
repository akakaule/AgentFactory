import { useEffect, useState, type ReactElement } from 'react';
import type { LinkKind, Task, TaskDetail, TaskDetailView } from '../../types.js';
import type { TaskDiffState } from '../../useTaskDiff.js';
import { useWorkerHosts } from '../../useSupervisors.js';
import { api } from '../../api.js';
import { timeAgo } from '../../time.js';
import { nextAction } from '../../reviewConcerns.js';
import { I } from '../../icons.js';
import { AttachmentLink } from '../AttachmentImg.js';
import { CommentBox } from '../CommentBox.js';
import { ReviewActions } from '../ReviewActions.js';
import { ReviewPanel } from '../ReviewPanel.js';
import { AiReviewChip } from '../AiReviewChip.js';
import { FailureBanner } from '../FailureBanner.js';
import { BlockedBanner } from '../BlockedBanner.js';
import { AttentionPanel } from '../AttentionPanel.js';
import { LiveSection } from '../LiveSection.js';
import { StatusTrail } from '../StatusTrail.js';
import { TaskForm } from '../TaskForm.js';
import { Changes } from '../Changes.js';
import { TaskMetrics } from '../TaskMetrics.js';
import { TaskDependencies } from '../TaskDependencies.js';
import { IntakePanel } from '../IntakePanel.js';
import { TaskText } from '../TaskText.js';
import { ConfirmButton } from '../ConfirmButton.js';
import { ActivityList } from './ActivityTimeline.js';
import { DeliverySection } from './DeliverySection.js';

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

function WorkerSummary({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const long = text.split('\n').length > 6 || text.length > 480;
  return (<>
    <div className="af-sl">Worker's summary</div>
    <div className={'af-result' + (long && !all ? ' af-rv-clamp' : '')}>{text}</div>
    {long && <button className="af-dt-more" onClick={() => setAll(!all)}>{all ? 'Show less' : 'Show all'}</button>}
  </>);
}

/** Non-technical summary written back to Azure DevOps when an AB# task completes; editable while in review or delivering. */
function StakeholderSummary({ taskKey, text, editable, onSaved }: {
  taskKey: string; text: string | null; editable: boolean; onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text ?? '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setEditing(false);
    setDraft(text ?? '');
    setErr(null);
  }, [taskKey]);

  const startEdit = () => {
    setDraft(text ?? '');
    setErr(null);
    setEditing(true);
  };

  const save = async () => {
    setSaving(true);
    setErr(null);
    try {
      const cleaned = draft.trim();
      await api.updateTask(taskKey, { stakeholderSummary: cleaned ? cleaned : null });
      setEditing(false);
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to save Azure DevOps summary.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="af-sl-row af-sl-wrap">
        <div className="af-sl">Azure DevOps summary</div>
        {editable && !editing && (
          <button type="button" className="af-mini" onClick={startEdit}>{text ? 'Edit' : 'Add'}</button>
        )}
      </div>
      {editing ? (
        <div className="af-cbox" style={{ marginTop: 0 }}>
          <textarea
            aria-label="Azure DevOps summary"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Brief non-technical summary in the User Story's language (2–4 sentences)..."
            rows={4}
            disabled={saving}
          />
          {err && <div className="af-err" role="alert">{err}</div>}
          <div className="row">
            <button type="button" className="af-mini" disabled={saving} onClick={() => setEditing(false)}>Cancel</button>
            <button type="button" className="af-btn-primary" disabled={saving} onClick={() => void save()}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      ) : text ? (
        <>
          <div className="af-result af-stakeholder">{text}</div>
          {editable && <div className="af-stakeholder-hint">Posted to the Azure DevOps User Story when this task is done.</div>}
        </>
      ) : (
        <div className="af-result af-stakeholder-empty">
          {editable
            ? 'No non-technical summary yet — Azure DevOps will fall back to the technical result summary when closed.'
            : 'No non-technical summary was recorded.'}
        </div>
      )}
    </>
  );
}

interface Props {
  task: TaskDetailView;
  tasks: readonly Task[];
  workspaces: string[];
  branchLabel: string | null;
  sharedDiff: TaskDiffState;
  editing: boolean;
  onStopEdit: () => void;
  onOpenTask?: ((key: string) => void) | undefined;
  onOpenChanges: () => void;
  onOpenActivity: () => void;
  onAfterMutation: () => void;
  onRestart: () => void;
  onDelete: () => void;
  runAction: (promise: Promise<unknown>, fallback: string) => void;
}

/** 3-column Overview sheet for the task detail dialog. */
export function DetailOverviewTab({
  task,
  tasks,
  workspaces,
  branchLabel,
  sharedDiff,
  editing,
  onStopEdit,
  onOpenTask,
  onOpenChanges,
  onOpenActivity,
  onAfterMutation,
  onRestart,
  onDelete,
  runAction,
}: Props) {
  const hosts = useWorkerHosts(editing);
  const reviewing = task.status === 'in_review' && task.kind === 'code';
  const visibleLinks = uniqueDisplayLinks(task.links);
  const recent = task.activity.slice(-3);
  const isAdoImpl = /^AB#\d+:/.test(task.title) && task.stage === 'implementation';
  const stakeholderText = task.stakeholderSummary ?? null;
  const showStakeholder = stakeholderText !== null || (isAdoImpl && (task.status === 'in_review' || task.status === 'delivering' || task.status === 'done'));
  const stakeholderEditable = task.status === 'in_review' || task.status === 'delivering';
  const stakeholderSection = showStakeholder ? (
    <StakeholderSummary taskKey={task.key} text={stakeholderText} editable={stakeholderEditable} onSaved={onAfterMutation} />
  ) : null;

  const narrative = (
    <>
      {!reviewing && (
        <>
          <div className="af-sl">Journey</div>
          <StatusTrail activity={task.activity} current={task.status} currentStage={task.stage} />
          {task.resultSummary && (
            <>
              <div className="af-sl">Result summary</div>
              <div className="af-result">{task.resultSummary}</div>
            </>
          )}
          {stakeholderSection}
        </>
      )}
      <div className="af-sl">Spec</div>
      <TaskText className="af-d-body" text={task.spec} />
      {task.attachments.length > 0 && (
        <div className="af-atts">
          {task.attachments.map((a) => (
            <AttachmentLink key={a.id} id={a.id} filename={a.filename} className="af-att" />
          ))}
        </div>
      )}
      {!(reviewing && (task.reviewBrief?.criteria.length ?? 0) > 0) && (
        <>
          <div className="af-sl">Acceptance criteria</div>
          <TaskText className="af-d-body" text={task.acceptanceCriteria} />
        </>
      )}
      {task.originalSpec && (
        <>
          <div className="af-sl">Original description</div>
          <TaskText className="af-d-body" text={task.originalSpec} />
          <div className="af-sl">Original acceptance criteria</div>
          <TaskText className="af-d-body" text={task.originalAcceptanceCriteria ?? ''} />
        </>
      )}
      {task.plan && (
        <>
          <div className="af-sl">Plan</div>
          <TaskText className="af-d-body" text={task.plan} />
        </>
      )}
      {reviewing && (
        <>
          <div className="af-sl">Journey</div>
          <StatusTrail activity={task.activity} current={task.status} currentStage={task.stage} />
        </>
      )}
    </>
  );

  return (
    <div className="af-dt-sheet">
      <div className="af-dt-col">
        <AttentionPanel key={`attention:${task.key}`} taskKey={task.key} />
        {task.status === 'in_progress' && (
          <LiveSection taskKey={task.key} claimedAt={task.claimedAt} claimedBy={task.claimedBy} />
        )}
        {task.status === 'blocked' && (
          <BlockedBanner
            activity={task.activity}
            taskKey={task.key}
            block={task.block}
            onAnswered={onAfterMutation}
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
            onChanged={onAfterMutation}
            parked={task.status === 'backlog'}
            repairExhausted={task.delivery?.repairExhausted === true}
            {...(task.status !== 'backlog' && (task.failure.skipListed || task.delivery?.repairExhausted) ? { onRestart } : {})}
          />
        )}
        {!reviewing && task.reviewBrief && (
          <div className="af-airev-row"><AiReviewChip brief={task.reviewBrief} /></div>
        )}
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
              ? api.approve(task.key, reason, { submissionId: task.submission.id, headSha: task.submission.headSha })
              : api.approve(task.key, reason)).then(onAfterMutation)}
            onMarkDone={(reason, prUrl) => (task.submission
              ? api.markDone(task.key, reason, prUrl, { submissionId: task.submission.id, headSha: task.submission.headSha })
              : api.markDone(task.key, reason, prUrl)).then(onAfterMutation)}
            onRequestChanges={(fb) => api.requestChanges(task.key, fb).then(onAfterMutation)}
            onOpenChanges={onOpenChanges}
          />
        )}
        <DeliverySection task={task} runAction={runAction} onMutated={onAfterMutation} />
        {editing && (task.status === 'backlog' || task.status === 'queued') && (
          <TaskForm
            mode="edit"
            initial={task}
            hosts={hosts}
            workspaces={task.status === 'backlog' ? workspaces : []}
            initialWorkspace={task.workspace}
            onSubmit={(fields, images, removedIds) =>
              api.updateTask(task.key, fields)
                .then(async () => {
                  for (const id of removedIds) await api.deleteAttachment(id);
                  for (const img of images) await api.addAttachment(task.key, img);
                })
                .then(() => { onStopEdit(); onAfterMutation(); })
            }
            onCancel={onStopEdit}
          />
        )}
        {narrative}
        <div className="af-sl">Discussion</div>
        <CommentBox onSubmit={(b) => api.addComment(task.key, b).then(onAfterMutation)} />
        <ActivityList entries={recent} />
        {task.activity.length > recent.length && (
          <button className="af-dt-more" onClick={onOpenActivity}>
            All {task.activity.length} activity entries →
          </button>
        )}
      </div>

      <div className="af-dt-col">
        {reviewing && task.resultSummary && <WorkerSummary text={task.resultSummary} />}
        {reviewing && stakeholderSection}
        <div className="af-sl">Details</div>
        <dl className="af-def">
          <dt>Workspace</dt><dd>{task.workspace}</dd>
          <dt>Repo</dt><dd className="mono">{task.repoPath}</dd>
          {task.workerHost && (<>
            <dt>Worker host</dt>
            <dd className="mono" title="Only a dispatcher on this machine runs the task's workers">{task.workerHost}{task.targetHost ? '' : ' (workspace default)'}</dd>
          </>)}
          <dt>Owner</dt><dd>{task.claimedAt ? (task.claimedBy ?? 'agent') : 'you'}</dd>
          <dt>Updated</dt><dd>{timeAgo(task.updatedAt)}</dd>
        </dl>
        <IntakePanel task={task} onChanged={onAfterMutation} />
        <div className="af-sl">Metrics</div>
        <TaskMetrics metrics={task.metrics} />
      </div>

      <div className="af-dt-col">
        {visibleLinks.length > 0 && (
          <>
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
          </>
        )}
        {branchLabel && (
          <Changes taskKey={task.key} branchLabel={branchLabel} updatedAt={task.updatedAt} sharedDiff={sharedDiff} onViewDiff={onOpenChanges} />
        )}
        <div className="af-sl">Dependencies</div>
        <TaskDependencies key={task.key} task={task} tasks={tasks} onOpenTask={onOpenTask} onMutated={onAfterMutation} />
        {task.status !== 'in_progress' && (
          <div className="af-danger-row">
            <ConfirmButton
              label="Delete task"
              confirmLabel="Confirm delete?"
              className="af-danger"
              resetKey={task.key}
              title="Permanently deletes this task with its activity and links."
              onConfirm={onDelete}
            />
          </div>
        )}
      </div>
    </div>
  );
}
