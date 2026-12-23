import { lazy, Suspense, useEffect, useState } from 'react';
import '../styles/live.css';
import { useLiveAgents } from '../useLiveAgents.js';
import { SupervisorStrip } from '../components/SupervisorStrip.js';
import { api } from '../api.js';
import { STAGE_LABELS, STAGE_COLORS } from '../status.js';
import { timeAgo } from '../time.js';
import { elapsed, fmtTokens, ALIVE_MS } from '../liveFormat.js';
import { I } from '../icons.js';
import type { AgentSessionView } from '../types.js';

const AssemblyLine = lazy(() => import('../components/AssemblyLine.js'));
const MODE_KEY = 'af_live_mode';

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
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [noteText, setNoteText] = useState('');
  const [noteError, setNoteError] = useState<string | null>(null);
  const [sendingNote, setSendingNote] = useState(false);
  const [actionError, setActionError] = useState<{ key: string; message: string } | null>(null);
  const [confirmReassign, setConfirmReassign] = useState<string | null>(null);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const switchMode = (enabled: boolean) => {
    setAssembly(enabled);
    setConfirmReassign(null);
    try { localStorage.setItem(MODE_KEY, enabled ? 'assembly' : 'list'); } catch { /* private browsing */ }
  };

  // Reassign abandons the current worker, so it's two-click armed to avoid killing a healthy run.
  const reassign = (key: string, session: string) => {
    if (confirmReassign !== session) { setConfirmReassign(session); return; }
    setConfirmReassign(null);
    setActionError(null);
    api.setStatus(key, 'queued').catch((e: unknown) => {
      setActionError({ key, message: e instanceof Error && e.message ? e.message : 'Could not reassign task.' });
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

  const renderActions = (a: AgentSessionView) => {
    const session = a.key + '/' + a.startedAt;
    return (
      <>
        {actionError?.key === a.key && <div className="af-err" role="alert">{actionError.message}</div>}
        <div className="af-live-actions">
          <button
            className="af-mini"
            onClick={() => { setNoteFor(noteFor === a.key ? null : a.key); setNoteText(''); setNoteError(null); }}
            title="Leave a steering note — delivered to the next agent that claims this task."
          >
            Note
          </button>
          <button
            className={'af-mini' + (confirmReassign === session ? ' armed' : '')}
            onClick={() => reassign(a.key, session)}
            title="Release the claim back to the queue so a fresh agent picks it up. History is preserved."
          >
            {confirmReassign === session ? 'Confirm reassign?' : 'Reassign'}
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
      </>
    );
  };

  const active = agents.filter(a => now - Date.parse(a.heartbeatAt) < ALIVE_MS).length;
  return (
    <div className={'af-live' + (assembly ? ' assembly' : '')}>
      <div className="af-live-toolbar">
        <h2>Live agents <span>{active} active{active < agents.length && ` · ${agents.length - active} quiet`}</span></h2>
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
      {actionError && !agents.some(a => a.key === actionError.key) && (
        <div className="af-err" role="alert">{actionError.key} · {actionError.message}</div>
      )}
      {assembly && (
        <Suspense fallback={<div className="af-live-empty">Loading assembly line…</div>}>
          <AssemblyLine agents={agents} now={now} onOpen={onOpen} renderActions={renderActions} />
        </Suspense>
      )}
      {agents.length === 0 ? (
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
