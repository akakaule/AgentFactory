import type { DeliverySummary } from './types.js';

type PostMerge = NonNullable<DeliverySummary['postMerge']>;

/** What the board says about the named checks on the merge commit, for the chip and the detail alike. */
export function postMergeLabel(p: PostMerge): string {
  if (p.state === 'green') return p.settledAt ? 'verified green' : 'green so far';
  return { red: 'red', not_verified: 'not verified', unknown: 'unknown', watching: 'still checking' }[p.state];
}

/** Green only once it is proven and final; an end without a proof is amber, still waiting is neutral. */
export const postMergeTone = (p: PostMerge): string => p.state === 'red' ? ' fail' : p.state === 'green' && p.settledAt ? ' ok'
  : p.state === 'not_verified' || p.state === 'unknown' ? ' warn' : '';

export function postMergeReason(p: PostMerge): string | null {
  switch (p.reason) {
    case 'check_missing': return 'A complete read found no run of a named check on this commit, so nothing shows that it passes here.';
    case 'no_verdict': return 'A named check ended without a result (skipped or cancelled, for example). Nothing failed, but nothing is proven either.';
    case 'not_finished': return 'A named check was still running when last read, and the 6 hours after the merge are over.';
    case 'not_read_in_time': return 'There was no complete read from 1 hour after the merge until the 6 hours were over. Is the watcher running?';
    case 'read_error': return `There is no usable answer: ${p.lastError ?? 'no reason was given'}.`;
    case 'other_commit': return 'The merged pull request is not at the approved commit, so its checks say nothing about what was approved.';
    case 'switched_off': return 'The setting was turned off before there was an answer.';
    default: return p.settledAt === null && p.lastError ? `The last attempt failed: ${p.lastError}. It is tried again.` : null;
  }
}

export function postMergeCheckResult(p: PostMerge, outcome: PostMerge['checks'][number]['outcome']): string {
  if (outcome === 'missing') return p.lastReadAt === null ? 'not read' : p.state === 'not_verified' ? 'never ran' : 'not seen';
  return { success: 'passed', red: 'failed', pending: 'running when last read', no_verdict: 'no result' }[outcome];
}
