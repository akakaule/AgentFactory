import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { I } from '../icons.js';
import { elapsed, fmtTokens, sessionId, ALIVE_MS } from '../liveFormat.js';
import { STAGE_LABELS } from '../status.js';
import { timeAgo } from '../time.js';
import type { AgentSessionView } from '../types.js';
import { Avatar, BAY_SIZE, FactoryArt, lookStyle, robotFor, type Robot } from './FactoryArt.js';
import { mayTakeFocus, Modal } from './Modal.js';

interface Props {
  stations: Station[];
  now: number;
  onOpen: (key: string) => void;
  renderActions: (agent: AgentSessionView) => ReactNode;
  /** Messages about agents that are gone. Shown on the floor, so the expanded view has them too. */
  notices: ReactNode;
}

/** A place on the belt: the session working there, or the look of the robot asleep there. */
export interface Station { agent: AgentSessionView | null; look: number }

/** Gives each session a station and keeps it there until the session ends. A new session takes the
 *  first empty station; only empty ones at the end, beyond the first five, are removed. */
export function useStations(agents: AgentSessionView[]): Station[] {
  const [places, setPlaces] = useState<{ id: string | null; look: number }[]>(
    () => Array.from({ length: BAY_SIZE }, (_, look) => ({ id: null, look })));
  const waiting = new Map(agents.map(a => [sessionId(a), a]));
  const stations: Station[] = places.map(({ id, look }) => {
    const agent = (id && waiting.get(id)) || null;
    if (id) waiting.delete(id);
    return { agent, look };
  });
  for (const agent of waiting.values()) {
    const station = { agent, look: robotFor(agent.key).look };
    const empty = stations.findIndex(s => !s.agent);
    if (empty < 0) stations.push(station);
    else stations[empty] = station;
  }
  while (stations.length > BAY_SIZE && !stations.at(-1)!.agent) stations.pop();
  const next = stations.map(({ agent, look }) => ({ id: agent && sessionId(agent), look }));
  if (next.length !== places.length || next.some((p, i) => p.id !== places[i]!.id)) setPlaces(next);
  return stations;
}

function Activity({ stations, onOpen }: { stations: Station[]; onOpen: Props['onOpen'] }) {
  const [filter, setFilter] = useState('');
  const workers = stations.flatMap(({ agent }) => agent ? [{ agent, id: sessionId(agent), ...robotFor(agent.key) }] : []);
  const selected = workers.find(w => w.id === filter);
  if (filter && !selected) setFilter('');
  const events = (selected ? [selected] : workers)
    // Stored as free JSON: one broken entry must not take down the view.
    .flatMap(worker => worker.agent.recent.filter(e => typeof e?.msg === 'string' && typeof e.at === 'string' && Date.parse(e.at) > 0).map((event, seq, all) => ({
      ...worker, event, seq,
      // Not the place in the list: only the newest ten are kept, so every new one moves the others.
      row: [worker.id, event.at, event.msg, all.slice(seq + 1).filter(e => e.at === event.at && e.msg === event.msg).length].join('/'),
    })))
    .sort((a, b) => Date.parse(b.event.at) - Date.parse(a.event.at) || b.seq - a.seq)
    .slice(0, 10);

  return (
    <section className="af-line-activity" aria-label="Live activity">
      <div className="af-line-between">
        <h3>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M2 12h5l3-9 4 18 3-9h5"/>
          </svg>
          Live activity
        </h3>
        <select aria-label="Filter activity" value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="">All agents</option>
          {workers.map(({ agent, id, name }) => <option key={id} value={id}>{name} · {agent.key}</option>)}
        </select>
      </div>
      <div className="af-line-events">
        {events.length === 0 && <p>Waiting for the first progress update.</p>}
        {events.map(({ agent, look, name, event, row }) => (
          <button key={row} onClick={() => onOpen(agent.key)} style={lookStyle(look)}>
            <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString([], { hour12: false })}</time>
            <b><Avatar look={look}/>{name}</b>
            <span className="af-line-message">{event.msg}</span>
            <span className="af-key">{agent.key}</span>
            {I.chev({})}
          </button>
        ))}
      </div>
    </section>
  );
}

export function AssemblyLine({ stations, now, onOpen, renderActions, notices }: Props) {
  const [paused, setPaused] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  const [expanded, setExpanded] = useState(false);
  const pan = useRef<HTMLDivElement>(null);
  const [arrows, setArrows] = useState({ prev: false, next: false });
  // The first station in view as the person left it, and as the browser shows it: a wider belt cannot
  // scroll as far, and that alone must not count as having moved.
  const place = useRef(0);
  const shown = useRef(0);
  const firstInView = (el: HTMLElement) => Math.round(el.scrollLeft * stations.length / el.scrollWidth) || 0;
  const expandButton = useRef<HTMLButtonElement>(null);
  const wasExpanded = useRef(expanded);
  const openedTask = useRef<string | null>(null);
  // Expanding and closing build the floor anew: go back to the station that was in view, and give
  // the focus to the new button (the dialog can only return it to the one that is gone), or to the
  // task that was opened: closing the task returns it there. Not on stations.length: a longer belt
  // must not move the view.
  useLayoutEffect(() => {
    const el = pan.current!;
    el.scrollLeft = place.current * el.scrollWidth / stations.length;
    shown.current = firstInView(el);
    if (wasExpanded.current && !expanded) (document.getElementById('af-line-task-' + openedTask.current) ?? expandButton.current!).focus();
    openedTask.current = null;
    wasExpanded.current = expanded;
  }, [expanded]);
  // A focused control that goes away, or is disabled, drops the focus out of the expanded view, and
  // Tab then reaches the page behind it. Whatever the control was, the view takes the focus. After
  // every render, because any render can remove one; not while a task is open over the view.
  useLayoutEffect(() => {
    const view = pan.current!.closest<HTMLElement>('[role="dialog"]');
    if (view && mayTakeFocus(view)) view.focus({ preventScroll: true });
  });
  useEffect(() => {
    const el = pan.current!;
    const update = () => {
      const first = firstInView(el);
      if (first !== shown.current) place.current = shown.current = first;
      const prev = el.scrollLeft > 1;
      const next = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setArrows(shown => shown.prev === prev && shown.next === next ? shown : { prev, next });
    };
    update();
    el.addEventListener('scroll', update);
    // The number of stations in view follows the belt's own width, which also changes without the window's.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(el);
    return () => {
      el.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, [stations.length, expanded]);

  // A task is never opened on top of the expanded view, which would catch the Tab key under it.
  const openTask = (key: string) => {
    openedTask.current = key;
    setExpanded(false);
    onOpen(key);
  };
  const move = (direction: number) => {
    const el = pan.current!;
    el.scrollBy({ left: direction * el.scrollWidth / stations.length, behavior: paused ? 'instant' : 'smooth' });
  };
  const robots: Robot[] = stations.map(({ agent, look }) => !agent ? { look, name: null, state: 'idle' } :
    { ...robotFor(agent.key), state: now - Date.parse(agent.heartbeatAt) < ALIVE_MS ? 'working' : 'quiet' });
  const animation = paused ? 'Resume animation' : 'Pause animation';
  const size = expanded ? 'Exit expanded view' : 'Expand view';
  const floor = (
    <section className={'af-line-floor' + (paused ? ' paused' : '')} aria-label="Factory floor">
      <div className="af-line-controls">
        <button aria-label={animation} title={animation} onClick={() => setPaused(!paused)}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {paused ? <path fill="currentColor" d="M6 4v16l13-8z"/> :
              <path stroke="currentColor" strokeWidth="4" d="M8 5v14M16 5v14"/>}
          </svg>
        </button>
        <button ref={expandButton} aria-label={size} title={size} onClick={() => setExpanded(!expanded)}>
          {expanded ? I.collapse({}) : I.expand({})}
        </button>
      </div>
      {notices}
      <div className="af-line-pan" ref={pan}>
        <div className="af-line-track" style={{ '--stations': stations.length } as CSSProperties}>
          <FactoryArt robots={robots}/>
          <div className="af-line-cells">
            {stations.map(({ agent: a }, index) => {
              const { name, look, state } = robots[index]!;
              if (!a) return (
                <div className="af-line-cell idle" key={index}>
                  {I.bot({})}Idle
                </div>
              );
              const quiet = state === 'quiet';
              const identity = [a.label || a.workspace, a.host].filter(Boolean).join(' · ');
              const running = elapsed(a.startedAt, now);
              const seen = 'seen ' + timeAgo(a.heartbeatAt);
              const tokens = a.tokensIn != null || a.tokensOut != null;
              // What the card shows, for a screen reader. Whole minutes: a text that changes every
              // second could be read out every second.
              const description = [
                a.phase || 'working…', a.label, a.host, `workspace ${a.workspace}`,
                `running for ${running.replace(/ ?\d+s$/, '') || 'less than 1m'}`,
                quiet && seen, tokens && `${fmtTokens(a.tokensIn)} tokens in, ${fmtTokens(a.tokensOut)} out`,
              ].filter(Boolean).join(', ');
              return (
                <div className="af-line-cell" key={sessionId(a)} style={lookStyle(look)}>
                  <button className="af-line-task" id={`af-line-task-${a.key}`} onClick={() => openTask(a.key)} aria-describedby={`af-line-about-${a.key}`}
                    aria-label={`${name}, ${a.key}, ${a.title}, ${STAGE_LABELS[a.stage]}, ${quiet ? 'quiet' : 'live'}`}>
                    <span className="af-line-between">
                      <strong>{a.stage === 'implementation' ? I.branch({}) : I.pencil({})}{STAGE_LABELS[a.stage]}</strong>
                      <span className="af-line-time">{I.clock({})}{running}</span>
                    </span>
                    <b title={a.title}>{a.title}</b>
                    <span className="af-line-key">{a.key} · {a.workspace}</span>
                    <span className="af-line-phase" title={a.phase ?? undefined}>{a.phase || 'working…'}</span>
                    <span className="af-line-owner" title={identity}>{identity}</span>
                    <span className="af-line-between">
                      {quiet ? <span className="af-line-quiet">Quiet · {seen}</span> :
                        <span className="af-line-live">● Live</span>}
                      {tokens &&
                        <span className="af-line-time">{fmtTokens(a.tokensIn)}↓ {fmtTokens(a.tokensOut)}↑</span>}
                    </span>
                    <span hidden id={`af-line-about-${a.key}`}>{description}</span>
                  </button>
                  {renderActions(a)}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {(arrows.prev || arrows.next) && (
        <div className="af-line-nav af-line-between">
          <button aria-label="Previous station" disabled={!arrows.prev} onClick={() => move(-1)}>{I.chev({})}</button>
          <span>Scroll to see all {stations.length} stations</span>
          <button aria-label="Next station" disabled={!arrows.next} onClick={() => move(1)}>{I.chev({})}</button>
        </div>
      )}
    </section>
  );

  return (
    <div className="af-line">
      {expanded ? (
        <Modal unstyled overlayClassName="af-line-overlay" className="af-line-expanded" ariaLabel="Assembly line" onClose={() => setExpanded(false)}>
          {floor}
        </Modal>
      ) : floor}
      {stations.some(s => s.agent) && <Activity stations={stations} onOpen={onOpen}/>}
    </div>
  );
}
