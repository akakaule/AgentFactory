import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { I } from '../icons.js';
import { elapsed, fmtTokens, ALIVE_MS } from '../liveFormat.js';
import { STAGE_LABELS } from '../status.js';
import { timeAgo } from '../time.js';
import type { AgentSessionView } from '../types.js';
import { Avatar, BAY_SIZE, FactoryArt, stationInfo, type StationState } from './FactoryArt.js';
import { Modal } from './Modal.js';
import '../styles/assembly.css';

interface Props {
  agents: AgentSessionView[];
  now: number;
  onOpen: (key: string) => void;
  renderActions: (agent: AgentSessionView) => ReactNode;
}

type Station = AgentSessionView | null;

// Keep a worker at its station across polls. Reuse empty stations before extending the belt.
function useStations(agents: AgentSessionView[]): Station[] {
  const [keys, setKeys] = useState<(string | null)[]>([]);
  const remaining = new Map(agents.map(a => [a.key, a]));
  const slots = Array.from({ length: Math.max(BAY_SIZE, agents.length) }, (_, i) => {
    const key = keys[i];
    if (!key) return null;
    const session = remaining.get(key);
    remaining.delete(key);
    return session ?? null;
  });
  const unplaced = remaining.values();
  const next = slots.map(a => a ?? unplaced.next().value ?? null);
  if (keys.length !== next.length || next.some((a, i) => (a?.key ?? null) !== keys[i])) {
    setKeys(next.map(a => a?.key ?? null));
  }
  return next;
}

function Activity({ stations, onOpen }: { stations: Station[]; onOpen: Props['onOpen'] }) {
  const [filter, setFilter] = useState('');
  const workers = stations.flatMap((agent, index) => agent ? [{ agent, index }] : []);
  const selected = workers.find(w => w.agent.key === filter);
  if (filter && !selected) setFilter('');
  const events = (selected ? [selected] : workers)
    .flatMap(({ agent, index }) => agent.recent.map((event, seq) => ({ agent, index, event, seq })))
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
          {workers.map(({ agent, index }) => (
            <option key={agent.key} value={agent.key}>{stationInfo(index).name} · {agent.key}</option>
          ))}
        </select>
      </div>
      <div className="af-line-events">
        {events.length === 0 && <p>Waiting for the first progress update.</p>}
        {events.map(({ agent, index, event, seq }) => {
          const { name, style } = stationInfo(index);
          return (
            <button key={agent.key + '/' + event.at + '/' + seq} onClick={() => onOpen(agent.key)} style={style}>
              <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString([], { hour12: false })}</time>
              <b><Avatar index={index}/>{name}</b>
              <span className="af-line-message">{event.msg}</span>
              <span className="af-key">{agent.key}</span>
              {I.chev({})}
            </button>
          );
        })}
      </div>
    </section>
  );
}

export default function AssemblyLine({ agents, now, onOpen, renderActions }: Props) {
  const stations = useStations(agents);
  const [paused, setPaused] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  const [expanded, setExpanded] = useState(false);
  const pan = useRef<HTMLDivElement>(null);
  const [arrows, setArrows] = useState({ prev: false, next: false });
  useEffect(() => {
    const el = pan.current!;
    const update = () => setArrows({ prev: el.scrollLeft > 1, next: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 });
    update();
    el.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      el.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [stations.length, expanded]);

  const move = (direction: number) => {
    const el = pan.current!;
    el.scrollBy({ left: direction * el.scrollWidth / stations.length, behavior: paused ? 'instant' : 'smooth' });
  };
  const states: StationState[] = stations.map(a =>
    !a ? 'idle' : now - Date.parse(a.heartbeatAt) < ALIVE_MS ? 'working' : 'quiet'
  );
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
        <button aria-label={size} title={size} onClick={() => setExpanded(!expanded)}>
          {expanded ? I.collapse({}) : I.expand({})}
        </button>
      </div>
      <div className="af-line-pan" ref={pan}>
        <div className="af-line-track" style={{ '--stations': stations.length } as CSSProperties}>
          <FactoryArt states={states}/>
          <div className="af-line-cells">
            {stations.map((a, index) => {
              const { name, style } = stationInfo(index);
              if (!a) return (
                <div className="af-line-cell idle" key={index}>
                  {I.bot({})}Idle
                </div>
              );
              const quiet = states[index] === 'quiet';
              const identity = [a.label || a.workspace, a.host].filter(Boolean).join(' · ');
              return (
                <div className="af-line-cell" key={a.key} style={style}>
                  <button className="af-line-task" onClick={() => onOpen(a.key)}
                    aria-label={`${name}, ${a.key}, ${a.title}, ${STAGE_LABELS[a.stage]}, ${quiet ? 'quiet' : 'live'}`}>
                    <span className="af-line-between">
                      <strong>{a.stage === 'implementation' ? I.branch({}) : I.pencil({})}{STAGE_LABELS[a.stage]}</strong>
                      <span className="af-line-time">{I.clock({})}{elapsed(a.startedAt, now)}</span>
                    </span>
                    <b title={a.title}>{a.title}</b>
                    <span className="af-line-key">{a.key} · {a.workspace}</span>
                    <span className="af-line-phase" title={a.phase ?? undefined}>{a.phase || 'working…'}</span>
                    <span className="af-line-owner" title={identity}>{identity}</span>
                    <span className="af-line-between">
                      {quiet ? <span className="af-line-quiet">Quiet · seen {timeAgo(a.heartbeatAt)}</span> :
                        <span className="af-line-live">● Live</span>}
                      {(a.tokensIn != null || a.tokensOut != null) &&
                        <span className="af-line-time">{fmtTokens(a.tokensIn)}↓ {fmtTokens(a.tokensOut)}↑</span>}
                    </span>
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
      {agents.length > 0 && <Activity stations={stations} onOpen={onOpen}/>}
    </div>
  );
}
