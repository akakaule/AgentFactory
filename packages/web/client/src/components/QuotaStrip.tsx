import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { errorMessage, usePolledQuery } from '../useQuery.js';
import { shortDateTime, timeAgo } from '../time.js';
import type { AgentEngine, QuotaEntry, QuotaView, QuotaWindow } from '../types.js';

const NAMES: Record<AgentEngine, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const WHY: Record<NonNullable<QuotaEntry['error']>, string> = {
  not_installed: 'the program was not found', timeout: 'the program did not answer in time', failed: 'the program reported an error',
  too_large: 'the answer was too long', unrecognized: 'the answer could not be read',
};
const span = (minutes: number): string => (minutes === 10080 ? 'week' : minutes % 1440 === 0 ? `${minutes / 1440} days` : minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`);
type Level = 'ok' | 'low' | 'high' | 'unknown';

function level(used: number, [low, high]: [number, number]): Level {
  return used >= high ? 'high' : used >= low ? 'low' : 'ok';
}

/** The fullest window of an engine over every computer with a current figure; null when none has one. */
function fullest(entries: QuotaEntry[]): { used: number; out: boolean; window: QuotaWindow | null } | null {
  const all = entries.filter((e) => e.state === 'ok').flatMap((e) =>
    e.allowed === false ? [{ used: 100, out: true, window: e.windows[0] ?? null }] : e.windows.map((window) => ({ used: window.usedPercent, out: false, window })),
  );
  return all.sort((a, b) => b.used - a.used)[0] ?? null;
}

/** Shared 30 s quota poll with client-side expiry when a reading or wait runs out offline. */
export function useQuota(active = true): QuotaView | null {
  const { data: last } = usePolledQuery<QuotaView | null>(useCallback(() => api.getQuota(), []), null, 30_000, active);
  const [now, setNow] = useState(Date.now);
  useEffect(() => { if (!active) return; const t = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(t); }, [active]);
  return last && {
    ...last,
    entries: last.entries.map((e): QuotaEntry => (e.freshUntil !== null && now < Date.parse(e.freshUntil) ? e : { ...e, state: 'unknown' })),
    waits: (last.waits ?? []).filter((w) => now < Date.parse(w.freshUntil)),
  };
}

/** Quota per provider in a line under the header; a click opens the figures of every computer. */
export function QuotaStrip({ data: propData }: { data?: QuotaView | null | undefined } = {}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const own = useQuota(propData === undefined);
  const data = propData !== undefined ? propData : own;
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', close); };
  }, [open]);
  if (!data || data.engines.length === 0) return null;
  return (
    <div className="af-quota" ref={root}>
      <button className="af-quota-btn" aria-expanded={open} aria-label="Provider quota" onClick={() => setOpen(!open)}>
        {data.engines.map((engine) => {
          const top = fullest(data.entries.filter((e) => e.engine === engine));
          return (
            <span key={engine} className={`af-quota-item ${top ? level(top.used, data.alertAt) : 'unknown'}`}>
              <span className="nm">{NAMES[engine]}</span> <b>{!top ? 'unknown' : top.out ? 'refused' : top.used > 0 && top.used < 1 ? '<1%' : `${Math.floor(top.used)}%`}</b>{top?.window && <span className="nm"> {span(top.window.minutes)}</span>}
            </span>
          );
        })}
      </button>
      {open && (
        <div className="af-quota-pop" role="dialog" aria-label="Quota per computer">
          {data.engines.map((engine) => {
            const entries = data.entries.filter((e) => e.engine === engine);
            return (
              <section key={engine}>
                <h4>{NAMES[engine]}</h4>
                {entries.length === 0 && <p>Unknown: no supervisor has read it yet.</p>}
                {entries.map((e) => (
                  <div key={e.host} className={e.state === 'ok' ? '' : 'old'}>
                    <p>{e.host} · {e.state === 'ok' ? `read ${timeAgo(e.readAt!)}` : `unknown: ${e.error ? WHY[e.error] : 'no current figure'}${e.readAt ? `. Last figure, ${timeAgo(e.readAt)}:` : ''}`}</p>
                    {e.state === 'ok' && e.allowed === false && <p className="high">The provider refuses included use at the moment.</p>}
                    {e.windows.map((w) => (
                      <div key={`${w.pool}|${w.minutes}`} className={`af-quota-row ${e.state === 'ok' ? level(w.usedPercent, data.alertAt) : 'unknown'}`}>
                        <span>{w.pool} · {span(w.minutes)}</span>
                        <span className="bar"><i style={{ width: `${w.usedPercent}%` }} /></span>
                        <b>{w.usedPercent > 0 && w.usedPercent < 0.1 ? '<0.1' : Math.floor(w.usedPercent * 10) / 10}%</b>
                        <span>{w.resetsAt ? `resets ${shortDateTime(w.resetsAt)}` : ''}</span>
                      </div>
                    ))}
                  </div>
                ))}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The two limits (per cent used) that colour the header and send an alert. */
export function QuotaLimits() {
  const [limits, setLimits] = useState<[string, string] | null>(null);
  const [note, setNote] = useState('');
  const show = (alertAt: [number, number]) => setLimits([String(alertAt[0]), String(alertAt[1])]);
  useEffect(() => { api.getQuota().then((q) => show(q.alertAt)).catch((e: unknown) => setNote(errorMessage(e, 'Could not load the limits.'))); }, []);
  const save = () => {
    api.setQuotaAlertAt([Number(limits![0]), Number(limits![1])])
      .then((r) => { show(r.alertAt); setNote('Saved'); }).catch((e: unknown) => setNote(errorMessage(e, 'Could not save the limits.')));
  };
  return (
    <span className="af-quota-limits">
      Quota alerts at
      {([0, 1] as const).map((i) => (
        <input key={i} type="number" min={1} max={100} aria-label={i === 0 ? 'First quota alert, per cent' : 'Second quota alert, per cent'} disabled={!limits}
          value={limits?.[i] ?? ''} onChange={(e) => { setNote(''); setLimits(i === 0 ? [e.target.value, limits![1]] : [limits![0], e.target.value]); }} />
      ))}
      per cent used <button type="button" className="af-mini" disabled={!limits} onClick={save}>Save</button> <span role="status">{note}</span>
    </span>
  );
}
