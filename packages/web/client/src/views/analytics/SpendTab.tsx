import { useState, type ReactNode } from 'react';
import { fmtNum, monthLabel, shortBranch, type ComputedAnalytics } from '../../metrics.js';
import type { Workspace } from '../../types.js';
import { wsColor } from '../../wsColor.js';
import { I } from '../../icons.js';
import { SpendPanel } from '../SpendPanel.js';
import { LocalUsagePanel } from './LocalUsagePanel.js';

type TokGroup = 'model' | 'workspace' | 'branch' | 'stage';
const TASK_ROWS = 20;

interface Props {
  ws: string; month: string; workspaces: Workspace[];
  a: ComputedAnalytics | null; status: ReactNode; // status: the analytics loading/error block while `a` is null
  onOpen?: ((key: string) => void) | undefined; money: (usd: number) => string;
}

/**
 * One UTC calendar month for the app's workspace. The daily chart counts usage on the UTC day it was
 * reported; cost per result counts spend and results on their UTC days; the workspace, task and token
 * breakdowns cover tasks completed in the month, each with its whole lifetime usage.
 */
export function SpendTab({ ws, month, workspaces, a, status, onOpen, money }: Props) {
  const label = monthLabel(month);
  return (<>
    <SpendPanel ws={ws} month={month} workspaces={workspaces} />
    <LocalUsagePanel ws={ws} month={month} money={money} />
    {!a ? status : (<>
      {a.resultCosts && <CostPerResult a={a} label={label} money={money} />}
      {a.hasData
        ? (<>
          <WorkspaceSpend a={a} label={label} workspaces={workspaces} money={money} />
          <TaskSpend a={a} label={label} workspaces={workspaces} money={money} onOpen={onOpen} />
          <Tokens a={a} label={label} />
        </>)
        : <section className="an-box an-quiet"><p>No tasks completed in {label} (UTC).</p></section>}
    </>)}
  </>);
}

const na = <span className="dim">n/a</span>;

function CostPerResult({ a, label, money }: { a: ComputedAnalytics; label: string; money: (usd: number) => string }) {
  const rc = a.resultCosts!;
  const usd = (n: number | null) => (n == null ? na : money(n));
  const per = (n: number | null, d: number) => (n == null ? <span className="dim">—</span>
    : <>{n}{d > 0 && <span className="dim"> · {(n / d).toFixed(1)} / result</span>}</>);
  return (
    <section className="an-panel span" aria-label="Cost per result">
      <div className="an-ph">
        <h3>Cost per result</h3><small>· priced spend ÷ results, UTC, {label}</small>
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
        Spend is counted on the UTC day it was reported and results on the UTC day they happened. It includes every attempt, including ones that were sent back, so rework raises the cost per result instead of hiding.
        A merged PR carries all implementation-stage spend (worker, review, visualization, PR feedback) and its send-backs include {rc.repairs} delivery repair{rc.repairs === 1 ? '' : 's'};
        an approved spec carries all spec-stage spend; AI review spend is also part of those two rows, so the rows overlap and do not add up to the total.
        {rc.otherSpend > 0.005 && <> {money(rc.otherSpend)} sat outside both stages (legacy plan stage or reports with no session).</>}
        {' '}Unpriced usage is left out, never counted as zero.
      </div>
    </section>
  );
}

function WorkspaceSpend({ a, label, workspaces, money }: { a: ComputedAnalytics; label: string; workspaces: Workspace[]; money: (usd: number) => string }) {
  return (
    <section className="an-panel span" aria-label="Spend by workspace">
      <div className="an-ph">
        <h3>Spend by workspace</h3><small>· tasks completed in {label} (UTC)</small>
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
                <td className="r mono">{w.tokensIn == null ? na : fmtNum(w.tokensIn)}</td>
                <td className="r mono">{w.tokensOut == null ? na : fmtNum(w.tokensOut)}</td>
                <td className="r mono">{w.tokens == null ? na : fmtNum(w.tokens)}</td>
                <td className="r mono">{w.cost == null ? na : money(w.cost)}</td>
                <td className="r mono">{w.costPerTask == null ? na : money(w.costPerTask)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="an-caption">Each task's whole lifetime usage, counted in the month it was completed. Cost / task averages over tasks that reported a cost; unreported usage shows <b>n/a</b>, never zero.</div>
    </section>
  );
}

function TaskSpend({ a, label, workspaces, money, onOpen }: {
  a: ComputedAnalytics; label: string; workspaces: Workspace[]; money: (usd: number) => string; onOpen?: ((key: string) => void) | undefined;
}) {
  const [all, setAll] = useState(false);
  return (
    <section className="an-panel span" aria-label="Spend by task">
      <div className="an-ph"><h3>Spend by task</h3><small>· Tasks completed in {label} (UTC)</small><span className="right">{a.taskSpend.length} tasks</span></div>
      <div className="an-tablewrap">
        <table className="an-table">
          <thead>
            <tr>
              <th>Task</th><th>Title</th><th>Workspace</th><th className="r">Input</th>
              <th className="r">Output</th><th className="r">Tokens</th><th className="r">Cost</th>
            </tr>
          </thead>
          <tbody>
            {(all ? a.taskSpend : a.taskSpend.slice(0, TASK_ROWS)).map((t) => (
              <tr key={t.key}>
                <td className="mono">{onOpen ? <button className="an-link mono" onClick={() => onOpen(t.key)}>{t.key}</button> : t.key}</td>
                <td><span className="an-title" title={t.title}>{t.title}</span></td>
                <td><span className="an-wk"><span className="dot" style={{ background: wsColor(workspaces, t.workspace) }}></span><span className="mono dim">{t.workspace}</span></span></td>
                <td className="r mono">{t.tokensIn == null ? na : fmtNum(t.tokensIn)}</td>
                <td className="r mono">{t.tokensOut == null ? na : fmtNum(t.tokensOut)}</td>
                <td className="r mono">{t.tokens == null ? na : fmtNum(t.tokens)}</td>
                <td className="r mono">{t.cost == null ? na : money(t.cost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!all && a.taskSpend.length > TASK_ROWS && (
        <button className="an-more" onClick={() => setAll(true)}>Show all {a.taskSpend.length} tasks</button>
      )}
    </section>
  );
}

function Tokens({ a, label }: { a: ComputedAnalytics; label: string }) {
  const [group, setGroup] = useState<TokGroup>('model');
  const views: Record<TokGroup, { rows: Array<{ key: string; val: number }>; max: number }> = {
    model: { rows: a.tokensByModel.map((t) => ({ key: t.model, val: t.tokens })), max: a.tokMax },
    workspace: { rows: a.tokensByWorkspace.map((t) => ({ key: t.workspace, val: t.tokens })), max: a.tokWsMax },
    branch: { rows: a.tokensByBranch.map((t) => ({ key: shortBranch(t.branch), val: t.tokens })), max: a.tokBranchMax },
    stage: { rows: a.tokensByStage.map((t) => ({ key: t.stage, val: t.tokens })), max: a.tokStageMax },
  };
  const { rows, max } = views[group];
  const name = (g: TokGroup) => g[0]!.toUpperCase() + g.slice(1);
  return (
    <section className="an-panel span" aria-label="Tokens">
      <div className="an-ph">
        <h3>Tokens by {group}</h3><small>· worker-reported, tasks completed in {label} (UTC)</small>
        <div className="an-tg" role="group" aria-label="Group tokens by">
          {(['model', 'workspace', 'branch', 'stage'] as TokGroup[]).map((g) => (
            <button key={g} aria-pressed={group === g} className={group === g ? 'on' : ''} onClick={() => setGroup(g)}>{name(g)}</button>
          ))}
        </div>
      </div>
      {rows.length === 0
        ? <div className="an-caption" style={{ marginTop: 2 }}>No worker reported token usage for these tasks.</div>
        : rows.map((t) => (
          <div className="an-stagebar" key={t.key}>
            <span className="n mono">{t.key}</span>
            <span className="an-bar"><i style={{ width: Math.max(2, (t.val / max) * 100) + '%', background: 'var(--accent)' }}></i></span>
            <span className="t">{fmtNum(t.val)}</span>
          </div>
        ))}
      <div className="an-cov">
        {I.info({})}
        <div className="tx">
          <b>{a.tokenCoverage.reported} of {a.tokenCoverage.total}</b> completed tasks reported usage. Interactive workers often don't self-report, so unreported tasks show <b>n/a</b>, never zero, and cost is never understated.
        </div>
      </div>
    </section>
  );
}
