import { useId } from 'react';
import type { QualityStats, Ratio } from '../../analyticsWindow.js';
import type { IntakeAnalytics } from '../../metrics.js';
import type { Workspace } from '../../types.js';
import { TaskTable } from './TaskTable.js';

interface Props {
  q: QualityStats; completed: number; intake: IntakeAnalytics | undefined; scopeKey: string;
  onOpen?: ((key: string) => void) | undefined; workspaces: Workspace[]; money: (usd: number) => string;
}

const pct = (r: Ratio) => (r.rate == null ? 'n/a' : `${r.rate}%`);
const ms = (v: number | null) => (v == null ? 'n/a' : v >= 1000 ? `${+(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);

export function QualityTab({ q, completed, intake, scopeKey, onOpen, workspaces, money }: Props) {
  const cards: Array<[string, string, string]> = [
    ['First-pass approval', pct(q.firstPass), `${q.firstPass.n} of ${q.firstPass.d} completed tasks`],
    ['Reopen rate', pct(q.reopen), `${q.reopen.n} of ${q.reopen.d} completed tasks`],
    ['AI override rate', pct(q.override), q.override.d ? `${q.override.n} of ${q.override.d} AI-reviewed tasks` : 'No AI reviews'],
    ['Supervisor failures', String(q.failures.total), 'Every recorded failed attempt'],
  ];
  return (<>
    <section className="an-measures" aria-label="Quality measures">
      {cards.map(([label, value, context]) => (
        <div key={label} className="an-measure static">
          <span className="an-measure-label">{label}</span>
          <span className="an-big">{value}</span>
          <span className="an-context">{context}</span>
        </div>
      ))}
    </section>

    <div className="an-panes paired">
      <Breakdown title="Feedback rounds" total={`${completed} completed`} empty="No tasks completed in this period."
        rows={[['First pass', q.rounds.first, 'var(--st-done)'], ['One round', q.rounds.one, 'var(--st-progress)'], ['Two or more', q.rounds.more, 'var(--st-review)']]} />
      <Breakdown title="Supervisor failures" total={`${q.failures.total} occurrence${q.failures.total === 1 ? '' : 's'}`} empty="No supervisor failures in this period."
        rows={q.failures.byReason.map((f) => [f.label, f.count, 'var(--st-blocked)'])} />
    </div>

    {q.rework.length > 0
      ? <TaskTable key={`rework|${scopeKey}`} title="Tasks with rework" rows={q.rework} primary="Rounds" onOpen={onOpen} workspaces={workspaces} money={money} />
      : completed > 0 && <section className="an-box an-quiet"><h2>Tasks with rework</h2><p>Every completed task in this period passed on its first review, was never reopened and had no AI findings overridden.</p></section>}

    {intake && (
      <details className="an-box an-why">
        <summary><span className="an-summary-title">Task Intelligence</span> <span className="an-minor">All workspaces · all time</span></summary>
        <div className="an-row an-spread an-intake">
          <span>{intake.assessments} assessments</span>
          <span>{intake.reassessments} reassessments</span>
          <span>{intake.unavailable} unavailable ({Math.round(intake.unavailableRate * 100)}%)</span>
          <span>{intake.overrides} overrides</span>
        </div>
        <p className="an-minor">
          Pre-claim coverage {intake.coverage.numerator} / {intake.coverage.denominator} · latency median {ms(intake.latencyP50)} · P95 {ms(intake.latencyP95)}.
          {' '}This panel is not filtered by workspace or period. Authentication failures are reported through the supervisor heartbeat, not here.
        </p>
      </details>
    )}
  </>);
}

function Breakdown({ title, total, rows, empty }: { title: string; total: string; rows: Array<[string, number, string]>; empty: string }) {
  const headingId = useId();
  const max = Math.max(1, ...rows.map((r) => r[1]));
  return (
    <section className="an-box an-inset an-breakdown" aria-labelledby={headingId}>
      <div className="an-row an-spread"><h2 id={headingId}>{title}</h2><span className="an-minor">{total}</span></div>
      {rows.some((r) => r[1] > 0)
        ? rows.map(([label, n, color]) => (
          <div key={label} className="an-statline">
            <span>{label}</span>
            <span className="an-track"><i style={{ width: `${(n / max) * 100}%`, background: color }}></i></span>
            <span className="an-num">{n}</span>
          </div>
        ))
        : <p className="an-minor">{empty}</p>}
    </section>
  );
}
