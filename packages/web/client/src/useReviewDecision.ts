import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { useEventStream } from './useEventStream.js';
import { errorMessage } from './useQuery.js';
import type { LookView } from './types.js';

export type Decision = 'approve' | 'changes';
/** What was typed and which form is open. On the device, because signing in again loads the page anew. */
interface Draft { open: Decision | null; text: string }

const storageKey = (taskKey: string) => `af_decision:${taskKey}`;
function readDraft(taskKey: string): Draft {
  try { return { open: null, text: '', ...(JSON.parse(localStorage.getItem(storageKey(taskKey)) ?? '{}') as Partial<Draft>) }; } catch { return { open: null, text: '' }; }
}
function keepDraft(taskKey: string, draft: Draft | null): void {
  try { if (draft?.text) localStorage.setItem(storageKey(taskKey), JSON.stringify(draft)); else localStorage.removeItem(storageKey(taskKey)); } catch { /* private mode */ }
}

const NOTICE: Record<string, string> = {
  cards_changed: 'The facts changed. Nothing was decided. Look at what is new, then press again.',
  newer_submission: 'A newer version was handed in; this is it. Nothing was decided. Check whether your text still fits.',
  branch_moved: 'The branch moved after this version was handed in, so it cannot be approved and a reload does not help. Request changes, so that the present state is handed in.',
};

/**
 * One decision on what the board says about a task (GET look): loads it, sends the decision for
 * exactly what is shown, and turns every refusal into something to go on with. Nothing is sent twice
 * by itself, and typed text goes away only with a decision that was accepted.
 */
export function useReviewDecision(taskKey: string, { onFull, onDecided }: { onFull: () => void; onDecided: () => void }) {
  const [look, setLook] = useState<LookView | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);     // no longer in review
  const [changed, setChanged] = useState(false); // newer facts wait until the person asks for them
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(() => readDraft(taskKey));
  const shown = useRef<LookView | null>(null);
  const sending = useRef(false);
  const generation = useRef(0);
  const leave = useRef(onFull);
  leave.current = onFull;

  const load = useCallback(async (hold = false) => {
    const mine = ++generation.current;
    try {
      const next = await api.getLook(taskKey);
      if (mine !== generation.current) return;
      const before = shown.current;
      const news = before ? next.cards.filter((c) => !before.cards.some((b) => b.id === c.id)).map((c) => c.id) : [];
      if (hold && before) {
        setChanged(news.length > 0 || next.cards.length !== before.cards.length || next.submission?.id !== before.submission?.id);
        return;
      }
      shown.current = next;
      setLook(next); setFresh(new Set(news)); setChanged(false);
      if (!before) setNotice(null);
    } catch (err) {
      if (mine !== generation.current) return;
      const { status, code } = err as { status?: number; code?: string };
      if (code !== 'not_in_review' && status !== 404) { if (!hold) setNotice(errorMessage(err, 'Could not load.')); }
      else if (shown.current) setEnded(true);
      else leave.current(); // not a task for this screen
    }
  }, [taskKey]);
  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);
  useEventStream(() => { if (!sending.current) void load(draft.open !== null); });

  const write = (next: Draft) => { setDraft(next); keepDraft(taskKey, next); };
  const send = async (decision: Decision) => {
    const text = draft.open === decision ? draft.text.trim() : ''; // only what the open form shows
    if (!look?.submission || sending.current) return;
    const revision = { submissionId: look.submission.id, headSha: look.submission.headSha, cards: look.cards.map((c) => c.id) };
    sending.current = true; generation.current++;
    setBusy(true); setNotice(null);
    try {
      await (decision === 'approve' ? api.approve(taskKey, text || undefined, revision) : api.requestChanges(taskKey, text, revision));
      keepDraft(taskKey, null);
      onDecided();
    } catch (err) {
      const { status, code } = err as { status?: number; code?: string };
      if (code === 'not_in_review') setEnded(true);
      else {
        const unknown = status === undefined;
        if (unknown || (code && NOTICE[code])) await load();
        setNotice(unknown ? 'No answer came, so it is not known whether your decision arrived. Your text is kept. Wait a moment before you send again.'
          : status === 401 ? 'Your sign-in has ended. Nothing was decided. Your text is kept: sign in and send it again.'
          : (code && NOTICE[code]) || errorMessage(err, 'Could not send.'));
      }
    } finally { sending.current = false; setBusy(false); }
  };
  return { look, fresh, notice, ended, changed, busy, draft, write, send, reload: () => void load() };
}
