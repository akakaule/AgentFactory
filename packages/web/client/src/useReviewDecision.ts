import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { useEventStream } from './useEventStream.js';
import { errorMessage } from './useQuery.js';
import type { LookView } from './types.js';
import { composeReviewFeedback, defaultDecisions, type ReviewDecisions } from './composeReviewFeedback.js';

export type Decision = 'approve' | 'changes';
/** What was typed for each decision, which form is open, and remark ticks for one review version. */
type Draft = { open: Decision | null; ticks?: { version: string; ids: string[] } | undefined } & Record<Decision, string>;

const storageKey = (taskKey: string) => `af_decision:${taskKey}`;
function readDraft(taskKey: string): Draft {
  const none: Draft = { open: null, approve: '', changes: '' };
  try { return { ...none, ...(JSON.parse(localStorage.getItem(storageKey(taskKey)) ?? '{}') as Partial<Draft>) }; } catch { return none; }
}
/** False when the device could not store it. */
function storeDraft(taskKey: string, draft: Draft): boolean {
  try {
    if (draft.approve || draft.changes || draft.ticks) localStorage.setItem(storageKey(taskKey), JSON.stringify(draft)); else localStorage.removeItem(storageKey(taskKey));
    return true;
  } catch { return !draft.approve && !draft.changes; }
}
const reviewVersion = (l: LookView | null) => l?.submission && l.reviewBrief?.issues.length ? JSON.stringify([l.submission.id, l.submission.headSha, l.reviewBrief.headSha, l.reviewBrief.reviewers, l.reviewBrief.issues]) : null;

/** The open screens of this page: an answer may come after a task's screen was left and opened again. */
const onAccepted = new Set<(taskKey: string, decision: Decision, text: string, ticks: Draft['ticks']) => void>();

/**
 * loading: the shown cards are being replaced. ready: they are certain, the only phase that can send.
 * uncertain: the present state could not be loaded. ended: the task is no longer in review.
 */
type Phase = 'loading' | 'ready' | 'sending' | 'uncertain' | 'ended';
/** Why the last decision did not go through: what happened, and what to do once the present state is shown. */
type Why = readonly [fact: string, next: string];

const WHY: Record<string, Why> = {
  cards_changed: ['The facts changed. Nothing was decided.', 'Look at what is new, then press again.'],
  newer_submission: ['A newer version was handed in. Nothing was decided.', 'It is shown now: check whether your text still fits.'],
  branch_moved: ['The branch moved after this version was handed in. Nothing was decided.', 'It cannot be approved and a reload does not help: request changes, so that the present state is handed in.'],
};
const NO_ANSWER: Why = ['No answer came, so it is not known whether your decision arrived.', 'It has not changed the task so far. Wait a moment before you send again.'];
const facts = (l: LookView) => JSON.stringify([l.submission, l.cards.map((c) => c.id), l.reviewBrief ?? null]);

/**
 * One decision on what the board says about a task (GET look), for exactly what is shown. While a form is
 * open the shown state is replaced only when the person asks for it or a decision was refused. Nothing is
 * sent twice by itself, and typed text goes away only when that text was sent and accepted.
 */
export function useReviewDecision(taskKey: string, on: { onFull: () => void; onClose: () => void; onChanged: () => void }) {
  const [look, setLook] = useState<LookView | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [phase, setPhase] = useState<Phase>('loading');
  const [why, setWhy] = useState<Why | null>(null);
  const [failure, setFailure] = useState('');
  const [signedOut, setSignedOut] = useState(false);
  const [lost, setLost] = useState(false); // no answer came, and no reading since has shown what became of it
  const [changed, setChanged] = useState(false);
  const [reviewChanged, setReviewChanged] = useState(false);
  const [ticksReset, setTicksReset] = useState(false);
  const [draft, setDraft] = useState(() => readDraft(taskKey));
  const [stored, setStored] = useState(true);
  const shown = useRef<LookView | null>(null);
  const replace = useRef(true); // the next reading may replace what is shown under an open form; one reading, also a failed one
  const draftRef = useRef(draft); draftRef.current = draft;
  const form = useRef(draft.open);
  const sending = useRef(false);
  const alive = useRef(false);
  const generation = useRef(0);
  const events = useRef(on);
  events.current = on;

  const write = useCallback((next: Draft) => { form.current = next.open; setDraft(next); setStored(storeDraft(taskKey, next)); }, [taskKey]);
  const load = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const next = await api.getLook(taskKey);
      if (mine !== generation.current) return;
      const before = shown.current;
      const hold = before && form.current && !replace.current;
      replace.current = false;
      setPhase('ready'); setSignedOut(false); setLost(false);
      if (hold) {
        const same = !!before.submission && before.submission.id === next.submission?.id && before.submission.headSha === next.submission?.headSha;
        if (same && before.changeText && !next.changeText) { shown.current = { ...before, changeText: null }; setLook(shown.current); }
        setChanged(facts(next) !== facts(before));
        setReviewChanged(reviewVersion(next) !== reviewVersion(before));
        return;
      }
      const prevVer = reviewVersion(before), nextVer = reviewVersion(next), staleTicks = !!draftRef.current.ticks && draftRef.current.ticks.version !== nextVer;
      if (form.current === 'changes' && ((prevVer && prevVer !== nextVer) || staleTicks)) { setTicksReset(true); if (staleTicks) write({ ...draftRef.current, ticks: undefined }); }
      shown.current = next;
      setLook(next); setChanged(false); setReviewChanged(false);
      setFresh(new Set(before ? next.cards.filter((c) => !before.cards.some((b) => b.id === c.id)).map((c) => c.id) : []));
    } catch (err) {
      if (mine !== generation.current) return;
      replace.current = false;
      const { status, code } = err as { status?: number; code?: string };
      const gone = code === 'not_in_review' || status === 404;
      if (gone && !shown.current) { events.current.onFull(); return; } // not a task for this screen
      setSignedOut(status === 401); setFailure(errorMessage(err, 'Unknown error')); setPhase(gone ? 'ended' : 'uncertain');
    }
  }, [taskKey, write]);
  const reload = useCallback(() => { if (sending.current) return; replace.current = true; setPhase('loading'); void load(); }, [load]);
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; generation.current++; }; }, [load]);
  useEffect(() => {
    const forget = (key: string, decision: Decision, text: string, ticks: Draft['ticks']) => { if (key === taskKey) setDraft((d) => ({ ...d, ...(d[decision].trim() === text ? { [decision]: '' } : {}), ...(decision === 'changes' && JSON.stringify(d.ticks) === JSON.stringify(ticks) ? { ticks: undefined } : {}) })); };
    onAccepted.add(forget);
    return () => { onAccepted.delete(forget); };
  }, [taskKey]);
  useEventStream(() => { if (!sending.current) void load(); });

  const version = reviewVersion(look), brief = look?.reviewBrief ?? null;
  const decisions: ReviewDecisions = !brief ? {} : version && draft.ticks?.version === version && Array.isArray(draft.ticks.ids)
    ? Object.fromEntries(brief.issues.filter((i) => draft.ticks!.ids.includes(i.id)).map((i) => [i.id, i.group === 'must' ? 'must' : 'should']))
    : defaultDecisions(brief);

  const send = async (decision: Decision) => {
    if (!look?.submission || phase !== 'ready' || sending.current || (decision === 'changes' && reviewChanged && Object.keys(decisions).length > 0)) return;
    const raw = draft.open === decision ? draft[decision].trim() : ''; // only what the open form shows
    const text = decision === 'changes' && draft.open === 'changes' ? composeReviewFeedback(brief, decisions, raw) : raw;
    const sentTicks = decision === 'changes' && draft.open === 'changes' ? draft.ticks : undefined;
    const revision = { submissionId: look.submission.id, headSha: look.submission.headSha, cards: look.cards.map((c) => c.id) };
    sending.current = true; generation.current++;
    setPhase('sending'); setWhy(null); setTicksReset(false);
    try {
      await (decision === 'approve' ? api.approve(taskKey, text || undefined, revision) : api.requestChanges(taskKey, text, revision));
      const kept = readDraft(taskKey); // may be newer than what was sent, when this screen was left and opened again
      const sameText = kept[decision].trim() === raw, sameTicks = decision === 'changes' && JSON.stringify(kept.ticks) === JSON.stringify(sentTicks);
      if (sameText || (sentTicks && sameTicks)) storeDraft(taskKey, { ...kept, ...(sameText && (decision !== 'changes' || sameTicks) ? { open: null } : {}), ...(sameText ? { [decision]: '' } : {}), ...(sameTicks ? { ticks: undefined } : {}) });
      onAccepted.forEach((forget) => forget(taskKey, decision, raw, sentTicks));
      if (alive.current) events.current.onClose();
      events.current.onChanged();
    } catch (err) {
      if (!alive.current) return;
      sending.current = false;
      const { status, code } = err as { status?: number; code?: string };
      if (status === 401) { setSignedOut(true); setPhase('uncertain'); return; }
      if (code === 'not_in_review') { setPhase('ended'); return; }
      setLost(status === undefined);
      setWhy(status === undefined ? NO_ANSWER : (code && WHY[code]) || [errorMessage(err, 'Could not send.'), '']);
      reload();
    } finally { sending.current = false; }
  };

  const typed = draft.approve !== '' || draft.changes !== '';
  const resetNote = ticksReset && phase === 'ready' && !changed ? 'A newer review or version arrived: previous remark ticks were reset, and your typed text stays.' : null;
  const alert = phase === 'ended' || phase === 'sending' ? null
    : signedOut ? `Your sign-in has ended. ${lost ? 'It is not known whether your decision arrived.' : 'Nothing was decided.'}${!typed ? '' : stored ? ` Your text is kept${lost ? '.' : ': sign in and send it again.'}` : ' Your text could not be stored on this device: copy it before you sign in.'}`
    : phase === 'uncertain' ? `${why?.[0] ?? ''} The present state could not be loaded (${failure}).${look ? ' What you see may be old.' : ''}`.trim()
    : [why && (phase === 'loading' || changed ? why[0] : why.join(' ').trim()), resetNote].filter(Boolean).join(' ') || null;
  const open = (next: Decision | null) => { setWhy(null); setTicksReset(false); write({ ...draft, open: next }); if (!next && changed) reload(); };
  const toggle = (id: string) => { if (draft.open === 'changes' && !sending.current && version) { setTicksReset(false); const ids = Object.keys(decisions); write({ ...draft, ticks: { version, ids: decisions[id] ? ids.filter((x) => x !== id) : [...ids, id] } }); } };
  return { look, fresh, phase, alert, signedOut, changed, reviewChanged, version, draft, stored, decisions, open, type: (text: string) => { if (draft.open && !sending.current) write({ ...draft, [draft.open]: text }); }, toggle, send, reload };
}
