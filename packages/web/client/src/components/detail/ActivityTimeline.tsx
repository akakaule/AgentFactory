import type { Activity } from '../../types.js';
import { STATUS_LABELS } from '../../status.js';
import { shortTime } from '../../time.js';
import { parseCriteriaClaims } from '../../criteriaClaims.js';
import { activityActor } from '../../actor.js';
import { I } from '../../icons.js';

/** An activity body: an ai-review/v2 discussion and the agent's criterion claims collapse to a
 *  summary line (their raw JSON is long); everything else renders as written. */
function ActivityBody({ body }: { body: string }) {
  if (/^ai-review\/v2\b/i.test(body.trimStart())) {
    return (
      <details className="af-tl-text">
        <summary>{body.split('\n')[0]}</summary>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit' }}>{body}</pre>
      </details>
    );
  }
  const claims = parseCriteriaClaims(body);
  if (claims) {
    return (
      <details className="af-tl-text af-tl-claims">
        <summary>Reported on {claims.length} acceptance {claims.length === 1 ? 'criterion' : 'criteria'}</summary>
        <ul>{claims.map((c) => <li key={c.id}><strong>{c.id}</strong> {c.claim}</li>)}</ul>
      </details>
    );
  }
  return <div className="af-tl-text">{body}</div>;
}

export function ActivityItem({ entry }: { entry: Activity }) {
  const who = activityActor(entry);
  return (
    <div className="af-tl-i">
      <span className={'af-tl-dot ' + entry.actor}>{entry.actor === 'agent' ? I.bot({}) : I.person({})}</span>
      <div className="af-tl-main">
        <div className="af-tl-line">
          <span className={'who ' + entry.actor}>{who}</span> <span className="kind">· {entry.type}</span>
          {entry.fromStatus && entry.toStatus && (
            <span className="mv"> · {STATUS_LABELS[entry.fromStatus]} → {STATUS_LABELS[entry.toStatus]}</span>
          )}
        </div>
        {entry.body && <ActivityBody body={entry.body} />}
      </div>
      <span className="af-tl-time">{shortTime(entry.createdAt)}</span>
    </div>
  );
}

/** Renders `entries` (oldest first, as the API returns them) newest first. */
export function ActivityList({ entries, emptyMessage }: { entries: readonly Activity[]; emptyMessage?: string | undefined }) {
  return (
    <div className="af-tl">
      {[...entries].reverse().map((entry) => <ActivityItem key={entry.id} entry={entry} />)}
      {entries.length === 0 && emptyMessage && (
        <div style={{ color: 'var(--ink-3)', fontSize: 13 }}>{emptyMessage}</div>
      )}
    </div>
  );
}
