import type { TaskDetailView } from '../../types.js';
import { api } from '../../api.js';
import { timeAgo } from '../../time.js';
import { postMergeCheckResult, postMergeLabel, postMergeReason, usePostMerge } from '../../postMerge.js';
import { nextAction } from '../../reviewConcerns.js';
import { DeliveryChip } from '../DeliveryChip.js';
import { DeliveringFeedback } from '../DeliveringFeedback.js';
import { NextAction } from '../NextAction.js';

interface Props {
  task: TaskDetailView;
  runAction: (promise: Promise<unknown>, fallback: string) => void;
  onMutated: () => void;
}

/** Whether the workspace's named checks ran and passed on exactly the merge commit, and if not, why. */
function MergeCommit({ stored }: { stored: NonNullable<NonNullable<TaskDetailView['delivery']>['postMerge']> }) {
  const merge = usePostMerge(stored);
  const reason = postMergeReason(merge);
  return (
    <div className="af-postmerge">
      <div><strong>Merge commit: {postMergeLabel(merge)}</strong>{merge.sha && <> · <span className="mono" title={merge.sha}>{merge.sha.slice(0, 7)}</span></>}</div>
      {reason && <div className="why">{reason}</div>}
      <ul>
        {merge.checks.map((c) => (
          <li key={c.name} className={c.outcome}>
            {c.url ? <a href={c.url} target="_blank" rel="noreferrer">{c.name}</a> : <span>{c.name}</span>}: {postMergeCheckResult(merge, c.outcome)}
          </li>
        ))}
      </ul>
      <div className="checked">
        merged {timeAgo(merge.mergedAt)} · {merge.lastReadAt ? `last ${merge.state === 'red' ? '' : 'complete '}read ${timeAgo(merge.lastReadAt)}` : 'never read completely'}
        {merge.lastAttemptAt && merge.lastAttemptAt !== merge.lastReadAt && <> · last attempt {timeAgo(merge.lastAttemptAt)}</>}
        {merge.followUp && <> · follow-up {merge.followUp} was made for the repair</>}
      </div>
    </div>
  );
}

/** Delivery verification status, failing checks, create-PR link, and human delivery overrides. */
export function DeliverySection({ task, runAction, onMutated }: Props) {
  if (!task.delivery) return null;

  return (
    <div className="af-delivery-sec">
      <div className="hd">
        <DeliveryChip delivery={task.delivery} />
        {task.delivery.checkedAt && (
          <span className="checked">last checked {timeAgo(task.delivery.checkedAt)}</span>
        )}
      </div>
      {task.delivery.postMerge && <MergeCommit stored={task.delivery.postMerge} />}
      {!task.delivery.postMerge && task.delivery.failing.length > 0 && (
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
          <DeliveringFeedback task={task} onMutated={onMutated} />
        </>
      )}
    </div>
  );
}
