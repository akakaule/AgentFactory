import { useEffect, useState } from 'react';
import { useLiveAgents } from '../useLiveAgents.js';
import { SupervisorStrip } from '../components/SupervisorStrip.js';
import { api } from '../api.js';
import { STAGE_LABELS, STAGE_COLORS } from '../status.js';
import { timeAgo } from '../time.js';
import { elapsed, fmtTokens, ALIVE_MS } from '../liveFormat.js';
import { I } from '../icons.js';

/** Fleet overview of every currently-running agent. Polls /api/agents; ticks elapsed each second.
 *  Each row can leave the agent a steering note (delivered to the next claimant) or reassign the
 *  task — release the claim back to the queue so a fresh agent picks it up (useful when stalled). */
export function LiveView({ onOpen }: { onOpen: (key: string) => void }) {
  const agents = useLiveAgents();
  const [now, setNow] = useState(() => Date.now());
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [noteText, setNoteText] = useState('');
  const [noteError, setNoteError] = useState<string | null>(null);
  const [sendingNote, setSendingNote] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmReassign, setConfirmReassign] = useState<number | null>(null); // the armed session
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Reassign abandons the current worker, so it's two-click armed to avoid killing a healthy run.
  // Armed for the session, not the task: the task's next worker needs two clicks of its own.
  const reassign = (key: string, session: number) => {
    if (confirmReassign !== session) { setConfirmReassign(session); return; }
    setConfirmReassign(null);
    setActionError(null);
    api.reassign(key, session).catch((e: unknown) => {
      setActionError(e instanceof Error && e.message ? e.message : 'Could not reassign task.');
    });
  };
  const sendNote = async (key: string) => {
    const body = noteText.trim();
    if (!body || sendingNote) return;
    setSendingNote(true);
    setNoteError(null);
    try {
      await api.addComment(key, body);
      setNoteFor(null);
      setNoteText('');
    } catch (e) {
      setNoteError(e instanceof Error && e.message ? e.message : 'Could not send note.');
    } finally {
      setSendingNote(false);
    }
  };

  return (
    <div className="af-live">
      <SupervisorStrip />
      {actionError && <div className="af-err" role="alert" style={{ margin: '0 0 10px' }}>{actionError}</div>}
      {agents.length === 0 ? (
        <div className="af-live-empty">
          <div className="ico">{I.bot({})}</div>
          <h2>No agents running</h2>
          <p>Queue a task and start the dispatcher — running agents show up here live, with their current step.</p>
        </div>
      ) : (
      <div className="af-live-inner">
        {agents.map((a) => {
          const alive = now - new Date(a.heartbeatAt).getTime() < ALIVE_MS;
          const canReassign = a.agentSessionId != null && a.status === 'in_progress'; // an older board sends no id
          const armed = canReassign && confirmReassign === a.agentSessionId;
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
              <div className="af-live-actions">
                <button
                  className="af-mini"
                  onClick={() => { setNoteFor(noteFor === a.key ? null : a.key); setNoteText(''); setNoteError(null); }}
                  title="Leave a steering note — delivered to the next agent that claims this task."
                >
                  Note
                </button>
                <button
                  className={'af-mini' + (armed ? ' armed' : '')}
                  onClick={() => reassign(a.key, a.agentSessionId)}
                  disabled={!canReassign}
                  title="Release the claim back to the queue so a fresh agent picks it up. History is preserved."
                >
                  {armed ? 'Confirm reassign?' : 'Reassign'}
                </button>
              </div>
              {noteFor === a.key && (
                <div className="af-live-note">
                  <textarea
                    value={noteText}
                    onChange={(e) => { setNoteText(e.target.value); if (noteError) setNoteError(null); }}
                    placeholder="Note for the next agent to claim this task…"
                    rows={2}
                    disabled={sendingNote}
                    autoFocus
                  />
                  {noteError && <div className="af-err" role="alert">{noteError}</div>}
                  <div className="af-live-note-actions">
                    <button className="af-mini" onClick={() => { setNoteFor(null); setNoteError(null); }} disabled={sendingNote}>Cancel</button>
                    <button className="af-mini go" onClick={() => void sendNote(a.key)} disabled={!noteText.trim() || sendingNote}>
                      {sendingNote ? 'Sending…' : 'Send note'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      )}
    </div>
  );
}
