import { useSupervisors } from '../useSupervisors.js';
import { useBuildVersion, versionLabel } from '../useBuildVersion.js';
import { timeAgo } from '../time.js';
import { I } from '../icons.js';
import { AttentionPanel } from './AttentionPanel.js';

/**
 * Health strip for the headless supervisors (dispatcher/reviewer). Answers "is the loop alive?"
 * at a glance: a green/red dot per supervisor with its host, in-flight/capacity and last-seen. A
 * supervisor that stops beating flips red on its own (derived server-side). Renders a hint when
 * none have ever reported — the common "you forgot to start the dispatcher" case.
 *
 * A supervisor that runs another build than the board (pulled or rebuilt on one machine and not the
 * other, or not restarted since) shows its version on the chip; one on the board's build keeps it
 * in the tooltip. A running supervisor that reports no build at all is marked too: it was started
 * from a build older than the ones that report a version, so it is not on the board's build either.
 */
export function SupervisorStrip() {
  const supervisors = useSupervisors();
  const board = useBuildVersion();
  if (supervisors.length === 0) {
    return (
      <div className="af-sup-strip empty">
        {I.info({})}
        <span>No supervisor has reported. Start the dispatcher (and reviewer) to run the loop.</span>
      </div>
    );
  }
  return (
    <div><div className="af-sup-strip">
      {supervisors.map((s) => (
        <div key={s.name} className={'af-sup' + (s.healthy ? '' : ' down')} title={
          `${s.name} (${s.kind}) — ${s.healthy ? 'healthy' : 'not seen in ' + s.staleSeconds + 's'}` +
          (s.host ? `\nhost: ${s.host}` : '') +
          `\nversion: ${s.version ? versionLabel(s.version) : 'not reported'}` +
          `\nworkspaces: ${s.workspaces.join(', ') || '—'}\npolls: ${s.polls}`
        }>
          <span className="af-sup-dot"></span>
          <span className="af-sup-name">{s.name}</span>
          {s.host && <span className="af-sup-host">@ {s.host}</span>}
          {board && s.version && s.version !== board && (
            <span className="af-sup-ver" title={`Another build than the board, which runs ${versionLabel(board)}`}>{versionLabel(s.version)}</span>
          )}
          {board && !s.version && s.healthy && (
            <span className="af-sup-ver" title={`It reports no version, as a build from before builds had one does. The board runs ${versionLabel(board)}`}>build not reported</span>
          )}
          <span className="af-sup-meta">
            {s.inFlight}/{s.capacity} busy
            {' · '}
            {s.healthy ? `seen ${timeAgo(s.lastSeenAt)}` : <span className="down">down · {s.staleSeconds}s</span>}
          </span>
        </div>
      ))}
    </div><AttentionPanel /></div>
  );
}
