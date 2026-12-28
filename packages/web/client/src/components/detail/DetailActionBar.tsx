import type { TaskDetailView } from '../../types.js';
import { STATUS_LABELS, STATUS_COLORS, STAGE_LABELS, STAGE_COLORS, hasOpenDelivery } from '../../status.js';
import { api } from '../../api.js';
import { timeAgo } from '../../time.js';
import { queueBlockMessage } from '../../queueGate.js';
import { composePrReview } from '../../composePrReview.js';
import { nextAction } from '../../reviewConcerns.js';
import { CopyButton } from '../CopyButton.js';
import { NextAction } from '../NextAction.js';
import { ConfirmButton } from '../ConfirmButton.js';

export function DetailStatusPills({ task }: { task: TaskDetailView }) {
  const hue = STATUS_COLORS[task.status];
  return (
    <div>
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
    </div>
  );
}

interface ActionBarProps {
  task: TaskDetailView;
  editing: boolean;
  onStartEdit: () => void;
  queueError: string | null;
  actionError: string | null;
  onQueue: (to?: 'queued' | 'in_review') => void;
  runAction: (promise: Promise<unknown>, fallback: string) => void;
}

/** Status-dependent lifecycle actions, queue gate notice, and action error alerts. */
export function DetailActionBar({
  task,
  editing,
  onStartEdit,
  queueError,
  actionError,
  onQueue,
  runAction,
}: ActionBarProps) {
  const queueBlocked = queueBlockMessage(task);

  return (
    <>
      <div className="af-d-tags">
        {task.status === 'backlog' && (<>
          <button className="af-mini go" disabled={queueBlocked !== null} title={queueBlocked ?? undefined} onClick={() => onQueue('queued')}>
            Queue task
          </button>
          {!editing && <button className="af-mini" onClick={onStartEdit}>Edit</button>}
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
        {task.status === 'queued' && !task.archivedAt && !hasOpenDelivery(task) && (
          <button
            className="af-mini"
            onClick={() => runAction(api.setStatus(task.key, 'backlog'), 'Could not move task to Backlog.')}
            title="Move back to Backlog — keeps stage, branch, history and attempts."
          >
            Move to Backlog
          </button>
        )}
        {task.status === 'queued' && !editing && <button className="af-mini" onClick={onStartEdit}>Edit</button>}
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
            onClick={() => onQueue(task.kind === 'pr-review' ? 'in_review' : 'queued')}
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
        {task.status !== 'cancelled' && !task.archivedAt && (
          <ConfirmButton
            label="Cancel task"
            confirmLabel="Confirm cancel?"
            className="af-mini danger"
            resetKey={task.key}
            title="Stop all work on this task and set it aside. Running agents are killed; history is kept and you can reopen it."
            onConfirm={() => runAction(api.setStatus(task.key, 'cancelled'), 'Could not cancel task.')}
          />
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
    </>
  );
}
