import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { Modal } from './Modal.js';
import { I } from '../icons.js';
import { STATUS_LABELS } from '../status.js';
import { GROUP_LABEL, locationOf } from '../reviewText.js';
import { useReviewDecision } from '../useReviewDecision.js';
import type { LookView, Status } from '../types.js';

const SERIOUS = new Set<string>(['branch_moved', 'must_fix', 'criterion_not_met', 'decision', 'more_findings', 'tests_failed', 'ci_failed', 'failure_note',
  'deletes_data', 'safeguard', 'high_risk']);
const REASONS = ['Small remarks, fix later', 'I checked these points', 'Accepted risk'] as const;
const AGREEMENT = new Set(['yes', 'yep', 'ok', 'okay', 'approve', 'approved', 'fine', 'good', 'lgtm', 'ja', 'godkend', 'godkendt']);

export function isAgreementOnly(text: string): boolean {
  const stripped = text.replace(/👍[\u{1F3FB}-\u{1F3FF}\uFE0F]?/gu, ' ');
  const words = stripped.trim().split(/[\s,.!]+/).filter(Boolean);
  return (words.length > 0 || stripped !== text) && words.every((w) => AGREEMENT.has(w.toLowerCase()));
}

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
  const { look, fresh, phase, alert, signedOut, changed, reviewChanged, version, draft, stored, decisions, open, type, toggle, send, reload } = useReviewDecision(taskKey, { onFull, onClose, onChanged });
  const area = useVisibleArea();
  const hold = useRef(onHoldSignIn);
  const [ask, setAsk] = useState(false);
  const askRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { hold.current(!stored); }, [stored]);
  useEffect(() => () => hold.current(false), []);
  const moved = look?.cards.some((c) => c.kind === 'branch_moved') ?? false;
  const form = look?.submission && !(draft.open === 'approve' && moved) ? draft.open : null;
  const approving = form === 'approve';
  const ended = phase === 'ended';
  const sure = phase === 'ready';
  const asking = ask && form === 'changes' && !ended;
  const remarks = look?.reviewBrief?.issues ?? [], hasRemarks = remarks.length > 0, tickCount = Object.keys(decisions).length;
  useEffect(() => { if (asking) { askRef.current?.focus(); askRef.current?.scrollIntoView?.({ block: 'nearest' }); } }, [asking]);
  useEffect(() => { if (form === 'changes' && hasRemarks && !ended) headRef.current?.focus(); }, [form, hasRemarks, ended]);
  const sha = look?.submission?.headSha?.slice(0, 7);
  const message = ended ? `This task is no longer in review${status && status !== 'in_review' ? ` (${STATUS_LABELS[status]})` : ''}.` : alert;
  const direct = !!look?.submission && look.cards.length === 0; // nothing to look at: Approve comes first
  const bar = ended || !look ? 'none' : asking ? 'ask' : form ?? (direct ? 'direct' : 'cards');
  const guard = bar === 'none' ? 'none' : `${bar}:${form ? `${look?.submission?.id ?? ''}:${look?.submission?.headSha ?? ''}:${look?.cards.map((c) => c.id).join(',') ?? ''}:${version ?? ''}` : ''}`;
  const prevBar = useRef(guard);
  const settleUntil = useRef(0);
  useLayoutEffect(() => {
    if (prevBar.current !== guard) {
      if (guard !== 'none' && (prevBar.current !== 'none' || form !== null)) settleUntil.current = performance.now() + 500;
      prevBar.current = guard;
    }
  }, [guard, form]);
  const settle = (e: MouseEvent) => {
    if (performance.now() < settleUntil.current && (e.target as Element).closest('.af-stk-reasons button, button[data-decide], .af-stk-remarks .pick, .af-stk-remarks input')) { e.preventDefault(); e.stopPropagation(); }
  };
  const switchForm = (next: 'approve' | 'changes' | null) => { setAsk(false); open(next); };
  const curApprove = draft.approve.trim();
  const pickable = !ended && phase !== 'sending' && (!curApprove || REASONS.includes(curApprove as (typeof REASONS)[number]));
  const canSend = approving ? !!curApprove : !(reviewChanged && tickCount > 0) && (tickCount > 0 || !!draft.changes.trim());
  const ic = (which: 'approve' | 'changes', size = 16) => (which === 'approve' ? I.check : I.reply)({ width: size, height: size, 'aria-hidden': true });
  const full = <button key="full" className="af-mini" onClick={onFull}>Open in full</button>;
  const retry = signedOut && !stored ? <button key="sign-in" className="af-btn-primary" onClick={() => onHoldSignIn(false)}>Sign in</button> : <button key="try-again" className="af-btn-primary" onClick={reload}>Try again</button>;
  const submit = () => { if (form === 'changes' && isAgreementOnly(draft.changes)) setAsk(true); else if (form) void send(form); };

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
      <footer className="af-stk-foot" onClickCapture={settle}>
        {message && <div role="alert" className="af-stk-note">{message}</div>}
        {changed && !ended && phase !== 'sending' && <div role="status" className="af-stk-note">{reviewChanged && hasRemarks ? 'These remarks are of an older review.' : 'Something changed.'} <button className="af-mini" onClick={reload}>Show what changed</button></div>}
        {!stored && <div role="status" className="af-stk-note">
          This device cannot store your text. Copy it before you leave.
          {(['changes', 'approve'] as const).map((d) => d !== form && draft[d] && <p key={d} className="text">{draft[d]}</p>)}
        </div>}
        <div className="af-stk-live" aria-live="polite" aria-atomic="true">
          {form && !ended && <h3 ref={headRef} tabIndex={-1} className={`af-stk-mode ${form}`}><span className="sign" aria-hidden="true">{ic(form, 14)}</span>{approving ? 'You are approving' : 'You are sending it back to the agent'}</h3>}
        </div>
        {approving && !ended && (
          <div className="af-stk-reasons" role="group" aria-label="Ready-made reasons">
            {REASONS.map((r) => <button key={r} type="button" aria-pressed={curApprove === r} disabled={!pickable} onClick={() => { if (pickable) type(r); }}>{r}</button>)}
          </div>
        )}
        {form === 'changes' && !ended && hasRemarks && <>
          <p className="af-stk-rhead">Review remarks to send along ({tickCount} of {remarks.length})</p>
          <ul className="af-stk-remarks" aria-label="Review remarks">
            {remarks.map((r) => {
              const on = !!decisions[r.id], meta = [...(r.criteria ?? []), locationOf(r)].filter(Boolean).join(' · ');
              return (
                <li key={r.id} className={`af-stk-remark ${r.group}${on ? ' on' : ''}`}>
                  <label className="pick"><input type="checkbox" aria-label={r.title} checked={on} disabled={phase === 'sending'} onChange={() => { setAsk(false); settleUntil.current = 0; toggle(r.id); }} /></label>
                  <details>
                    <summary><span className="rm-hd"><span className={`af-rv-badge ${r.group}`}>{GROUP_LABEL[r.group]}</span><span className="rm-title">{r.title}</span></span></summary>
                    <div className="more">{meta && <span className="meta mono">{meta}</span>}{r.problem && <p>{r.problem}</p>}{r.fix && <p><strong>Fix:</strong> {r.fix}</p>}{!meta && !r.problem && !r.fix && <p>No further detail.</p>}</div>
                  </details>
                </li>
              );
            })}
          </ul>
        </>}
        {form && <>
          <label htmlFor="af-stk-text">{approving ? 'Your reason for approving' : hasRemarks ? 'What should change? (optional)' : 'What should change?'}</label>
          <textarea key={form} id="af-stk-text" rows={2} autoFocus={!approving && !hasRemarks} maxLength={approving ? 2000 : undefined} readOnly={ended || phase === 'sending'} value={draft[form]} onChange={(e) => { setAsk(false); settleUntil.current = 0; type(e.target.value); }} />
        </>}
        {asking ? (
          <div ref={askRef} tabIndex={-1} role="alert" className="af-stk-ask">
            <p>Did you mean to approve?</p>
            <div className="af-stk-actions">
              {phase === 'uncertain' && retry}
              {!moved && <button key="go-approve" data-decide="" className="af-mini af-stk-go-approve" onClick={() => switchForm(direct ? null : 'approve')}>{ic('approve')}Go to approve</button>}
              <button key="send-back-anyway" data-decide="" className="af-mini af-stk-send-changes" disabled={!sure || !canSend} onClick={() => { setAsk(false); void send('changes'); }}>{ic('changes')}Send back anyway</button>
              <button key="ask-cancel" className="af-mini" onClick={() => setAsk(false)}>Cancel</button>
            </div>
          </div>
        ) : (
          <div className="af-stk-actions">
            {phase === 'uncertain' && retry}
            {ended || !look ? full : form ? <>
              <button key={`send-${form}`} data-decide="" className={`af-mini ${approving ? 'af-stk-send-approve' : 'af-stk-send-changes'}`} disabled={!sure || !canSend} onClick={submit}>{phase === 'sending' ? 'Sending…' : <>{ic(form)}{approving ? 'Approve' : 'Send back'}</>}</button>
              <button key="form-cancel" className="af-mini" disabled={phase === 'sending'} onClick={() => switchForm(null)}>Cancel</button>
            </> : direct ? <>
              <button key="direct-approve" data-decide="" className="af-btn-primary" disabled={!sure} onClick={() => void send('approve')}>Approve</button>
              {full}
              <button key="direct-changes" data-decide="" className="af-mini" disabled={!sure} onClick={() => switchForm('changes')}>Request changes</button>
            </> : <>
              {look.submission && !moved && <button key="approve-anyway" data-decide="" className="af-mini af-stk-go-approve" disabled={!sure} onClick={() => switchForm('approve')}>{ic('approve')}Approve anyway</button>}
              {look.submission && <button key="request-changes" data-decide="" className="af-mini af-stk-go-changes" disabled={!sure} onClick={() => switchForm('changes')}>{ic('changes')}Request changes</button>}
              {full}
            </>}
          </div>
        )}
        {look?.submission && !ended && !form && <p>{moved ? 'Approve is not possible: the branch moved.' : `Your decision holds only for ${sha ?? 'this version'}. A newer one is refused.`}</p>}
      </footer>
    </Modal>
  );
}
