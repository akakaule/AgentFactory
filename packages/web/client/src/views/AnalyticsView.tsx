import { useCallback, useEffect, useMemo, useState } from 'react';
import '../styles/analytics.css';
import { api } from '../api.js';
import { errorMessage, useEventQuery } from '../useQuery.js';
import type { Workspace } from '../types.js';
import { computeAnalytics, monthLabel, recentMonths, type AnalyticsData } from '../metrics.js';
import {
  monthWindow, priorWindow, qualityStats, rangeWindow, windowFailures, windowRows, type MeasureKey,
} from '../analyticsWindow.js';
import { formatMoney, useDisplayCurrency } from '../currency.js';
import { PERIODS, spanText } from './analytics/format.js';
import { OverviewTab, type StagePick } from './analytics/OverviewTab.js';
import { QualityTab } from './analytics/QualityTab.js';
import { SpendTab } from './analytics/SpendTab.js';

interface Props {
  ws: string;                 // the app's workspace switcher ('all' = every workspace)
  rangeDays: number | null;   // the Overview/Quality period: 1 (24h), 7, 30, null (All)
  onRange: (d: number | null) => void;
  onOpen?: (key: string) => void;
  workspaces?: Workspace[];
}

type Tab = 'overview' | 'quality' | 'spend';
const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'overview', label: 'Overview' }, { key: 'quality', label: 'Quality' }, { key: 'spend', label: 'Spend' },
];
const MONTHS = 12;

/**
 * Analytics in three linked tabs over the app's one workspace. Overview and Quality share the
 * rolling period; Spend picks its own UTC calendar month, which the period never touches.
 */
export function AnalyticsView({ ws, rangeDays, onRange, onOpen, workspaces = [] }: Props) {
  const cur = useDisplayCurrency();
  const money = useCallback((usd: number) => formatMoney(usd, cur), [cur]);
  const fetcher = useCallback(() => api.getAnalytics(), []);
  const { data, error, setError, refetch } = useEventQuery<AnalyticsData | null>(fetcher, null, {
    onError: (e) => setError(errorMessage(e, 'Could not load analytics.')),
  });

  const [tab, setTab] = useState<Tab>('overview');
  const [measure, setMeasure] = useState<MeasureKey>('done');
  const [stage, setStage] = useState<StagePick>(null);
  const months = useMemo(() => recentMonths(Date.now(), MONTHS), []);
  const [month, setMonth] = useState(months[0]!);
  const scopeKey = `${ws}|${rangeDays}`;

  // A new workspace or period starts the ranking over at its longest stage.
  useEffect(() => { setStage(null); }, [scopeKey]);

  const period = useMemo(() => {
    if (!data) return null;
    const win = rangeWindow(rangeDays, Date.now());
    const prior = priorWindow(win);
    const rows = windowRows(data, ws, win);
    const failures = windowFailures(data, ws, win);
    const firstDone = rows.length ? Math.min(...rows.map((t) => Date.parse(t.doneAt!))) : null;
    return {
      win, rows, failures, firstDone,
      priorRows: prior ? windowRows(data, ws, prior) : null,
      quality: qualityStats(rows, failures),
    };
  }, [data, ws, rangeDays]);
  const spend = useMemo(() => (data ? computeAnalytics(data, ws, monthWindow(month)) : null), [data, ws, month]);

  const wsLabel = ws === 'all' ? 'All workspaces' : ws;
  const qualityBadge = period && !period.rows.length && period.failures.length ? ` (${period.failures.length})` : '';
  const status = error
    ? (
      <section className="an-box an-quiet" role="alert">
        <h2>Couldn't load analytics</h2>
        <p>{error}</p>
        <button className="af-btn-primary" onClick={() => { setError(null); refetch(); }}>Retry</button>
      </section>
    )
    : <section className="an-box an-quiet"><p>Loading analytics…</p></section>;

  const announce = tab === 'spend'
    ? `Spend, ${wsLabel}, ${monthLabel(month)} UTC`
    : period ? `${tab === 'overview' ? 'Overview' : 'Quality'}, ${wsLabel}, ${spanText(period.win, period.firstDone)}, ${period.rows.length} completed, ${period.failures.length} supervisor failures` : '';

  return (
    <div className="an-scroll">
      <div className="an-wrap">
        <div className="an-toolbar">
          <h1>Analytics</h1>
          <span className="sub">· {wsLabel}</span>
        </div>

        <div className="an-tools">
          <nav className="an-tabs" aria-label="Analytics sections">
            {TABS.map((t) => (
              <button key={t.key} aria-pressed={tab === t.key} onClick={() => setTab(t.key)}>
                {t.label}{t.key === 'quality' ? qualityBadge : ''}
              </button>
            ))}
          </nav>
          {tab === 'spend' ? (
            <div className="an-scope">
              <span className="an-minor">Calendar month · UTC</span>
              <select className="an-select" aria-label="Month" value={month} onChange={(e) => setMonth(e.target.value)}>
                {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
              </select>
            </div>
          ) : (
            <div className="an-scope">
              {period && <span className="an-minor">{spanText(period.win, period.firstDone)}</span>}
              <div className="an-toggle" role="group" aria-label="Period">
                {PERIODS.map((p) => (
                  <button key={p.label} aria-pressed={rangeDays === p.days} onClick={() => onRange(p.days)}>{p.label}</button>
                ))}
              </div>
            </div>
          )}
        </div>

        {tab === 'spend' && (
          <SpendTab ws={ws} month={month} workspaces={workspaces} a={spend} status={status} onOpen={onOpen} money={money} />
        )}
        {tab !== 'spend' && !period && status}
        {tab === 'overview' && period && (
          <OverviewTab rows={period.rows} priorRows={period.priorRows} win={period.win} rangeDays={rangeDays}
            measure={measure} onMeasure={(m) => { setMeasure(m); setStage('none'); }}
            stage={stage} onStage={setStage} failures={period.failures.length} onQuality={() => setTab('quality')}
            scopeKey={scopeKey} onOpen={onOpen} workspaces={workspaces} money={money} />
        )}
        {tab === 'quality' && period && (
          <QualityTab q={period.quality} completed={period.rows.length} intake={data?.intake} scopeKey={scopeKey}
            onOpen={onOpen} workspaces={workspaces} money={money} />
        )}
        <div className="an-sr" role="status" aria-live="polite">{announce}</div>
      </div>
    </div>
  );
}
