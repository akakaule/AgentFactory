import type { DragEvent } from 'react';
import type { AgentSessionView, QuotaWait, ReviewCriterionRow, Task } from '../types.js';
import { STATUS_COLORS, STAGE_LABELS, STAGE_COLORS } from '../status.js';
import { shortDateTime, shortTime, timeAgo } from '../time.js';
import { ENGINE_LABEL, shortModelLabel } from '../agentModelMeta.js';
import { ALIVE_MS, elapsed } from '../liveFormat.js';
import { taskBranch } from '../branch.js';
import { AiReviewChip } from './AiReviewChip.js';
import { FailureChip } from './FailureChip.js';
import { DeliveryChip } from './DeliveryChip.js';
import { IntakeChip } from './IntakeChip.js';
import { CriteriaStrip, notMetCaption } from './ReviewCriteria.js';
import { I } from '../icons.js';

/** The base marks a reader must see without opening the task; the review panel shows them all. */
const CARD_MARKS = new Set(['fails', 'claimed', 'claimed_passes']);

interface Props {
  task: Task;
  onOpen: (key: string) => void;
  showWorkspace?: boolean | undefined;
  wsHue?: string | undefined;
  liveAgent?: AgentSessionView | undefined;
  quotaWait?: QuotaWait | undefined;
  dragging?: boolean | undefined;
  onDragStart?: ((e: DragEvent, key: string) => void) | undefined;
  onDragEnd?: (() => void) | undefined;
}

function ActorChip({ task }: { task: Task }) {
  if (task.claimedAt) {
    const live = task.status === 'in_progress';
    return (
      <span className={'af-actor agent' + (live ? ' run' : '')}>
        {live ? <span className="af-runpip"></span> : <span className="av">{I.bot({})}</span>}
        {task.claimedBy ?? 'agent'}
        {live ? ' · working' : ''}
      </span>
    );
  }
  return (
    <span className="af-actor human">
      <span className="av">{I.person({})}</span>you
    </span>
  );
}

export function TaskCard({ task, onOpen, showWorkspace, wsHue, liveAgent, quotaWait, dragging, onDragStart, onDragEnd }: Props) {
  const now = Date.now();
  const liveAlive = liveAgent ? now - new Date(liveAgent.heartbeatAt).getTime() < ALIVE_MS : false;
  return (
    <div
      className={'af-card' + (dragging ? ' dragging' : '')}
      draggable={!!onDragStart}
      onDragStart={onDragStart ? (e) => onDragStart(e, task.key) : undefined}
      onDragEnd={onDragEnd}
      onClick={() => onOpen(task.key)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.key === ' ') e.preventDefault();
          onOpen(task.key);
        }
      }}
    >
      <span className="af-bar" style={{ background: STATUS_COLORS[task.status] }}></span>
      <div className="af-card-top">
        <span className="af-key">{task.key}</span>
        {showWorkspace && <span className="af-wsbadge" style={{ color: wsHue }}>{task.workspace}</span>}
        <ActorChip task={task} />
      </div>
      <div className="af-card-title">{task.title}</div>
      {task.status === 'in_progress' && liveAgent && (
        <div className={'af-card-live' + (liveAlive ? '' : ' stale')} title={liveAgent.phase ?? 'working…'}>
          <span className={'af-live-dot' + (liveAlive ? ' alive' : '')}></span>
          <span className="ph">{liveAgent.phase ?? 'working…'}</span>
          <span className="el">{liveAlive ? elapsed(liveAgent.startedAt, now) : `stale · ${timeAgo(liveAgent.heartbeatAt)}`}</span>
        </div>
      )}
      {task.spec && (
        <div className="af-card-spec">
          {task.spec.length > 240 ? `${task.spec.slice(0, 240)}…` : task.spec}
        </div>
      )}
      <div className="af-card-meta">
        <span className="af-chip" style={{ color: STAGE_COLORS[task.stage] }}>{STAGE_LABELS[task.stage]}</span>
        {(task.status === 'backlog' || task.status === 'queued') && task.unmetDependencyCount > 0 && (
          <span
            className="af-dep-wait-chip"
            title={`This task cannot start until ${task.unmetDependencyCount} ${task.unmetDependencyCount === 1 ? 'dependency is' : 'dependencies are'} done.`}
          >
            {I.link({})} Waiting on {task.unmetDependencyCount}
          </span>
        )}
        {/* branch exists by convention once a worker claims the task — but only at the
            implementation stage; doc-stage claims never touch the repo */}
        {task.claimedAt && task.stage === 'implementation' && <span className="af-chip">{I.branch({})}<span className="tx">{taskBranch(task.key, task.title)}</span></span>}
        {task.workerHost && task.status !== 'done' && task.status !== 'cancelled' && (
          <span className="af-chip" title={`Workers for this task run only on ${task.workerHost}${task.targetHost ? '' : ' (the workspace default)'}`}>
            {I.bot({})}<span className="tx">{task.workerHost}</span>
          </span>
        )}
        {/* surfaces a supervisor failure (timeout/crash/denial/out-of-attempts) right on the card */}
        <FailureChip failure={task.failure} />
        <IntakeChip task={task} />
        {quotaWait && ((quotaWait.role === 'worker' && task.status === 'queued') || (quotaWait.role === 'review' && task.status === 'in_review' && !liveAgent)) && (
          <span
            className="af-intake-chip af-quota-wait"
            title={quotaWait.pool === 'same_model'
              ? `Review waits on ${quotaWait.host}: no usable model left (configured reviewer wrote this itself; see task activity for details)`
              : `${quotaWait.role === 'review' ? 'Review waits' : 'Waits'} on ${quotaWait.host} for ${ENGINE_LABEL[quotaWait.engine]} quota${quotaWait.resetsAt ? ` until ${shortDateTime(quotaWait.resetsAt)}` : ''}`}
          >
            {quotaWait.pool === 'same_model'
              ? 'Review waits: no usable model left'
              : `${quotaWait.role === 'review' ? 'Review waits' : 'Waits'} for ${ENGINE_LABEL[quotaWait.engine]} quota${quotaWait.resetsAt ? ` · ${shortDateTime(quotaWait.resetsAt)}` : ''}`}
          </span>
        )}
        {task.quotaSwitch && (
          <span className="af-chip af-quota-switch" title={`Quota switch (${task.quotaSwitch.role})${task.quotaSwitch.resetsAt ? ` · resets ${shortDateTime(task.quotaSwitch.resetsAt)}` : ''}`}>
            {shortModelLabel(task.quotaSwitch.engine, task.quotaSwitch.model)} instead of {shortModelLabel(task.quotaSwitch.fromEngine, task.quotaSwitch.fromModel)}
          </span>
        )}
        {task.status === 'in_review' && <span className="af-tag review">{I.check({})}Needs review</span>}
        {task.status === 'in_review' && <AiReviewChip brief={task.reviewBrief} />}
        {task.baseMark && CARD_MARKS.has(task.baseMark.kind) && (
          <span className={'af-tag base ' + task.baseMark.kind} title={task.baseMark.reason ?? undefined}>{task.baseMark.text}</span>
        )}
        {task.delivery && <DeliveryChip delivery={task.delivery} />}
        <span className="af-meta-i">{I.clock({})}{shortTime(task.updatedAt)}</span>
      </div>
      {task.status === 'in_review' && task.kind === 'code' && <CardCriteria rows={task.reviewBrief?.criteria ?? []} />}
    </div>
  );
}

/** Each acceptance criterion's review status at a glance; only implementation reviews have rows. */
function CardCriteria({ rows }: { rows: ReviewCriterionRow[] }) {
  if (rows.length === 0) return null;
  const caption = notMetCaption(rows);
  return (
    <div className="af-rv-cardstrip">
      <CriteriaStrip rows={rows} />
      {caption && <span className="cap">{caption}</span>}
    </div>
  );
}
