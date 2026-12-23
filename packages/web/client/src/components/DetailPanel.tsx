import { useCallback, useEffect, useRef, useState } from 'react';
import '../styles/detail.css';
import '../styles/review.css';
import '../styles/intake.css';
import '../styles/live.css';
import type { Task, TaskDetailView } from '../types.js';
import { api } from '../api.js';
import { errorMessage, useEventQuery } from '../useQuery.js';
import { useTaskDiff } from '../useTaskDiff.js';
import { Modal } from './Modal.js';
import { CopyButton } from './CopyButton.js';
import { CommentBox } from './CommentBox.js';
import { LiveSection } from './LiveSection.js';
import { TranscriptSection } from './TranscriptSection.js';
import { VisualizationFrame } from './VisualizationFrame.js';
import { Changes } from './Changes.js';
import { TaskMetrics } from './TaskMetrics.js';
import { ActivityList } from './detail/ActivityTimeline.js';
import { DetailActionBar, DetailStatusPills } from './detail/DetailActionBar.js';
import { DetailOverviewTab } from './detail/DetailOverviewTab.js';

export { isSafeHttpUrl } from './detail/DetailOverviewTab.js';

interface Props {
  taskKey: string;
  tasks?: readonly Task[];
  workspaces?: string[];
  onOpenTask?: (key: string) => void;
  onClose: () => void;
  onChanged: () => void;
}

const DETAIL_TABS = ['overview', 'changes', 'logs', 'metrics', 'activity'] as const;
type DetailTab = typeof DETAIL_TABS[number];
const DETAIL_TAB_LABELS: Record<DetailTab, string> = {
  overview: 'Overview', changes: 'Changes', logs: 'Logs', metrics: 'Metrics', activity: 'Activity',
};

export function DetailPanel({ taskKey, tasks = [], workspaces = [], onOpenTask, onClose, onChanged }: Props) {
  const fetcher = useCallback(() => api.getTask(taskKey), [taskKey]);
  const { data: task, error, setError, refetch } = useEventQuery<TaskDetailView | null>(fetcher, null, { resetOnChange: true });

  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<DetailTab>('overview');
  const [showViz, setShowViz] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const currentTaskKey = useRef(taskKey);
  currentTaskKey.current = taskKey;

  useEffect(() => {
    setEditing(false);
    setTab('overview');
    setShowViz(false);
    setQueueError(null);
    setActionError(null);
  }, [taskKey]);

  const afterMutation = () => {
    setActionError(null);
    refetch();
    onChanged();
  };

  const runAction = (p: Promise<unknown>, fallback = 'Action failed.'): void => {
    setActionError(null);
    void p.then(afterMutation).catch((e: unknown) => setActionError(errorMessage(e, fallback)));
  };

  const branchLink = task?.links.filter((l) => l.kind === 'branch').at(-1);
  const sharedDiff = useTaskDiff(
    task?.key ?? null,
    branchLink?.label ?? null,
    task?.updatedAt ?? null,
    task !== null && (branchLink !== undefined || (task.status === 'in_review' && task.kind === 'code')),
  );

  const { origin, pathname, search } = window.location;

  return (
    <Modal className="af-detail-modal" ariaLabel={task ? `${taskKey}: ${task.title}` : taskKey} onClose={onClose}>
      <div className="af-drawer-head">
        <a className="af-key" href={`#task=${taskKey}`} title="Link to this task">{taskKey}</a>
        {task && <span className="af-wsbadge">{task.workspace}</span>}
        <CopyButton body={`${origin}${pathname}${search}#task=${taskKey}`} label="Copy link" />
        <button className="af-x" onClick={onClose} aria-label="Close">✕</button>
      </div>

      <div className="af-drawer-body af-dt-body">
        {error && <div style={{ color: 'var(--st-blocked)' }}>{error}</div>}
        {!task && !error && <div style={{ color: 'var(--ink-3)' }}>Loading…</div>}
        {task && (
          <>
            <div className="af-dt-top">
              <DetailStatusPills task={task} />
              <h2 className="af-d-title">{task.title}</h2>
              <div className="af-dt-strip">
                <DetailActionBar
                  task={task}
                  editing={editing}
                  onStartEdit={() => setEditing(true)}
                  queueError={queueError}
                  actionError={actionError}
                  onQueue={(to = 'queued') => {
                    setQueueError(null);
                    api.setStatus(task.key, to)
                      .then(afterMutation)
                      .catch((e: unknown) => setQueueError(errorMessage(e, 'Could not queue task.')));
                  }}
                  runAction={runAction}
                />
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
                <DetailOverviewTab
                  task={task}
                  tasks={tasks}
                  workspaces={workspaces}
                  branchLabel={branchLink?.label ?? null}
                  sharedDiff={sharedDiff}
                  editing={editing}
                  onStopEdit={() => setEditing(false)}
                  onOpenTask={onOpenTask}
                  onOpenChanges={() => setTab('changes')}
                  onOpenActivity={() => setTab('activity')}
                  onAfterMutation={afterMutation}
                  onRestart={() => {
                    const requestedKey = task.key;
                    setError(null);
                    void api.restart(requestedKey)
                      .then(afterMutation)
                      .catch((e: unknown) => {
                        if (currentTaskKey.current === requestedKey) setError(errorMessage(e, 'Could not restart task.'));
                      });
                  }}
                  onDelete={() => {
                    setActionError(null);
                    void api.deleteTask(task.key)
                      .then(() => { onChanged(); onClose(); })
                      .catch((e: unknown) => setActionError(errorMessage(e, 'Could not delete task.')));
                  }}
                  runAction={runAction}
                />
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

              {tab === 'logs' && (<><>{task.status === 'in_progress' && <LiveSection taskKey={task.key} />}</><TranscriptSection taskKey={task.key} status={task.status} /></>)}

              {tab === 'metrics' && (
                <>
                  <div className="af-sl">Metrics</div>
                  <TaskMetrics metrics={task.metrics} />
                </>
              )}

              {tab === 'activity' && (
                <>
                  <div className="af-sl">Activity</div>
                  <ActivityList entries={task.activity} emptyMessage="No activity yet." />
                  <CommentBox onSubmit={(b) => api.addComment(task.key, b).then(afterMutation)} />
                </>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
