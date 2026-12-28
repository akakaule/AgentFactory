import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Modal } from './Modal.js';
import { I } from '../icons.js';
import { STATUS_LABELS } from '../status.js';
import { useReviewDecision } from '../useReviewDecision.js';
import type { LookView, Status } from '../types.js';

const SERIOUS = new Set<string>(['branch_moved', 'must_fix', 'criterion_not_met', 'decision', 'more_findings', 'tests_failed', 'ci_failed', 'failure_note',
  'deletes_data', 'safeguard', 'high_risk']);

/**
 * The part of the window that a phone's keyboard leaves free. A zoomed page is left as it is, and so is a small
 * difference: in the installed app on an iPhone the visible area can be reported short by the status bar.
 */
function useVisibleArea(): CSSProperties {
  const [area, setArea] = useState<CSSProperties>({});
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    const fit = () => setArea(view.scale > 1.01 || document.documentElement.clientHeight - view.height < 100 ? {} : { height: view.height, transform: `translateY(${view.offsetTop}px)` });
    fit();
    view.addEventListener('resize', fit);
    view.addEventListener('scroll', fit);
    return () => { view.removeEventListener('resize', fit); view.removeEventListener('scroll', fit); };
  }, []);
  return area;
}

function Card({ card, isNew }: { card: LookView['cards'][number]; isNew: boolean }) {
  const serious = SERIOUS.has(card.kind);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => { if (isNew) ref.current?.scrollIntoView?.({ block: 'nearest' }); }, [isNew]);
  return (
    <li ref={ref} className={`af-stk-card${serious ? ' serious' : ''}`}>
      <span className="ic" aria-hidden="true">{serious ? '!' : '?'}</span>
      <div>
        <span className="af-ny-sr">{serious ? 'Serious: ' : 'Check: '}</span>
        <strong>{card.title}</strong>{isNew && <span className="new">New</span>}
        <p>{card.detail}</p>
      </div>
    </li>
  );
}

/**
 * Deciding on an implementation from a phone: every reason to look carefully as a card, worst first,
 * what is fine as one line each, and the decision at the bottom, bound to exactly what is shown.
 */
export function ReviewStack({ taskKey, status, onClose, onFull, onChanged, onHoldSignIn }: {
  taskKey: string; status: Status | undefined; onClose: () => void; onFull: () => void;
  /** A decision was accepted; also called when this screen was left before the answer came. */
  onChanged: () => void;
  /** True while signing in, which loads the page anew, would lose text that the device could not store. */
  onHoldSignIn: (hold: boolean) => void;
}) {
  const { look, fresh, phase, alert, signedOut, changed, draft, stored, open, type, send, reload } = useReviewDecision(taskKey, { onFull, onClose, onChanged });
  const area = useVisibleArea();
  const hold = useRef(onHoldSignIn);
  useEffect(() => { hold.current(!stored); }, [stored]);
  useEffect(() => () => hold.current(false), []);
  const moved = look?.cards.some((c) => c.kind === 'branch_moved') ?? false;
  const form = look?.submission && !(draft.open === 'approve' && moved) ? draft.open : null;
  const approving = form === 'approve';
  const ended = phase === 'ended';
  const sure = phase === 'ready';
  const sha = look?.submission?.headSha?.slice(0, 7);
  const message = ended ? `This task is no longer in review${status && status !== 'in_review' ? ` (${STATUS_LABELS[status]})` : ''}.` : alert;
  const direct = !!look?.submission && look.cards.length === 0; // nothing to look at: Approve comes first
  const full = <button className={!look || direct || phase === 'uncertain' ? 'af-mini' : 'af-btn-primary'} onClick={onFull}>Open in full</button>;

  return (
    <Modal unstyled ariaLabel={`Decide on ${taskKey}`} overlayClassName="af-stk-overlay" className="af-stk" style={area} closeOnBackdropClick={false} onClose={onClose}>
      <header className="af-stk-head">
        <button className="af-x" aria-label="Back" onClick={onClose}>{I.chev({ width: 18, height: 18 })}</button>
        <h2>{taskKey}{look && ` · ${look.title}`}</h2>
        {sha && <span className="af-ny-fact mono">{sha}</span>}
      </header>
      <div className="af-stk-body">
        {!look && phase === 'loading' && <p role="status">Loading. Reading the change can take a few seconds.</p>}
        {look && <>
          <section className="af-stk-ai" aria-label="AI summary of the change">
            {look.changeText ? <>
              <p className="label">{look.changeText.partial ? 'Written by AI, from part of the change, not checked' : 'Written by AI, from this commit, not checked'}</p>
              <dl>
                <div><dt>Before</dt><dd>{look.changeText.before}</dd></div>
                <div><dt>After</dt><dd className="after">{look.changeText.after}</dd></div>
              </dl>
            </> : <p className="empty">No AI text for this commit</p>}
          </section>
          <h3>{look.cards.length ? `Needs a careful look: ${look.cards.length}` : 'Nothing needs a careful look'}</h3>
          <ul aria-label="Needs a careful look">{look.cards.map((c) => <Card key={c.id} card={c} isNew={fresh.has(c.id)} />)}</ul>
          <dl>{look.lines.map((l) => <div key={l.label}><dt>{l.label}</dt><dd>{l.text}</dd></div>)}</dl>
          {look.fileCount > 0 && (
            <details>
              <summary>{look.fileCount} changed {look.fileCount === 1 ? 'file' : 'files'}</summary>
              {look.files.map((f) => <div key={f.path} className="file"><span>{f.path}</span><span>+{f.added} −{f.removed}</span></div>)}
              {look.fileCount > look.files.length && <p>and {look.fileCount - look.files.length} more</p>}
            </details>
          )}
        </>}
      </div>
      <footer className="af-stk-foot">
        {message && <div role="alert" className="af-stk-note">{message}</div>}
        {changed && !ended && phase !== 'sending' && <div role="status" className="af-stk-note">Something changed. <button className="af-mini" onClick={reload}>Show what changed</button></div>}
        {!stored && <div role="status" className="af-stk-note">
          This device cannot store your text. Copy it before you leave.
          {(['changes', 'approve'] as const).map((d) => d !== form && draft[d] && <p key={d} className="text">{draft[d]}</p>)}
        </div>}
        {form && <>
          <label htmlFor="af-stk-text">{approving ? 'Your reason for approving' : 'What should change?'}</label>
          <textarea id="af-stk-text" rows={3} autoFocus maxLength={approving ? 2000 : undefined} readOnly={ended || phase === 'sending'} value={draft[form]} onChange={(e) => type(e.target.value)} />
        </>}
        <div className="af-stk-actions">
          {phase === 'uncertain' && (signedOut && !stored
            ? <button className="af-btn-primary" onClick={() => onHoldSignIn(false)}>Sign in</button>
            : <button className="af-btn-primary" onClick={reload}>Try again</button>)}
          {ended || !look ? full : form ? <>
            <button className="af-btn-primary" disabled={!sure || !draft[form].trim()} onClick={() => void send(form)}>{phase === 'sending' ? 'Sending…' : approving ? 'Approve' : 'Send back'}</button>
            <button className="af-mini" disabled={phase === 'sending'} onClick={() => open(null)}>Cancel</button>
          </> : <>
            {direct && <button className="af-btn-primary" disabled={!sure} onClick={() => void send('approve')}>Approve</button>}
            {full}
            {look.submission && <button className="af-mini" disabled={!sure} onClick={() => open('changes')}>Request changes</button>}
            {look.submission && !direct && !moved && <button className="af-mini" disabled={!sure} onClick={() => open('approve')}>Approve anyway</button>}
          </>}
        </div>
        {look?.submission && !ended && !form && <p>{moved ? 'Approve is not possible: the branch moved.' : `Your decision holds only for ${sha ?? 'this version'}. A newer one is refused.`}</p>}
      </footer>
    </Modal>
  );
}
