import { useEffect, useRef, useState } from 'react';
import { NO_ANSWER_YET, useLiveAgents } from '../useLiveAgents.js';
import { AssemblyLine, useStations, type OpenTask } from '../components/AssemblyLine.js';
import { mayTakeFocus } from '../components/Modal.js';
import { SupervisorStrip } from '../components/SupervisorStrip.js';
import { api } from '../api.js';
import { STAGE_LABELS, STAGE_COLORS } from '../status.js';
import { timeAgo } from '../time.js';
import { elapsed, fmtTokens, sessionId, ALIVE_MS } from '../liveFormat.js';
import { I } from '../icons.js';
import type { AgentSessionView } from '../types.js';

const MODE_KEY = 'af_live_mode';

/** A note being written, and what became of sending it. */
interface Draft { key: string; text: string; sending: boolean; error: string | null }
/** A confirmed reassign, and what became of it. One that succeeded stays "sending" until its agent is gone. */
type Reassign = Omit<Draft, 'text'>;

/** Only a 4xx answer is the server's no. When the answer is lost, late or a 5xx, it may have done it. The
 *  error's own text is left out then: it can advise to reload the page, which loses every note. */
function outcome(e: unknown, refused: string, unknown: string): string {
  const { status = 0, message } = e as { status?: number; message?: string };
  return status >= 400 && status < 500 ? `${refused} (${message})` : unknown;
}

/** The entries with one of them set, or taken out when there is no value; the others as they are. */
function withEntry<T>(id: string, value: T | null) {
  return ({ [id]: _, ...others }: Record<string, T>) => value ? { ...others, [id]: value } : others;
}

/** The board takes a reassign only for a claim it can match to the session; an older board names none. */
const canReassign = (a: AgentSessionView) => a.agentSessionId != null && a.status === 'in_progress';

function initialAssembly() {
  try { return localStorage.getItem(MODE_KEY) === 'assembly'; } catch { return false; }
}

/** Fleet overview of every currently-running agent. Polls /api/agents; ticks elapsed each second.
 *  Each row can leave the agent a steering note (delivered to the next claimant) or reassign the
 *  task — release the claim back to the queue so a fresh agent picks it up (useful when stalled). */
export function LiveView({ onOpen }: { onOpen: (key: string) => void }) {
  const agents = useLiveAgents();
  const [assembly, setAssembly] = useState(initialAssembly);
  const [now, setNow] = useState(() => Date.now());
  const stations = useStations(agents);
  // Everything a person does to an agent is kept per session, never per task: the task's next agent
  // must not inherit a draft, an armed button or an error.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const focusDraft = useRef<string | null>(null);
  const inDraft = useRef<string | null>(null);
  const [reassigns, setReassigns] = useState<Record<string, Reassign>>({});
  const [confirmReassign, setConfirmReassign] = useState<string | null>(null);
  const live = new Set(agents.map(sessionId));
  if (confirmReassign && !agents.some((a) => sessionId(a) === confirmReassign && canReassign(a))) setConfirmReassign(null);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const switchMode = (enabled: boolean) => {
    setAssembly(enabled);
    setConfirmReassign(null);
    try { localStorage.setItem(MODE_KEY, enabled ? 'assembly' : 'list'); } catch { /* private browsing */ }
  };

  const setReassign = (session: string, state: Reassign | null) => setReassigns(withEntry(session, state));
  // Reassign abandons the current worker, so it's two-click armed to avoid killing a healthy run.
  // The request names the session that was clicked: the board refuses it when another worker has the task.
  const reassign = ({ key, agentSessionId }: AgentSessionView, session: string) => {
    if (confirmReassign !== session) { setConfirmReassign(session); return; }
    setConfirmReassign(null);
    setReassign(session, { key, sending: true, error: null });
    api.reassign(key, agentSessionId).catch((e: unknown) => setReassign(session, {
      key, sending: false,
      error: outcome(e, 'The server refused the reassign', 'Could not confirm the reassign. Check the task before reassigning it again.'),
    }));
  };
  const setDraft = (session: string, draft: Draft | null) => setDrafts(withEntry(session, draft));
  const toggleNote = (key: string, session: string) => {
    const draft = drafts[session];
    focusDraft.current = session;
    if (!draft) setDraft(session, { key, text: '', sending: false, error: null });
    // Only Cancel throws a text away. The copy renders the field again, and it takes the focus.
    else setDraft(session, draft.text.trim() ? { ...draft } : null);
  };
  for (const [session, d] of Object.entries(drafts)) {
    if (!live.has(session) && !d.sending && !d.text.trim()) setDraft(session, null);
  }
  for (const [session, r] of Object.entries(reassigns)) if (!live.has(session) && r.sending) setReassign(session, null);
  // A note that closes takes the focused control along: give the focus to its Note button.
  useEffect(() => {
    const session = inDraft.current;
    if (!session || (drafts[session] && live.has(session))) return;
    inDraft.current = null;
    const note = document.getElementById('af-note-' + session);
    if (note && mayTakeFocus(note)) note.focus();
  }, [drafts, agents]);
  const sendNote = async (session: string, draft: Draft) => {
    const body = draft.text.trim();
    if (!body || draft.sending) return;
    setDraft(session, { ...draft, sending: true, error: null });
    try {
      await api.addComment(draft.key, body);
      setDraft(session, null);
    } catch (e) {
      setDraft(session, {
        ...draft, error: outcome(e, 'The server refused this note', "Could not confirm that the note was sent. Check the task's activity before sending it again."),
      });
    }
  };

  const renderActions = (a: AgentSessionView) => {
    const session = sessionId(a);
    const draft = drafts[session];
    const confirming = confirmReassign === session;
    return (
      <>
        {reassigns[session]?.error && <div className="af-err" role="alert">{reassigns[session].error}</div>}
        <div className="af-live-actions">
          <button
            className="af-mini"
            id={'af-note-' + session}
            aria-label={`Note for ${a.key}`}
            onClick={() => toggleNote(a.key, session)}
            disabled={draft?.sending}
            title="Leave a steering note — delivered to the next agent that claims this task."
          >
            Note
          </button>
          <button
            className={'af-mini' + (confirming ? ' armed' : '')}
            aria-label={`${confirming ? 'Confirm reassign?' : 'Reassign'} ${a.key}`}
            onClick={() => reassign(a, session)}
            disabled={!canReassign(a) || reassigns[session]?.sending}
            title="Release the claim back to the queue so a fresh agent picks it up. History is preserved."
          >
            {confirming ? 'Confirm reassign?' : 'Reassign'}
          </button>
        </div>
        {draft && (
          <div className="af-live-note" onFocus={() => { inDraft.current = session; }}
            onBlur={(e) => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) inDraft.current = null; }}>
            <textarea
              // Focus only when Note was pressed: a switch of mode builds the field anew.
              ref={(el) => { if (el && focusDraft.current === session) { focusDraft.current = null; el.focus(); } }}
              aria-label={`Note text for ${a.key}`}
              value={draft.text}
              onChange={(e) => setDraft(session, { ...draft, text: e.target.value, error: null })}
              placeholder="Note for the next agent to claim this task…"
              rows={2}
              disabled={draft.sending}
            />
            {draft.error && <div className="af-err" role="alert">{draft.error}</div>}
            <div className="af-live-note-actions">
              <button className="af-mini" aria-label={`Cancel note for ${a.key}`} onClick={() => setDraft(session, null)} disabled={draft.sending}>Cancel</button>
              <button className="af-mini go" aria-label={`Send note for ${a.key}`} onClick={() => void sendNote(session, draft)} disabled={!draft.text.trim() || draft.sending}>
                {draft.sending ? 'Sending…' : 'Send note'}
              </button>
            </div>
          </div>
        )}
      </>
    );
  };

  // What is left to say about agents that are gone. Only the server's last answer, or that there was
  // none: an earlier send may have been saved, so never what became of the note or the task.
  // The task opens over this view: going to another view to look at it would drop the note.
  const notice = (open: OpenTask, id: string, key: string, what: string, message: string, dismiss: () => void) => (
    <div className="af-err af-live-notice" role="alert" key={id}>
      <span id={'af-notice-' + id}>{message}</span>
      <button className="af-mini" id={'af-notice-open-' + id} aria-label={'Open task ' + key} aria-describedby={'af-notice-' + id} onClick={() => open(key, 'af-notice-open-' + id)}>Open task</button>
      <button className="af-mini" aria-label={'Dismiss ' + what} aria-describedby={'af-notice-' + id} onClick={dismiss}>Dismiss</button>
    </div>
  );
  const notices = (open: OpenTask) => <>
    {Object.entries(reassigns).filter(([session]) => !live.has(session)).map(([session, { key, error }]) =>
      notice(open, session, key, `reassign error for ${key}`, `${key} · ${error}`, () => setReassign(session, null)))}
    {Object.entries(drafts).filter(([session, d]) => !live.has(session) && !d.sending).map(([session, d]) =>
      notice(open, 'note/' + session, d.key, `note for ${d.key}`, `${d.key} · ${d.error ?? 'Draft from an ended session.'}\n${d.text}`, () => setDraft(session, null)))}
  </>;

  const answered = agents !== NO_ANSWER_YET;
  const active = agents.filter(a => now - Date.parse(a.heartbeatAt) < ALIVE_MS).length;
  return (
    <div className={'af-live' + (assembly ? ' assembly' : '')}>
      <div className="af-live-toolbar">
        <h2>Live agents {answered && <span>{active} active{active < agents.length && ` · ${agents.length - active} quiet`}</span>}</h2>
        <div className="af-live-modes" role="group" aria-label="Live view">
          <button aria-pressed={!assembly} onClick={() => switchMode(false)}>{I.list({})}List</button>
          <button aria-pressed={assembly} onClick={() => switchMode(true)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 21V4h4l1 9 6-4v4l7-4v12H3zm5-4h1m4 0h1m3 0h1"/>
            </svg>
            Assembly line
          </button>
        </div>
      </div>
      <SupervisorStrip />
      {!assembly && notices(onOpen)}
      {assembly && answered && (
        <AssemblyLine stations={stations} now={now} onOpen={onOpen} renderActions={renderActions} notices={notices} />
      )}
      {!answered ? <div className="af-live-empty">Loading agents…</div> : agents.length === 0 ? (
        <div className="af-live-empty">
          <div className="ico">{I.bot({})}</div>
          <h2>No agents running</h2>
          <p>Queue a task and start the dispatcher — running agents show up here live, with their current step.</p>
        </div>
      ) : !assembly && (
      <div className="af-live-inner">
        {agents.map((a) => {
          const alive = now - new Date(a.heartbeatAt).getTime() < ALIVE_MS;
          return (
            <div key={a.key} className="af-live-row">
              <button className="af-live-open" onClick={() => onOpen(a.key)}>
                <span className={'af-live-dot' + (alive ? ' alive' : '')} title={alive ? 'alive' : 'quiet'}></span>
                <div className="af-live-main">
                  <div className="af-live-top">
                    <span className="af-key">{a.key}</span>
                    <span className="af-wsbadge">{a.workspace}</span>
                    {a.host && <span className="af-wsbadge af-hostbadge" title={`Runs on ${a.host}`}>{a.host}</span>}
                    <span
                      className="af-pill"
                      style={{ color: STAGE_COLORS[a.stage], background: `color-mix(in srgb, ${STAGE_COLORS[a.stage]} 16%, transparent)` }}
                    >
                      <span className="d" style={{ background: STAGE_COLORS[a.stage] }}></span>{STAGE_LABELS[a.stage]}
                    </span>
                  </div>
                  <div className="af-live-title">{a.title}</div>
                  <div className="af-live-phase">
                    {a.phase ? a.phase : 'working…'}
                    {a.phase && a.phaseAt && <span className="ago"> · {timeAgo(a.phaseAt)}</span>}
                  </div>
                </div>
                <div className="af-live-meta">
                  <span className="el">{elapsed(a.startedAt, now)}</span>
                  <span className="seen">{alive ? 'live' : `seen ${timeAgo(a.heartbeatAt)}`}</span>
                  {(a.tokensIn != null || a.tokensOut != null) && (
                    <span className="tok">{fmtTokens(a.tokensIn)}↓ {fmtTokens(a.tokensOut)}↑</span>
                  )}
                </div>
              </button>
              {renderActions(a)}
            </div>
          );
        })}
      </div>
      )}
    </div>
  );
}
