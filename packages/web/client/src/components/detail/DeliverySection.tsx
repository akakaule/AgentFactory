import type { TaskDetailView } from '../../types.js';
import { api } from '../../api.js';
import { timeAgo } from '../../time.js';
import { nextAction } from '../../reviewConcerns.js';
import { DeliveryChip } from '../DeliveryChip.js';
import { DeliveringFeedback } from '../DeliveringFeedback.js';
import { NextAction } from '../NextAction.js';

interface Props {
  task: TaskDetailView;
  runAction: (promise: Promise<unknown>, fallback: string) => void;
  onMutated: () => void;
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
                title="Opens the git host's create-PR page with this task's branch preselected; the watcher picks the PR up on its next poll, unless the task already links or follows another one."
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
