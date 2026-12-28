import type { Activity, ActivityRole } from '../../types.js';
import { STAGE_COLORS, STAGE_LABELS, STATUS_LABELS } from '../../status.js';
import { ENGINE_LABEL } from '../../agentModelMeta.js';
import { shortTime } from '../../time.js';
import { parseCriteriaClaims } from '../../criteriaClaims.js';
import { activityActor } from '../../actor.js';
import { I } from '../../icons.js';

const ACTIVITY_ROLE_LABELS: Record<ActivityRole, string> = {
  worker: 'Worker',
  review: 'Review',
  feedback: 'PR feedback',
  watcher: 'Watcher',
  dispatcher: 'Dispatcher',
  intake: 'Intake',
};

/** Hide the supervisor's change-text/v1 line directly before the final review-revision/v1 line. */
const stripChangeTextLine = (body: string) =>
  /^ai-review\/v[12]\b/i.test(body.trimStart())
    ? body.replace(/(^|[\r\n\u2028\u2029])change-text\/v1 [^\r\n\u2028\u2029]*\r?\n(?=review-revision\/v1 submission=#\d+(?: head=[0-9a-f]{40,64})?(?: base=[0-9a-f]{40,64})?[ \t]*\r?$)/, '$1')
    : body;

/** An activity body: an ai-review/v2 discussion and the agent's criterion claims collapse to a
 *  summary line (their raw JSON is long); everything else renders as written. */
function ActivityBody({ body }: { body: string }) {
  const display = stripChangeTextLine(body);
  if (/^ai-review\/v2\b/i.test(display.trimStart())) {
    return (
      <details className="af-tl-text">
        <summary>{display.split('\n')[0]}</summary>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit' }}>{display}</pre>
      </details>
    );
  }
  const claims = parseCriteriaClaims(display);
  if (claims) {
    return (
      <details className="af-tl-text af-tl-claims">
        <summary>Reported on {claims.length} acceptance {claims.length === 1 ? 'criterion' : 'criteria'}</summary>
        <ul>{claims.map((c) => <li key={c.id}><strong>{c.id}</strong> {c.claim}</li>)}</ul>
      </details>
    );
  }
  return <div className="af-tl-text">{display}</div>;
}

function actorDisplay(entry: Activity): { who: string; automated: boolean; showRolePill: boolean } {
  const automated =
    entry.actor === 'agent' ||
    (entry.actor === 'human' && entry.actorUserId === null && entry.role === 'dispatcher');
  if (!automated) {
    return { who: activityActor(entry), automated: false, showRolePill: Boolean(entry.role) };
  }
  if (entry.agent) {
    return { who: ENGINE_LABEL[entry.agent], automated: true, showRolePill: Boolean(entry.role) };
  }
  if (entry.model && entry.role === 'review' && entry.model.includes(' + ')) {
    return { who: 'Consensus', automated: true, showRolePill: true };
  }
  if (!entry.model && entry.role && entry.role !== 'worker') {
    return { who: ACTIVITY_ROLE_LABELS[entry.role], automated: true, showRolePill: false };
  }
  return { who: activityActor(entry), automated: true, showRolePill: Boolean(entry.role) };
}

export function ActivityItem({ entry }: { entry: Activity }) {
  const { who, automated, showRolePill } = actorDisplay(entry);
  const roleClass = entry.role ? ` role-${entry.role}` : '';
  const actorClass = automated ? 'agent' : entry.actor;
  return (
    <div className="af-tl-i">
      <span className={`af-tl-dot ${actorClass}${roleClass}`}>{automated ? I.bot({}) : I.person({})}</span>
      <div className="af-tl-main">
        <div className="af-tl-line">
          <span className={`who ${actorClass}${roleClass}`}>{who}</span>
          {entry.model && <span className="af-tl-model" title="Model">{entry.model}</span>}
          {entry.stage && (
            <span
              className="af-tl-stage"
              style={{
                color: STAGE_COLORS[entry.stage],
                background: `color-mix(in srgb, ${STAGE_COLORS[entry.stage]} 15%, transparent)`,
              }}
            >
              {STAGE_LABELS[entry.stage]}
            </span>
          )}
          {showRolePill && entry.role && (
            <span className={`af-tl-role role-${entry.role}`}>{ACTIVITY_ROLE_LABELS[entry.role]}</span>
          )}
          <span className="kind">· {entry.type}</span>
          {entry.fromStatus && entry.toStatus && (
            <span className="mv">· {STATUS_LABELS[entry.fromStatus]} → {STATUS_LABELS[entry.toStatus]}</span>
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
