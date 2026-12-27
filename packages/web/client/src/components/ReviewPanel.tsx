import { useEffect, useMemo, useState } from 'react';
import type { ReviewGroup, TaskDetailView } from '../types.js';
import { useTaskDiff, type TaskDiffState } from '../useTaskDiff.js';
import { defaultDecisions, selectedIssues, type ReviewDecisions } from '../composeReviewFeedback.js';
import { GROUP_LABEL, HEADLINE_TITLE, reviewSentence, shortNames } from '../reviewText.js';
import { ReviewCriteria } from './ReviewCriteria.js';
import { ReviewIssueCard } from './ReviewIssueCard.js';
import { ReviewEvidence } from './ReviewEvidence.js';
import { ReviewEvidenceSection } from './ReviewEvidenceSection.js';
import { ReviewSendBack } from './ReviewSendBack.js';
import { ReviewApprove } from './ReviewApprove.js';
import { ReviewMarkDone } from './ReviewMarkDone.js';
import { ConsensusDiscussion } from './ConsensusDiscussion.js';
import { approveLabel, cardConcerns, nextActionHint, revisionLines } from '../reviewConcerns.js';
import { NextAction } from './NextAction.js';
import { I } from '../icons.js';

interface Props {
  task: TaskDetailView;
  /** Approve routes to delivering (an implementation code task on a git-host branch). */
  willDeliver: boolean;
  /** Resolves when approved; rejects with the server's message (shown in the approve dialog). */
  onApprove: (reason?: string) => Promise<unknown>;
  /** Deliberate human close for a stale implementation review (e.g. merged externally). */
  onMarkDone?: (reason: string, prUrl?: string) => Promise<unknown>;
  onRequestChanges: (body: string) => Promise<unknown>;
  /** Switch the drawer to its Changes tab. */
  onOpenChanges: () => void;
  /** Preloaded diff state lifted into DetailPanel (when omitted, ReviewPanel fetches its own). */
  sharedDiff?: TaskDiffState | undefined;
}

const GROUPS: ReviewGroup[] = ['must', 'call', 'should', 'fyi'];
const GROUP_SUB: Record<ReviewGroup, string> = {
  must: 'The reviewers agree these block approval.',
  call: 'The reviewers don\'t agree on these, so you decide.',
  should: 'Worth fixing, not blocking.',
  fyi: 'Worth knowing, not blocking.',
};

/** A your-call row's current decision, shown on the verdict card's blocking list. */
const DECIDED: Record<ReviewDecisions[string] & string | 'none', string> = { none: 'Undecided', must: 'Must fix', should: 'Should fix', dismiss: 'Dismissed' };

type Filter = { kind: 'group'; group: ReviewGroup } | { kind: 'criterion'; id: string } | null;
type Overlay = { kind: 'evidence'; issueId: string } | { kind: 'sendback' } | { kind: 'approve' } | { kind: 'markdone' } | null;

const AI_REVIEW_MARKER = /^ai-review\/v[12]\b/i;
const latestReviewActivityId = (activity: TaskDetailView['activity']): number | null =>
  activity.reduce<number | null>((max, a) => (a.type === 'comment' && AI_REVIEW_MARKER.test(a.body.trimStart()) && (max === null || a.id > max) ? a.id : max), null);

/** A review's identity: task + submission + review activity id (plus content fallback when omitted). */
const signatureOf = (task: TaskDetailView) => {
  const brief = task.reviewBrief ?? null;
  return JSON.stringify([
    task.id, task.key, task.submission?.id ?? null, task.aiReview?.revision?.submissionId ?? null, latestReviewActivityId(task.activity),
    brief ? [brief.headline, brief.headSha, brief.issues.map((i) => [i.id, i.group, i.title, i.source, i.problem])] : 'none',
  ]);
};

/**
 * The human review gate for a code task:
 * a verdict card, the criteria next to the worker's claims, each distinct issue with a decision, and
 * the dialogs that send the decided issues back or approve over them with a reason.
 */
export function ReviewPanel({ task, willDeliver, onApprove, onMarkDone, onRequestChanges, onOpenChanges, sharedDiff }: Props) {
  const brief = task.reviewBrief ?? null;
  const signature = signatureOf(task);
  const [decisions, setDecisions] = useState<ReviewDecisions>(() => defaultDecisions(brief));
  const [filter, setFilter] = useState<Filter>(null);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [flashId, setFlashId] = useState<string | null>(null);

  useEffect(() => { setDecisions(defaultDecisions(brief)); setFilter(null); setOverlay(null); setApproveError(null); setFlashId(null); }, [signature]);

  // A blocking-issue row jumps to its card (the filter cleared first, so the card is rendered).
  useEffect(() => {
    if (!flashId) return;
    document.querySelector(`[data-issue="${CSS.escape(flashId)}"]`)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    const t = setTimeout(() => setFlashId(null), 1600);
    return () => clearTimeout(t);
  }, [flashId]);
  const jumpTo = (id: string) => { setFilter(null); setFlashId(id); };

  // Reuse the diff lifted into DetailPanel when provided; fall back to a local fetch for standalone use.
  const branchLink = task.links.filter((l) => l.kind === 'branch').at(-1);
  const localDiff = useTaskDiff(task.key, branchLink?.label ?? null, task.updatedAt, sharedDiff === undefined);
  const diff = sharedDiff ?? localDiff;
  const diffCurrent = diff.updatedAt === task.updatedAt;

  const names = useMemo(() => shortNames(brief?.reviewers ?? []), [brief?.reviewers]);
  const readOnly = brief?.headline === 'pending';
  const sendCount = selectedIssues(brief, decisions).length;
  const blocking = brief?.headline === 'changes_needed' || brief?.headline === 'your_call';
  const label = approveLabel(task.stage, willDeliver);
  const revision = revisionLines(task);
  const concerns = cardConcerns(task);
  const hint = nextActionHint(task, willDeliver);
  const blockingIssues = brief && !readOnly
    ? [...brief.issues.filter((i) => i.group === 'must'), ...brief.issues.filter((i) => i.group === 'call')] : [];
  const undecided = blockingIssues.filter((i) => i.group === 'call' && decisions[i.id] === undefined).length;
  const meta = brief ? [
    brief.reviewers.length ? [...names.values()].join(' + ') : null,
    revision.line ?? (brief.headSha ? `commit ${brief.headSha.slice(0, 7)}` : null),
    brief.counts.merged ? `${brief.counts.merged} duplicate${brief.counts.merged === 1 ? '' : 's'} merged` : null,
    brief.counts.rejected === 0 && brief.reviewers.length > 1 ? '0 rejected' : null,
  ].filter(Boolean).join(' · ') : revision.line;
  const fileCount = diffCurrent ? diff.loaded?.parsed.files.length ?? null : null;
  const approveBlocked = task.stage === 'implementation' && task.submission?.freshness === 'stale';

  const approveNow = () => {
    setApproveError(null);
    onApprove(undefined).catch((e: Error) => setApproveError(e.message));
  };
  const visible = (brief?.issues ?? []).filter((i) =>
    filter === null ? true : filter.kind === 'group' ? i.group === filter.group : i.criteria?.includes(filter.id) ?? false);
  const evidenceIssue = overlay?.kind === 'evidence' ? brief?.issues.find((i) => i.id === overlay.issueId) ?? null : null;

  const requestButton = (
    <button type="button" className={blocking ? 'af-btn-primary' : 'af-mini'} onClick={() => setOverlay({ kind: 'sendback' })}>
      {brief ? `Request changes (${sendCount})` : 'Request changes'}
    </button>
  );
  const approveButton = blocking
    ? <button type="button" className="af-mini" disabled={approveBlocked} onClick={() => setOverlay({ kind: 'approve' })}>Approve anyway…</button>
    : <button type="button" className="af-btn-primary" disabled={approveBlocked} onClick={approveNow}>{I.check({ width: 14, height: 14 })}{label}</button>;

  return (
    <div className="af-rv">
      <section className={'af-rv-verdict ' + (brief?.headline ?? 'none')} aria-labelledby="af-rv-verdict-title">
        <div className="top">
          <span className="ic" aria-hidden="true">{I.bot({})}</span>
          <div className="tx">
            <span className="eyebrow">AI review</span>
            <h3 id="af-rv-verdict-title">{brief ? HEADLINE_TITLE[brief.headline] : 'No AI review yet'}</h3>
            {(meta || (brief && brief.counts.rejected > 0)) && (
              <div className="meta" title={brief?.reviewers.join(' + ')}>
                {meta && <span aria-label="Review details">{meta}</span>}
                {brief && brief.counts.rejected > 0 && (
                  <details className="af-rv-rejected">
                    <summary>{`${brief.counts.rejected} rejected`}</summary>
                    <ul>{brief.rejected.map((r) => <li key={r.id}>{`${r.id} ${r.title} · raised by ${names.get(r.source) ?? r.source}`}</li>)}</ul>
                  </details>
                )}
              </div>
            )}
          </div>
        </div>
        {brief && <p className="sentence">{reviewSentence(brief)}</p>}
        {blockingIssues.length > 0 && (
          <ul className="af-rv-blocking" aria-label="Blocking issues">
            {blockingIssues.map((i) => (
              <li key={i.id} className={i.group}>
                <button type="button" onClick={() => jumpTo(i.id)}>
                  <span className={'af-rv-badge ' + i.group}>{GROUP_LABEL[i.group]}</span>
                  <span className="id">{i.id}</span>
                  <span className="title">{i.title}</span>
                  {i.criteria && i.criteria.length > 0 && <span className="crit">{i.criteria.join(', ')}</span>}
                  {i.group === 'call' && <span className="state">{DECIDED[decisions[i.id] ?? 'none']}</span>}
                  <span className="go" aria-hidden="true">→</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {undecided > 0 && <p className="af-rv-progress" aria-live="polite">{`${undecided} ${undecided === 1 ? 'issue needs' : 'issues need'} your decision`}</p>}
        {brief && GROUPS.filter((g) => brief.counts[g] > 0).length > 1 && (
          <div className="pills" role="group" aria-label="Filter issues by group">
            {GROUPS.filter((g) => brief.counts[g] > 0).map((g) => {
              const on = filter?.kind === 'group' && filter.group === g;
              return (
                <button key={g} type="button" className={'af-rv-pill ' + g} aria-pressed={on} aria-label={`${GROUP_LABEL[g]} · ${brief.counts[g]}`}
                  onClick={() => setFilter(on ? null : { kind: 'group', group: g })}>
                  <span className="n">{brief.counts[g]}</span><span>{GROUP_LABEL[g]}</span>
                </button>
              );
            })}
          </div>
        )}
        {concerns.length > 0 && (
          <ul className="af-rv-callouts" aria-label="Concerns">
            {concerns.map((c) => <li key={c} className={c === revision.stale ? 'stale' : undefined}>{c}</li>)}
          </ul>
        )}
        {task.evidence && <ReviewEvidenceSection evidence={task.evidence} />}
        <div className="actions">
          {blocking ? <>{requestButton}{approveButton}</> : <>{approveButton}{requestButton}</>}
          {approveBlocked && onMarkDone && (
            <button
              type="button"
              className="af-mini"
              onClick={() => setOverlay({ kind: 'markdone' })}
              title="PR already merged outside the board? Close this stale review directly as done with a reason."
            >
              Mark done…
            </button>
          )}
          <button type="button" className="af-rv-link open" onClick={onOpenChanges}>
            {fileCount !== null ? `Open changes · ${fileCount} ${fileCount === 1 ? 'file' : 'files'}` : 'Open changes'}
          </button>
        </div>
        <NextAction sentence={hint} />
        {approveError && <p className="af-rv-error" role="alert">{approveError}</p>}
      </section>

      {brief && brief.criteria.length > 0 && (
        <ReviewCriteria brief={brief} claims={task.criteriaClaims ?? null}
          selected={filter?.kind === 'criterion' ? filter.id : null}
          onSelect={(id) => setFilter(id ? { kind: 'criterion', id } : null)} />
      )}

      {brief && brief.issues.length > 0 && (
        <section className="af-rv-issues" aria-label="Issues">
          {filter && (
            <div className="af-rv-filter">
              <span>{filter.kind === 'group' ? `Showing ${GROUP_LABEL[filter.group]} only` : `Showing the issues linked to ${filter.id}`}</span>
              <button type="button" className="af-mini" onClick={() => setFilter(null)}>{`Show all ${brief.issues.length}`}</button>
            </div>
          )}
          {GROUPS.map((g) => {
            const items = visible.filter((i) => i.group === g);
            if (items.length === 0) return null;
            return (
              <div key={g} className="af-rv-group">
                <div className="ghd">
                  <h4 className={g}>{`${GROUP_LABEL[g]} · ${items.length}`}</h4>
                  <span className="sub">{GROUP_SUB[g]}</span>
                </div>
                {items.map((issue) => (
                  <ReviewIssueCard key={issue.id} issue={issue} criteria={brief.criteria} names={names} flash={issue.id === flashId}
                    decision={decisions[issue.id]} readOnly={readOnly}
                    onDecide={(d) => setDecisions((prev) => ({ ...prev, [issue.id]: d }))}
                    onEvidence={() => setOverlay({ kind: 'evidence', issueId: issue.id })}
                    onCriterion={(id) => setFilter({ kind: 'criterion', id })} />
                ))}
              </div>
            );
          })}
        </section>
      )}

      {task.aiReview?.consensus && <ConsensusDiscussion consensus={task.aiReview.consensus} />}

      {evidenceIssue && brief && (
        <ReviewEvidence issue={evidenceIssue} brief={brief} claims={task.criteriaClaims ?? null} names={names}
          diff={diffCurrent ? (diff.loaded?.parsed ?? null) : undefined} diffError={diffCurrent ? diff.error : null}
          onClose={() => setOverlay(null)} onOpenChanges={() => { setOverlay(null); onOpenChanges(); }} />
      )}
      {overlay?.kind === 'sendback' && (
        <ReviewSendBack brief={brief} decisions={readOnly ? {} : decisions} onSend={onRequestChanges} onClose={() => setOverlay(null)} />
      )}
      {overlay?.kind === 'approve' && brief && (
        <ReviewApprove brief={brief} confirmLabel={label.replace('Approve', 'Approve anyway')} onApprove={(reason) => onApprove(reason)} onClose={() => setOverlay(null)} />
      )}
      {overlay?.kind === 'markdone' && onMarkDone && (
        <ReviewMarkDone submission={task.submission ?? null} onMarkDone={onMarkDone} onClose={() => setOverlay(null)} />
      )}
    </div>
  );
}
