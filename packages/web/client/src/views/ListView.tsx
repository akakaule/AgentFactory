import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import type { Task } from '../types.js';
import { STATUS_LABELS, STATUS_COLORS } from '../status.js';
import { shortTime } from '../time.js';
import { formatMoney, useDisplayCurrency } from '../currency.js';
import { api } from '../api.js';
import { cancelPlan, outcomeMessage, plural, queueAcknowledgment, queuePlan, runBulk, type Skipped } from '../bulkActions.js';
import { hasOpenDialog } from '../useEscapeToClose.js';

// active work first, archive last (per the design handoff)
const ORDER: Record<Task['status'], number> = {
  in_progress: 0, in_review: 1, delivering: 2, blocked: 3, queued: 4, backlog: 5, done: 6, cancelled: 7,
};

/** Skip reasons listed in the menu before it summarizes the rest as "and N more". */
const SKIP_LINES = 5;

interface Props {
  tasks: Task[];
  multiWs?: boolean | undefined;
  onOpen: (key: string) => void;
  /** Called after a bulk action, so the board refetches. */
  onChanged?: (() => void) | undefined;
}

export function ListView({ tasks, multiWs, onOpen, onChanged }: Props) {
  const cur = useDisplayCurrency();
  const rows = useMemo(
    () => tasks.slice().sort(
      (x, y) => (ORDER[x.status] - ORDER[y.status]) || (Date.parse(y.updatedAt) - Date.parse(x.updatedAt)),
    ),
    [tasks],
  );

  // Selection: ctrl/cmd-click or a row's checkbox toggles, shift-click extends from the last
  // toggled row, a plain click still opens the task. Right-click (or Actions) opens the menu.
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [armed, setArmed] = useState<'queue' | 'cancel' | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  // A task that left the list (archived, filtered out) leaves the selection too.
  const keys = rows.map((t) => t.key).join('\n');
  useEffect(() => {
    const present = new Set(keys.split('\n'));
    setSelected((s) => ([...s].every((k) => present.has(k)) ? s : new Set([...s].filter((k) => present.has(k)))));
  }, [keys]);

  const chosen = rows.filter((t) => selected.has(t.key));

  const closeMenu = () => { setMenu(null); setArmed(null); };

  const toggle = (key: string) => {
    anchor.current = key;
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };
  const extendTo = (key: string) => {
    const from = rows.findIndex((t) => t.key === anchor.current);
    if (from < 0) { toggle(key); return; }
    const to = rows.findIndex((t) => t.key === key);
    const [lo, hi] = from < to ? [from, to] : [to, from];
    setSelected((s) => new Set([...s, ...rows.slice(lo, hi + 1).map((t) => t.key)]));
  };

  const onRowClick = (e: ReactMouseEvent, key: string) => {
    if (e.shiftKey && anchor.current) extendTo(key);
    else if (e.ctrlKey || e.metaKey) toggle(key);
    else onOpen(key);
  };
  const onCheck = (e: ReactMouseEvent, key: string) => {
    e.stopPropagation();
    if (e.shiftKey && anchor.current) extendTo(key); else toggle(key);
  };
  const onRowMenu = (e: ReactMouseEvent, key: string) => {
    e.preventDefault();
    if (!selected.has(key)) { setSelected(new Set([key])); anchor.current = key; }
    setArmed(null);
    setMenu({ x: e.clientX, y: e.clientY });
  };

  const allSelected = rows.length > 0 && chosen.length === rows.length;
  const headerBox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (headerBox.current) headerBox.current.indeterminate = chosen.length > 0 && !allSelected;
  }, [chosen.length, allSelected]);

  // Escape closes the menu first, then clears the selection — unless a dialog/drawer is open
  // on top (in which case Escape closes that dialog without discarding the user's selection).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasOpenDialog() || document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return;
      if (menu) closeMenu();
      else if (selected.size > 0) setSelected(new Set());
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menu, selected.size]);

  const queue = queuePlan(chosen);
  const cancel = cancelPlan(chosen);

  const run = async (action: 'queue' | 'cancel') => {
    const plan = action === 'queue' ? queue : cancel;
    closeMenu();
    setBusy(true);
    const outcome = await runBulk(plan.tasks, (t) => action === 'queue'
      ? api.setStatus(t.key, 'queued', undefined, queueAcknowledgment(t))
      : api.setStatus(t.key, 'cancelled'));
    setResult(outcomeMessage(action === 'queue' ? 'Queued' : 'Cancelled', outcome));
    // What failed stays selected, so it can be retried or opened.
    setSelected(new Set(outcome.failed.map((f) => f.key)));
    setBusy(false);
    onChanged?.();
  };

  const onQueue = () => {
    if (queue.flagged > 0 && armed !== 'queue') { setArmed('queue'); return; }
    void run('queue');
  };
  const onCancel = () => {
    if (armed !== 'cancel') { setArmed('cancel'); return; }
    void run('cancel');
  };

  return (
    <div className="af-list">
      <div className="af-list-inner">
        {(chosen.length > 0 || result) && (
          <div className="af-bulkbar">
            {chosen.length > 0 && (<>
              <span className="af-bulkbar-count">{chosen.length} selected</span>
              <button
                className="af-mini"
                disabled={busy}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setArmed(null);
                  setMenu({ x: r.left, y: r.bottom + 4 });
                }}
              >
                Actions
              </button>
              <button className="af-mini" onClick={() => setSelected(new Set())}>Clear</button>
              <span className="af-bulkbar-hint">Right-click a row for actions · Shift-click selects a range</span>
            </>)}
            {result && (
              <span className="af-bulkbar-result" role="status">
                {result}
                <button className="af-bulkbar-x" aria-label="Dismiss" onClick={() => setResult(null)}>×</button>
              </span>
            )}
          </div>
        )}
        <table className="lst">
          <thead>
            <tr>
              <th className="c-sel" style={{ width: 34 }}>
                <input
                  ref={headerBox}
                  type="checkbox"
                  aria-label="Select all"
                  checked={allSelected}
                  onChange={() => { setSelected(allSelected ? new Set() : new Set(rows.map((t) => t.key))); }}
                />
              </th>
              <th style={{ width: 70 }}>Key</th>
              <th>Title</th>
              {multiWs && <th style={{ width: 110 }}>Workspace</th>}
              <th style={{ width: 130 }}>Status</th>
              <th style={{ width: 130 }}>Owner</th>
              <th className="r" style={{ width: 80 }}>Cost</th>
              <th style={{ width: 90 }}>Updated</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => {
              const isSel = selected.has(t.key);
              return (
                <tr
                  key={t.key}
                  className={isSel ? 'sel' : undefined}
                  aria-selected={isSel}
                  onClick={(e) => onRowClick(e, t.key)}
                  // keep shift-click from selecting the row text
                  onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
                  onContextMenu={(e) => onRowMenu(e, t.key)}
                >
                  <td className="c-sel" onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" aria-label={`Select ${t.key}`} checked={isSel} readOnly onClick={(e) => onCheck(e, t.key)} />
                  </td>
                  <td className="k c-key">{t.key}</td>
                  <td className="ti c-title">
                    {t.title}
                    {(t.status === 'backlog' || t.status === 'queued') && t.unmetDependencyCount > 0 && (
                      <span
                        className="af-dep-wait-chip"
                        title={`This task cannot start until ${t.unmetDependencyCount} ${t.unmetDependencyCount === 1 ? 'dependency is' : 'dependencies are'} done.`}
                      >
                        Waiting on {t.unmetDependencyCount}
                      </span>
                    )}
                  </td>
                  {multiWs && <td className="k c-ws">{t.workspace}</td>}
                  <td className="c-status">
                    <span className="st" style={{ color: STATUS_COLORS[t.status] }}>
                      <span className="dot" style={{ background: STATUS_COLORS[t.status] }}></span>
                      {STATUS_LABELS[t.status]}
                    </span>
                  </td>
                  <td className="k c-owner">{t.claimedAt ? (t.claimedBy ?? 'agent') : 'you'}</td>
                  <td className="k r cost c-cost" style={t.costUsd == null ? { color: 'var(--ink-3)' } : undefined}>{t.costUsd == null ? '—' : formatMoney(t.costUsd, cur)}</td>
                  <td className="k c-time" style={{ color: 'var(--ink-3)' }}>{shortTime(t.updatedAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {menu && chosen.length > 0 && (
        <BulkMenu at={menu} onClose={closeMenu}>
          <button role="menuitem" className="af-ctx-item" disabled={busy || queue.tasks.length === 0} onClick={onQueue}>
            {armed === 'queue' ? `Confirm: queue ${plural(queue.tasks.length)}, ${queue.flagged} flagged` : `Queue ${plural(queue.tasks.length)}`}
          </button>
          {armed === 'queue' && <p className="af-ctx-note">Task Intelligence flagged {plural(queue.flagged)}; queueing acknowledges the flags.</p>}
          <SkipNotes title="Not queued" skipped={queue.skipped} />
          <div className="af-ctx-sep" role="separator" />
          <button role="menuitem" className={'af-ctx-item danger' + (armed === 'cancel' ? ' armed' : '')} disabled={busy || cancel.tasks.length === 0} onClick={onCancel}>
            {armed === 'cancel' ? `Confirm cancel ${plural(cancel.tasks.length)}` : `Cancel ${plural(cancel.tasks.length)}`}
          </button>
          {armed === 'cancel' && cancel.started > 0 && (
            <p className="af-ctx-note">{cancel.started} {cancel.started === 1 ? 'has' : 'have'} already started; running agents are stopped. History is kept and you can reopen them.</p>
          )}
          <SkipNotes title="Not cancelled" skipped={cancel.skipped} />
        </BulkMenu>
      )}
    </div>
  );
}

function SkipNotes({ title, skipped }: { title: string; skipped: Skipped[] }) {
  if (skipped.length === 0) return null;
  const more = skipped.length - SKIP_LINES;
  return (
    <div className="af-ctx-skip">
      <span>{title}:</span>
      {skipped.slice(0, SKIP_LINES).map((s) => <span key={s.key}>{s.key}: {s.reason}</span>)}
      {more > 0 && <span>and {more} more</span>}
    </div>
  );
}

/** A context menu at a viewport point, kept on screen; closes on an outside click, scroll or resize. */
function BulkMenu({ at, onClose, children }: { at: { x: number; y: number }; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(at);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({ x: Math.max(4, Math.min(at.x, window.innerWidth - width - 4)), y: Math.max(4, Math.min(at.y, window.innerHeight - height - 4)) });
  }, [at.x, at.y]);
  useEffect(() => {
    const away = (e: Event) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    document.addEventListener('mousedown', away);
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', onClose, true);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onClose, true);
    };
  }, [onClose]);
  return (
    <div ref={ref} className="af-ctx" role="menu" aria-label="Actions for the selected tasks" style={{ left: pos.x, top: pos.y }}>
      {children}
    </div>
  );
}
