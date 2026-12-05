import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { useEventStream } from '../useEventStream.js';
import { useWorkspaces } from '../useWorkspaces.js';
import { wsColor } from '../wsColor.js';
import { computeAnalytics, fmtDur, fmtNum, shortBranch, type AnalyticsData } from '../metrics.js';
import { I } from '../icons.js';
import { SpendPanel } from './SpendPanel.js';
import { formatMoney, useDisplayCurrency } from '../currency.js';

interface Props {
  ws: string;
  rangeDays: number | null;
  onRange: (d: number | null) => void;
  onOpen?: (key: string) => void;
}

function StageRow({ label, hue, mono, val, max, fmt }: {
  label: string; hue: string; mono?: boolean; val: number; max: number; fmt?: (v: number) => string;
}) {
  return (
    <div className="an-stage">
      <span className={'n' + (mono ? ' mono' : '')}>{!mono && <span className="sw" style={{ background: hue }}></span>}{label}</span>
      <span className="an-bar"><i style={{ width: Math.max(2, (val / max) * 100) + '%', background: hue }}></i></span>
      <span className="t">{fmt ? fmt(val) : val}</span>
    </div>
  );
}

function AnalyticsEmpty({ ws, rangeDays }: { ws: string; rangeDays: number | null }) {
  return (
    <div className="an-empty">
      <div className="ico">{I.chart({})}</div>
      <h2>No completed tasks in this range</h2>
      <p>Metrics are derived from the activity log. As soon as a task is reviewed and marked done, its timing, quality, and cost land here.</p>
      <div className="hint">workspace: {ws === 'all' ? 'all' : ws} · range: {rangeDays ? rangeDays + 'd' : 'all time'}</div>
    </div>
  );
}

type TokGroup = 'model' | 'workspace' | 'branch' | 'stage';
const TASK_ROWS = 20;

export function AnalyticsView({ ws, rangeDays, onRange, onOpen }: Props) {
  const cur = useDisplayCurrency();
  const money = (usd: number) => formatMoney(usd, cur);
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tokGroup, setTokGroup] = useState<TokGroup>('model');
  const [showAllTasks, setShowAllTasks] = useState(false);
  // Surface a failed/timed-out load instead of swallowing it — otherwise `data` stays null
  // and the view sits on "Loading…" forever (indistinguishable from a real load). A stale
  // refetch failure keeps the data already on screen; the error UI only shows when empty.
  const gen = useRef(0);
  const refetch = useCallback(() => {
    const mine = ++gen.current;
    api.getAnalytics()
      .then((d) => { if (mine === gen.current) { setData(d); setError(null); } })
      .catch((e: unknown) => {
        if (mine === gen.current) setError(e instanceof Error && e.message ? e.message : 'Could not load analytics.');
      });
  }, []);
  useEffect(() => {
    refetch();
    return () => { gen.current += 1; };
  }, [refetch]);
  useEventStream(refetch);
  const { workspaces } = useWorkspaces();

  const a = useMemo(() => (data ? computeAnalytics(data, ws, rangeDays) : null), [data, ws, rangeDays]);
  const rangeLabel = rangeDays ? `last ${rangeDays} days` : 'all time';

  return (
    <div className="an-scroll">
      <div className="an-wrap">
        <div className="an-toolbar">
          <h1>Analytics</h1>
          <span className="sub">· {ws === 'all' ? 'all workspaces' : ws} · {rangeLabel}</span>
          <span className="grow"></span>
          <div className="af-range">
            <button className={rangeDays === 7 ? 'on' : ''} onClick={() => onRange(7)}>7d</button>
            <button className={rangeDays === 30 ? 'on' : ''} onClick={() => onRange(30)}>30d</button>
            <button className={rangeDays === null ? 'on' : ''} onClick={() => onRange(null)}>All</button>
          </div>
        </div>

        <SpendPanel workspaces={workspaces} />

        {!a && !error &&<div style={{ color: 'var(--ink-3)', fontSize: 13 }}>Loading…</div>}
        {!a && error && (
          <div className="an-empty">
            <div className="ico">{I.chart({})}</div>
            <h2>Couldn't load analytics</h2>
            <p>{error}</p>
            <button className="af-btn-primary" onClick={() => { setError(null); refetch(); }}>Retry</button>
          </div>
        )}
        {a && !a.hasData && <AnalyticsEmpty ws={ws} rangeDays={rangeDays} />}
        {a && a.hasData && (() => {
          const k = a.kpis;
          const tokViews: Record<TokGroup, { rows: Array<{ key: string; val: number }>; max: number }> = {
            model: { rows: a.tokensByModel.map((t) => ({ key: t.model, val: t.tokens })), max: a.tokMax },
            workspace: { rows: a.tokensByWorkspace.map((t) => ({ key: t.workspace, val: t.tokens })), max: a.tokWsMax },
            branch: { rows: a.tokensByBranch.map((t) => ({ key: shortBranch(t.branch), val: t.tokens })), max: a.tokBranchMax },
            stage: { rows: a.tokensByStage.map((t) => ({ key: t.stage, val: t.tokens })), max: a.tokStageMax },
          };
          const { rows: tokRows, max: tokMax } = tokViews[tokGroup];
          return (<>
          {/* KPIs */}
          <div className="an-kpis">
            <div className="an-kpi">
              <div className="v">{k.done}</div><div className="l">Tasks done</div>
              <div className="d">{k.delta == null ? <span className="flat">all time</span> :
                k.delta > 0 ? <><span className="up">▲ {k.delta}</span> vs prev {rangeDays}d</> :
                k.delta < 0 ? <><span className="down">▼ {Math.abs(k.delta)}</span> vs prev {rangeDays}d</> :
                <><span className="flat">no change</span> vs prev</>}</div>
            </div>
            <div className="an-kpi">
              <div className="v">{fmtDur(k.cycle)}</div><div className="l">Median cycle time</div>
              <div className="d">queued → done</div>
            </div>
            <div className="an-kpi">
              <div className="v">{fmtDur(k.work)}</div><div className="l">Median work time</div>
              <div className="d">claim → submit</div>
            </div>
            <div className="an-kpi">
              <div className="v">{k.firstPass.rate}%</div><div className="l">First-pass approval</div>
              <div className="d">{k.firstPass.n} / {k.firstPass.d} no feedback</div>
            </div>
            <div className="an-kpi">
              <div className="v">{k.reopen.rate}%</div><div className="l">Reopen rate</div>
              <div className="d">{k.reopen.n} / {k.reopen.d} post-done</div>
            </div>
            <div className="an-kpi">
              {k.override.d === 0
                ? <div className="v na">n/a</div>
                : <div className="v">{k.override.rate}%</div>}
              <div className="l">AI override rate</div>
              <div className="d">{k.override.d === 0
                ? <span className="flat">no AI reviews</span>
                : <>{k.override.n} / {k.override.d} approved past findings</>}</div>
            </div>
            <div className="an-kpi">
              {k.cost.per == null
                ? <div className="v na">n/a</div>
                : <div className="v">{money(k.cost.per)}</div>}
              <div className="l">Cost / accepted task</div>
              <div className="d">{k.cost.reported} of {k.cost.total} reported</div>
            </div>
          </div>

          {/* Where time goes + Throughput */}
          <div className="an-grid2">
            <div className="an-panel">
              <div className="an-ph"><h3>Where time goes</h3><small>· median per stage</small></div>
              <div className="an-seg">
                {a.stages.filter((s) => s.val > 0).map((s) => (
                  <i key={s.key} style={{ width: (s.val / a.stageTotal) * 100 + '%', background: s.hue }}>
                    {(s.val / a.stageTotal) > 0.12 && <span>{fmtDur(s.val)}</span>}
                  </i>
                ))}
              </div>
              {a.stages.map((s) => <StageRow key={s.key} label={s.label} hue={s.hue} val={s.val} max={a.dominant.val || 1} fmt={fmtDur} />)}
              <div className="an-caption">
                <b>{a.dominant.label}</b> dominates the cycle — in practice the human review queue is the bottleneck, not the agents.
              </div>
            </div>

            <div className="an-panel">
              <div className="an-ph"><h3>Throughput</h3><small>· tasks done per day</small><span className="right">{a.throughput.reduce((s, d) => s + d.count, 0)} total</span></div>
              <div className="an-tp">
                {a.throughput.map((d, i) => (
                  <div className="col" key={i}>
                    <div className="stack">
                      <div className={'b' + (d.count === a.tpMax && d.count > 0 ? ' hot' : '')} style={{ height: (d.count / a.tpMax) * 100 + '%' }}>
                        {d.count > 0 && <span className="cnt">{d.count}</span>}
                      </div>
                    </div>
                    <span className="d">{d.label}</span>
                  </div>
                ))}
              </div>
              <div className="an-caption">Recent throughput across the {a.tpDays}-day window. Tall bars cluster around review sessions.</div>
            </div>
          </div>

          {/* Review round-trips + Tokens by model */}
          <div className="an-grid2">
            <div className="an-panel">
              <div className="an-ph"><h3>Review round-trips</h3><small>· feedback loops before approval</small></div>
              <StageRow label="First pass" hue="var(--green)" val={a.rounds.first} max={Math.max(1, a.rounds.first, a.rounds.one, a.rounds.two)} />
              <StageRow label="1 round" hue="var(--active)" val={a.rounds.one} max={Math.max(1, a.rounds.first, a.rounds.one, a.rounds.two)} />
              <StageRow label="2+ rounds" hue="var(--st-blocked)" val={a.rounds.two} max={Math.max(1, a.rounds.first, a.rounds.one, a.rounds.two)} />
              <div className="an-caption">A shrinking right tail means specs and acceptance criteria are getting sharper.</div>
            </div>

            <div className="an-panel">
              <div className="an-ph">
                <h3>Tokens by {tokGroup}</h3><small>· worker-reported</small>
                <div className="an-tg">
                  <button className={tokGroup === 'model' ? 'on' : ''} onClick={() => setTokGroup('model')}>Model</button>
                  <button className={tokGroup === 'workspace' ? 'on' : ''} onClick={() => setTokGroup('workspace')}>Workspace</button>
                  <button className={tokGroup === 'branch' ? 'on' : ''} onClick={() => setTokGroup('branch')}>Branch</button>
                  <button className={tokGroup === 'stage' ? 'on' : ''} onClick={() => setTokGroup('stage')}>Stage</button>
                </div>
              </div>
              {tokRows.length === 0
                ? <div className="an-caption" style={{ marginTop: 2 }}>No worker reported token usage in this range.</div>
                : tokRows.map((t) => <StageRow key={t.key} label={t.key} hue="var(--accent)" mono val={t.val} max={tokMax} fmt={fmtNum} />)}
              <div className="an-cov">
                {I.info({})}
                <div className="tx">
                  <b>{a.tokenCoverage.reported} of {a.tokenCoverage.total}</b> done tasks reported usage. Interactive workers often don't self-report — unreported tasks show <b>n/a</b>, never zero, so cost is never understated.
                </div>
              </div>
            </div>
          </div>

          {a.intake && (
            <div className="an-panel span">
              <div className="an-ph"><h3>Task Intelligence</h3><small>· assessment operations</small></div>
              <div className="an-caption">{a.intake.assessments} assessments · {a.intake.reassessments} reassessments · {a.intake.unavailable} unavailable · {Math.round(a.intake.unavailableRate * 100)}% unavailable</div>
              <div className="an-caption">Latency p50/p95: {a.intake.latencyP50 == null ? 'n/a' : `${Math.round(a.intake.latencyP50)}ms`} / {a.intake.latencyP95 == null ? 'n/a' : `${Math.round(a.intake.latencyP95)}ms`} · pre-claim coverage {a.intake.coverage.numerator}/{a.intake.coverage.denominator} · overrides {a.intake.overrides}</div>
              <div className="an-caption">Authentication failures are reported through the supervisor heartbeat and are not retained in durable attempt analytics.</div>
            </div>
          )}

          {/* Why tasks fail — supervisor failure occurrences by reason */}
          {a.failures.total > 0 && (
            <div className="an-panel span">
              <div className="an-ph"><h3>Why tasks fail</h3><small>· supervisor failures, {rangeLabel}</small><span className="right">{a.failures.total} total</span></div>
              {a.failures.byReason.map((f) => (
                <StageRow key={f.reason} label={f.label} hue="var(--st-blocked)" val={f.count} max={a.failures.max} />
              ))}
              <div className="an-caption">Every timeout, crash, permission denial, and skip-list the dispatcher and reviewer recorded. A spike by reason points at the fix — raise the stage timeout, widen the tool allowlist, or harden the verify command.</div>
            </div>
          )}

          {/* Cost per result — spend divided by what it bought, next to the rework behind it */}
          {a.resultCosts && (() => {
            const rc = a.resultCosts;
            const usd = (n: number | null) => n == null ? <span className="dim">n/a</span> : money(n);
            const per = (n: number | null, d: number) => n == null ? <span className="dim">—</span>
              : <>{n}{d > 0 && <span className="dim"> · {(n / d).toFixed(1)} / result</span>}</>;
            return (
              <section className="an-panel span" aria-label="Cost per result">
                <div className="an-ph">
                  <h3>Cost per result</h3><small>· priced spend ÷ results, {rangeLabel}</small>
                  {rc.totalSpend > 0 && <span className="right">{money(rc.totalSpend)} spent</span>}
                </div>
                <div className="an-tablewrap">
                  <table className="an-table">
                    <thead>
                      <tr>
                        <th>Result</th><th className="r">Count</th><th className="r">Spend</th><th className="r">Cost / result</th>
                        <th className="r">Sent back</th><th className="r">Reopened</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rc.rows.map((r) => (
                        <tr key={r.kind}>
                          <td>{r.label}</td>
                          <td className="r mono">{r.count}</td>
                          <td className="r mono">{usd(r.spend)}</td>
                          <td className="r mono"><b>{usd(r.perResult)}</b></td>
                          <td className="r mono">{per(r.sentBack, r.count)}</td>
                          <td className="r mono">{per(r.reopened, r.count)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="an-caption">
                  Spend counts every attempt, including ones that were sent back, so rework raises the cost per result instead of hiding.
                  A merged PR carries all implementation-stage spend (worker, review, visualization, PR feedback) and its send-backs include {rc.repairs} delivery repair{rc.repairs === 1 ? '' : 's'};
                  an approved spec carries all spec-stage spend; AI review spend is also part of those two rows.
                  {rc.otherSpend > 0.005 && <> {money(rc.otherSpend)} sat outside both stages (legacy plan stage or reports with no session).</>}
                  {' '}Unpriced usage is left out, never counted as $0.
                </div>
              </section>
            );
          })()}

          {/* Spend by workspace */}
          <section className="an-panel span" aria-label="Spend by workspace">
            <div className="an-ph">
              <h3>Spend by workspace</h3><small>· done tasks, {rangeLabel}</small>
              {a.workspaceSpend.some((w) => w.cost != null) && (
                <span className="right">{money(a.workspaceSpend.reduce((s, w) => s + (w.cost ?? 0), 0))} total</span>
              )}
            </div>
            <div className="an-tablewrap">
              <table className="an-table">
                <thead>
                  <tr>
                    <th>Workspace</th><th className="r">Done</th><th className="r">Reported</th><th className="r">Input</th>
                    <th className="r">Output</th><th className="r">Tokens</th><th className="r">Cost</th><th className="r">Cost / task</th>
                  </tr>
                </thead>
                <tbody>
                  {a.workspaceSpend.map((w) => (
                    <tr key={w.workspace}>
                      <td><span className="an-wk"><span className="dot" style={{ background: wsColor(workspaces, w.workspace) }}></span><span className="mono">{w.workspace}</span></span></td>
                      <td className="r mono">{w.done}</td>
                      <td className="r mono dim">{w.reported} / {w.done}</td>
                      <td className="r mono">{w.tokensIn == null ? <span className="dim">n/a</span> : fmtNum(w.tokensIn)}</td>
                      <td className="r mono">{w.tokensOut == null ? <span className="dim">n/a</span> : fmtNum(w.tokensOut)}</td>
                      <td className="r mono">{w.tokens == null ? <span className="dim">n/a</span> : fmtNum(w.tokens)}</td>
                      <td className="r mono">{w.cost == null ? <span className="dim">n/a</span> : money(w.cost)}</td>
                      <td className="r mono">{w.costPerTask == null ? <span className="dim">n/a</span> : money(w.costPerTask)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="an-caption">Cost / task averages over tasks that reported a cost. Unreported usage shows <b>n/a</b>, never zero.</div>
          </section>

          {/* Spend by task */}
          <section className="an-panel span" aria-label="Spend by task">
            <div className="an-ph"><h3>Spend by task</h3><small>· done tasks, {rangeLabel}</small><span className="right">{a.taskSpend.length} tasks</span></div>
            <div className="an-tablewrap">
              <table className="an-table">
                <thead>
                  <tr>
                    <th>Task</th><th>Title</th><th>Workspace</th><th className="r">Input</th>
                    <th className="r">Output</th><th className="r">Tokens</th><th className="r">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {(showAllTasks ? a.taskSpend : a.taskSpend.slice(0, TASK_ROWS)).map((t) => (
                    <tr key={t.key} className="an-row-link" onClick={() => onOpen?.(t.key)}>
                      <td className="mono">{t.key}</td>
                      <td><span className="an-title" title={t.title}>{t.title}</span></td>
                      <td><span className="an-wk"><span className="dot" style={{ background: wsColor(workspaces, t.workspace) }}></span><span className="mono dim">{t.workspace}</span></span></td>
                      <td className="r mono">{t.tokensIn == null ? <span className="dim">n/a</span> : fmtNum(t.tokensIn)}</td>
                      <td className="r mono">{t.tokensOut == null ? <span className="dim">n/a</span> : fmtNum(t.tokensOut)}</td>
                      <td className="r mono">{t.tokens == null ? <span className="dim">n/a</span> : fmtNum(t.tokens)}</td>
                      <td className="r mono">{t.cost == null ? <span className="dim">n/a</span> : money(t.cost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!showAllTasks && a.taskSpend.length > TASK_ROWS && (
              <button className="an-more" onClick={() => setShowAllTasks(true)}>Show all {a.taskSpend.length} tasks</button>
            )}
          </section>
        </>); })()}
      </div>
    </div>
  );
}
