import type { BaseMark, EvidenceItem, EvidenceSourceKind } from '../types.js';
import { currentRunnerRun } from '../reviewConcerns.js';
import { I } from '../icons.js';

const SOURCE_LABEL: Record<EvidenceSourceKind, string> = { runner: 'Test run', reported: 'Agent report', provider: 'CI check' };
const SOURCE_ORDER: Record<EvidenceSourceKind, number> = { runner: 0, reported: 1, provider: 2 };
const STATE_WORD: Record<string, string> = { stale: 'older commit', timed_out: 'timed out' };
const short = (sha: string | null) => (sha ? sha.slice(0, 7) : null);

export type VerificationTone = 'passed' | 'failed' | 'stale' | 'unverified';

/**
 * The one line that answers "can I trust the result?": the newest runner run on the reviewed commit,
 * else that the runs are all for older commits, else that only the agent vouches for it. A worker's
 * own report never reads as a pass.
 */
export function verificationStatus(evidence: readonly EvidenceItem[]): { tone: VerificationTone; text: string } {
  const current = currentRunnerRun(evidence);
  const on = (e: EvidenceItem) => (short(e.headSha) ? `on ${short(e.headSha)}` : 'on the submitted commit');
  if (current) {
    if (current.state === 'passed') return { tone: 'passed', text: `Tests passed ${on(current)}` };
    return { tone: 'failed', text: `Tests ${STATE_WORD[current.state] ?? current.state} ${on(current)}` };
  }
  const older = evidence.filter((e) => e.source === 'runner').sort((a, b) => b.at.localeCompare(a.at))[0];
  if (older) return { tone: 'stale', text: `Last test run was on an older commit${short(older.headSha) ? ` (${short(older.headSha)})` : ''}` };
  if (evidence.some((e) => e.source === 'reported')) return { tone: 'unverified', text: 'No test run recorded; only the agent\'s own report' };
  if (evidence.length === 0) return { tone: 'unverified', text: 'No verification evidence' };
  return { tone: 'unverified', text: 'No test run recorded' };
}

/** "<Source> · <state> · <short sha or check name>". A worker's own report is never shown as a pass,
 *  and its free-text outcome is left out so it can't read like one. */
export function evidenceRow(e: EvidenceItem): string {
  const state = e.source === 'reported' ? 'unverified' : STATE_WORD[e.state] ?? e.state;
  const detail = e.source === 'runner' ? short(e.headSha)
    : e.source === 'provider' ? e.label || null : null;
  return [SOURCE_LABEL[e.source], state, detail].filter(Boolean).join(' · ');
}

const TONE_ICON: Record<VerificationTone, typeof I.check> = { passed: I.check, failed: I.info, stale: I.clock, unverified: I.info };

/** The task's verification evidence (AF-171): the reviewed commit's result first, everything else
 *  (older runs, the agent's own reports, CI checks) in a collapsed history. */
export function ReviewEvidenceSection({ evidence, baseMark }: { evidence: EvidenceItem[]; baseMark?: BaseMark | null | undefined }) {
  const headline = currentRunnerRun(evidence);
  const { tone, text } = verificationStatus(evidence);
  const rest = evidence
    .filter((e) => e !== headline)
    .sort((a, b) => SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || b.at.localeCompare(a.at));
  return (
    <section className="af-rv-evidence" aria-label="Evidence">
      <p className={'status ' + tone} aria-label="Verification status">
        <span className="mark" aria-hidden="true">{TONE_ICON[tone]({ width: 14, height: 14 })}</span>{text}
      </p>
      {baseMark && <p className={'base ' + baseMark.kind} aria-label="Base commit">{baseMark.text}{baseMark.reason && <span className="why"> · {baseMark.reason}</span>}</p>}
      {rest.length > 0 && (
        <details className="history">
          <summary>{`History (${rest.length})`}</summary>
          <ul>{rest.map((e, i) => <li key={i} className={e.source === 'reported' ? 'unverified' : e.state} title={e.label || undefined}>{evidenceRow(e)}</li>)}</ul>
        </details>
      )}
    </section>
  );
}
