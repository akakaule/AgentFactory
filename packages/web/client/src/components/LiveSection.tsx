import { useEffect, useState } from 'react';
import { useLiveAgents } from '../useLiveAgents.js';
import { timeAgo } from '../time.js';
import { elapsed, fmtTokens, ALIVE_MS } from '../liveFormat.js';

interface Props {
  taskKey: string;
  claimedAt?: string | null | undefined;
  claimedBy?: string | null | undefined;
}

/** Per-task live panel in the detail dialog — current step, elapsed, last-seen, mini milestone feed. */
export function LiveSection({ taskKey, claimedAt, claimedBy }: Props) {
  const agents = useLiveAgents();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const a = agents.find((x) => x.key === taskKey);
  if (!a) {
    if (!claimedAt) return null;
    return (
      <>
        <div className="af-sl">Live progress</div>
        <div className="af-livebox stale">
          <div className="af-livebox-head">
            <span className="af-live-dot"></span>
            <span className="ph">No live worker heartbeat</span>
            <span className="el">{elapsed(claimedAt, now)}</span>
          </div>
          <div className="af-livebox-meta">
            Claimed {timeAgo(claimedAt)}{claimedBy ? ` by ${claimedBy}` : ''} · waiting for progress updates, or check Logs / Release claim if the worker exited.
          </div>
        </div>
      </>
    );
  }

  const alive = now - new Date(a.heartbeatAt).getTime() < ALIVE_MS;

  return (
    <>
      <div className="af-sl">Live progress</div>
      <div className={'af-livebox' + (alive ? '' : ' stale')}>
        <div className="af-livebox-head">
          <span className={'af-live-dot' + (alive ? ' alive' : '')}></span>
          <span className="ph">{a.phase ?? 'working…'}</span>
          <span className="el">{elapsed(a.startedAt, now)}</span>
        </div>
        {a.recent.length > 0 && (
          <ul className="af-livefeed">
            {a.recent.slice().reverse().map((m, i) => (
              <li key={i}><span className="t">{timeAgo(m.at)}</span> {m.msg}</li>
            ))}
          </ul>
        )}
        <div className="af-livebox-meta">
          {alive ? 'live' : `stale · last seen ${timeAgo(a.heartbeatAt)}`}
          {a.host && <> · on {a.host}</>}
          {(a.tokensIn != null || a.tokensOut != null) && <> · {fmtTokens(a.tokensIn)}↓ {fmtTokens(a.tokensOut)}↑ tokens</>}
        </div>
      </div>
    </>
  );
}
