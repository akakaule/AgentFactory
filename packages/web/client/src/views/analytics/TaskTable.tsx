import { useEffect, useId, useRef, useState } from 'react';
import { cycleOf, stageMinutes } from '../../analyticsWindow.js';
import { STAGES, fmtDur, fmtNum, type AnalyticsTaskRow, type StageKey } from '../../metrics.js';
import type { Workspace } from '../../types.js';
import { wsColor } from '../../wsColor.js';
import { I } from '../../icons.js';
import { completedAt, roundsText } from './format.js';

export type TaskColumn = 'Done' | 'Cycle' | 'Rounds' | 'Cost' | 'Tokens' | StageKey;
const PAGE = 8;

const tokensOf = (t: AnalyticsTaskRow) => (t.tokensIn == null ? null : t.tokensIn + (t.tokensOut ?? 0));

/**
 * A ranked, paginated list of completed tasks. The first column is what the list is ranked by;
 * a row expands into the task's stage breakdown, rounds and usage, with a button that opens the
 * task drawer. Remount it (change its key) when the ranking or scope changes.
 */
export function TaskTable({ title, rows, primary, onOpen, workspaces, money }: {
  title: string; rows: AnalyticsTaskRow[]; primary: TaskColumn;
  onOpen?: ((key: string) => void) | undefined; workspaces: Workspace[]; money: (usd: number) => string;
}) {
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const headingId = useId();
  const prevRef = useRef<HTMLButtonElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef<'prev' | 'next' | null>(null);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const current = Math.min(page, pages - 1);
  const shown = rows.slice(current * PAGE, current * PAGE + PAGE);

  // A pager button that becomes disabled would drop focus to the page; hand it to the other one.
  useEffect(() => {
    const want = refocus.current;
    refocus.current = null;
    if (!want) return;
    const target = want === 'next' ? nextRef.current : prevRef.current;
    (target && !target.disabled ? target : want === 'next' ? prevRef.current : nextRef.current)?.focus();
  }, [current]);

  const stageLabel = (key: StageKey) => STAGES.find((s) => s.key === key)!.label;
  const label = (c: TaskColumn) => (c === 'Done' || c === 'Cycle' || c === 'Rounds' || c === 'Cost' || c === 'Tokens' ? c : stageLabel(c));
  const cell = (t: AnalyticsTaskRow, c: TaskColumn): string => {
    switch (c) {
      case 'Done': return t.doneAt ? completedAt(t.doneAt) : 'n/a';
      case 'Cycle': return fmtDur(cycleOf(t));
      case 'Rounds': return String(t.rounds);
      case 'Cost': return t.costUsd == null ? 'n/a' : money(t.costUsd);
      case 'Tokens': { const n = tokensOf(t); return n == null ? 'n/a' : fmtNum(n); }
      default: return fmtDur(stageMinutes(t, c));
    }
  };
  const columns: TaskColumn[] = [primary, ...(['Cycle', 'Rounds', 'Cost', 'Tokens'] as TaskColumn[]).filter((c) => c !== primary).slice(0, 3)];

  const go = (to: number, from: 'prev' | 'next') => { refocus.current = from; setOpen(null); setPage(to); };

  return (
    <section className="an-box an-list" aria-labelledby={headingId}>
      <div className="an-list-head">
        <h2 id={headingId}>{title}</h2>
        <div className="an-pager">
          <span>{rows.length ? `${current * PAGE + 1}–${current * PAGE + shown.length} of ${rows.length}` : '0 tasks'}</span>
          {rows.length > PAGE && (<>
            <button ref={prevRef} aria-label="Previous tasks" disabled={current === 0} onClick={() => go(current - 1, 'prev')}>{I.chev({ className: 'an-rot90' })}</button>
            <button ref={nextRef} aria-label="Next tasks" disabled={current >= pages - 1} onClick={() => go(current + 1, 'next')}>{I.chev({ className: 'an-rot-90' })}</button>
          </>)}
        </div>
      </div>
      <div className="an-taskrow an-thead" aria-hidden="true">
        <span>Task</span><span>Workspace</span>
        {columns.map((c, i) => <span key={c}>{label(c)}{i === 0 ? ' ↓' : ''}</span>)}
        <span></span>
      </div>
      {shown.map((t) => {
        const expanded = open === t.key;
        const detailId = `${headingId}-${t.key}`;
        return (
          <div className="an-entry" key={t.key}>
            <button className="an-taskrow" aria-expanded={expanded} aria-controls={expanded ? detailId : undefined}
              onClick={() => setOpen(expanded ? null : t.key)}>
              <span className="an-name"><span className="an-key">{t.key}</span><b>{t.title ?? ''}</b></span>
              <span className="an-ws"><i style={{ background: wsColor(workspaces, t.workspace) }}></i>{t.workspace}</span>
              {columns.map((c, i) => <span key={c} className={'an-num' + (i ? ' dim' : '')}>{cell(t, c)}</span>)}
              {I.chev({ className: 'an-chev', 'aria-hidden': true })}
            </button>
            {expanded && <TaskDetail id={detailId} task={t} money={money} onOpen={onOpen} />}
          </div>
        );
      })}
    </section>
  );
}

function TaskDetail({ id, task: t, money, onOpen }: {
  id: string; task: AnalyticsTaskRow; money: (usd: number) => string; onOpen?: ((key: string) => void) | undefined;
}) {
  const parts = STAGES.map((s) => ({ ...s, min: stageMinutes(t, s.key) }));
  const tokens = tokensOf(t);
  const flags = [roundsText(t.rounds), ...(t.reopened ? ['Reopened'] : []), ...((t.aiReviewFindings ?? 0) > 0 ? ['Approved past AI findings'] : [])];
  return (
    <div className="an-taskdetail" id={id} role="group" aria-label={`${t.key} details`}>
      <div className="an-row an-spread">
        <b>{t.workspace} · done {t.doneAt ? completedAt(t.doneAt) : 'n/a'} · {fmtDur(cycleOf(t))} cycle</b>
        <span>{flags.join(' · ')}</span>
      </div>
      <div className="an-strip" aria-hidden="true">
        {parts.filter((p) => p.min > 0).map((p) => <i key={p.key} style={{ flexGrow: p.min, background: p.hue }}></i>)}
      </div>
      <div className="an-legend">
        {parts.map((p) => <span key={p.key}><i style={{ background: p.hue }}></i>{p.label} <b>{fmtDur(p.min)}</b></span>)}
      </div>
      <div className="an-row an-spread">
        <span className="an-minor">
          {tokens == null
            ? 'No usage reported'
            : `${t.model ?? 'Unknown model'} · ${fmtNum(tokens)} tokens · ${t.costUsd == null ? 'unpriced' : money(t.costUsd)}`}
        </span>
        {onOpen && <button className="an-link" onClick={() => onOpen(t.key)}>Open {t.key}</button>}
      </div>
    </div>
  );
}
