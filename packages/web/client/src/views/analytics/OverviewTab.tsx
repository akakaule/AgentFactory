import { useId, useMemo } from 'react';
import {
  periodBuckets, periodValues, rankTasks, stageStats,
  type MeasureKey, type PeriodValues, type Ranking, type TimeWindow,
} from '../../analyticsWindow.js';
import { fmtDur, type AnalyticsTaskRow, type StageKey } from '../../metrics.js';
import type { Workspace } from '../../types.js';
import { MEASURES, STAGE_RANKING, bucketCaption, bucketLabel, bucketRange, periodLabel } from './format.js';
import { TaskTable, type TaskColumn } from './TaskTable.js';

/** null = rank by the longest median stage (the default); 'none' = rank by the selected measure. */
export type StagePick = StageKey | null | 'none';

interface Props {
  rows: AnalyticsTaskRow[]; priorRows: AnalyticsTaskRow[] | null; win: TimeWindow; rangeDays: number | null;
  measure: MeasureKey; onMeasure: (m: MeasureKey) => void;
  stage: StagePick; onStage: (s: StagePick) => void;
  failures: number; onQuality: () => void; scopeKey: string;
  onOpen?: ((key: string) => void) | undefined; workspaces: Workspace[]; money: (usd: number) => string;
}

export function OverviewTab(p: Props) {
  const { rows, priorRows, win, rangeDays, measure, stage, money } = p;
  const now = useMemo(() => periodValues(rows), [rows]);
  const prior = useMemo(() => (priorRows ? periodValues(priorRows) : null), [priorRows]);
  const stats = useMemo(() => stageStats(rows), [rows]);
  const buckets = useMemo(() => periodBuckets(rows, priorRows, win, measure), [rows, priorRows, win, measure]);

  if (!rows.length) {
    return (
      <section className="an-box an-quiet">
        <h2>No completed tasks</h2>
        <p>Nothing was completed in this period. Metrics come from the activity log, so a task shows up here once it is done.</p>
        {p.failures > 0
          ? <button className="an-link" onClick={p.onQuality}>View {p.failures} supervisor failure{p.failures === 1 ? '' : 's'} in Quality</button>
          : <p className="an-minor">No supervisor failures were recorded in this period either.</p>}
      </section>
    );
  }

  const longest = stats[0]!.key;
  const ranking: Ranking = stage === 'none' ? { by: 'measure', measure } : { by: 'stage', stage: stage ?? longest };
  const primary: TaskColumn = ranking.by === 'stage' ? ranking.stage
    : ({ done: 'Done', cycle: 'Cycle', firstPass: 'Rounds', cost: 'Cost' } as const)[measure];
  const title = ranking.by === 'stage' ? STAGE_RANKING[ranking.stage] : MEASURES.find((m) => m.key === measure)!.ranking;
  const ranked = rankTasks(rows, ranking);

  return (<>
    <div className="an-measures">
      {MEASURES.map((m) => (
        <button key={m.key} className="an-measure" aria-pressed={measure === m.key} onClick={() => p.onMeasure(m.key)}>
          <span className="an-measure-label">{m.label}</span>
          <span className="an-big">{show(m.key, now[m.key], money)}</span>
          <span className="an-context">{detail(m.key, now, rangeDays)}</span>
          {prior && <span className="an-context">{compare(m.key, now, prior, rangeDays, money)}</span>}
        </button>
      ))}
    </div>

    <div className="an-panes">
      <PeriodChart title={MEASURES.find((m) => m.key === measure)!.chart} measure={measure} buckets={buckets}
        compare={prior !== null} all={!Number.isFinite(win.start)} money={money} />

      <section className="an-box an-inset an-stages" aria-label="Time by stage">
        <h2>Time by stage</h2>
        <div className="an-stage an-stage-title" aria-hidden="true"><span>Stage</span><span></span><span>Median</span><span title="90% of completed tasks spent this long or less in the stage">P90</span></div>
        {stats.map((s) => {
          const picked = ranking.by === 'stage' && ranking.stage === s.key;
          return (
            <button key={s.key} className="an-stage" aria-pressed={picked}
              aria-label={`Rank tasks by ${s.label}, median ${fmtDur(s.median)}, P90 ${fmtDur(s.p90)}`}
              onClick={() => p.onStage(picked ? 'none' : s.key)}>
              <span>{s.label}</span>
              <span className="an-track"><i style={{ width: `${((s.median ?? 0) / Math.max(1, stats[0]!.median ?? 0)) * 100}%`, background: s.hue }}></i></span>
              <span className="an-num">{fmtDur(s.median)}</span>
              <span className="an-num dim">{fmtDur(s.p90)}</span>
            </button>
          );
        })}
        <p className="an-minor">Pick a stage to rank tasks by it. P90: 90% of completed tasks took this long or less.</p>
      </section>
    </div>

    <TaskTable key={`${title}|${p.scopeKey}`} title={title} rows={ranked} primary={primary}
      onOpen={p.onOpen} workspaces={p.workspaces} money={money} />
  </>);
}

function show(key: MeasureKey, v: number | null, money: (usd: number) => string): string {
  if (v == null) return 'n/a';
  if (key === 'cycle') return fmtDur(v);
  if (key === 'firstPass') return `${v}%`;
  if (key === 'cost') return money(v);
  return String(v);
}

function detail(key: MeasureKey, v: PeriodValues, rangeDays: number | null): string {
  switch (key) {
    case 'done': return rangeDays === null ? 'Completed, all time' : 'Completed tasks';
    case 'cycle': return 'Queued → done';
    case 'firstPass': return `${v.firstPassN} of ${v.done} on first pass`;
    case 'cost': return `${v.priced} of ${v.done} priced`;
  }
}

/** The change against the prior equal period; up is good for done and first-pass, bad for cycle and cost. */
function compare(key: MeasureKey, now: PeriodValues, prior: PeriodValues, rangeDays: number | null, money: (usd: number) => string) {
  const a = now[key];
  const b = prior[key];
  const vs = `vs prior ${periodLabel(rangeDays)}`;
  if (a == null || b == null) return <>n/a in prior {periodLabel(rangeDays)}</>;
  const diff = a - b;
  if (Math.abs(diff) < (key === 'cost' ? 0.005 : 1e-9)) return <>No change {vs}</>;
  const better = key === 'done' || key === 'firstPass' ? diff > 0 : diff < 0;
  const size = key === 'cycle' ? fmtDur(Math.abs(diff)) : key === 'firstPass' ? `${Math.abs(diff)} pts` : key === 'cost' ? money(Math.abs(diff)) : String(Math.abs(diff));
  return <><strong className={better ? 'good' : 'bad'}>{diff > 0 ? '↑' : '↓'} {size}</strong> {vs}</>;
}

function PeriodChart({ title, measure, buckets, compare, all, money }: {
  title: string; measure: MeasureKey; buckets: ReturnType<typeof periodBuckets>; compare: boolean; all: boolean; money: (usd: number) => string;
}) {
  const headingId = useId();
  const max = measure === 'firstPass' ? 100 : Math.max(1e-9, ...buckets.flatMap((b) => [b.current ?? 0, compare ? b.prior ?? 0 : 0]));
  const fmt = (v: number | null) => show(measure, v, money);
  return (
    <section className="an-box an-inset an-chart" aria-labelledby={headingId}>
      <div className="an-row an-spread">
        <h2 id={headingId}>{title}</h2>
        <div className="an-legend">
          {compare && <span><i className="past"></i>Prior period</span>}
          <span><i className="cur"></i>This period</span>
        </div>
      </div>
      <div className="an-plot">
        <div className="an-lines" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        {buckets.map((b) => {
          const text = `${bucketRange(b)} · ${fmt(b.current)}${compare ? ` · prior ${fmt(b.prior)}` : ''}`;
          return (
            <div className="an-bucket" key={b.start} role="img" aria-label={text} title={text}>
              <div className="an-bars">
                {compare && <span className="an-colbar past" style={{ height: `${((b.prior ?? 0) / max) * 100}%` }}></span>}
                <span className="an-colbar cur" style={{ height: `${((b.current ?? 0) / max) * 100}%` }}>
                  {b.current != null && (measure !== 'done' || b.current > 0) && <span className="an-val">{measure === 'done' ? b.current : fmt(b.current)}</span>}
                </span>
              </div>
              <span className="an-bucket-label">{bucketLabel(b)}</span>
            </div>
          );
        })}
      </div>
      <p className="an-minor">{bucketCaption(buckets, all)}{measure !== 'done' && ' Empty buckets have nothing to measure (n/a).'}</p>
    </section>
  );
}
