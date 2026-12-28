import type { BaseMark, Verification } from './types.js';

const FAILURE = /\bfailures?\b/i;
const FAILS = /\b(?:fail(?:s|ed|ing)?|broken|red)\b/i;
const CHECK = /\b(?:tests?|suites?|builds?|checks?|lint|typecheck|ci|verify|verification)\b/i;
// "on main" only where the phrase ends there: "on main pages" is about something else.
const OLDER = /\bpre-?existing\b|\bpre-?dat(?:e|es|ed|ing)\b|\bolder than (?:my|this|the) change|\bon (?:the )?[`'"]?(?:origin\/)?(?:main|master|base)(?=$|[`'",.;:)!?]| (?:branch|commit|too|also|already|as well|itself|and|before|without)\b)/i;
const SETTLED = /\b(?:fixe[sd]|resolve[sd]|repair(?:s|ed)|no longer|(?:pass(?:es|ed)?|succeeds?|green) (?:\w+ )?on|(?:no|0|zero|without)(?: \w+)? fail\w*)\b/i;
const NEGATED = /(?:\bnot|n['’]t|\bnever|\bnone|\brather than|\binstead of) (?:\w+ ){0,2}(?:fail|pre-?exist|pre-?dat|older\b|on\b)/i;

/** Whether the text claims that a failure is older than the change: one sentence that names both a
 *  failing check and an older state. "already" alone is no claim, nor is a failure that was fixed or a negated sentence. */
export function claimsOlderFailure(text: string): boolean {
  return text.split(/(?<=[.!?])\s+|\n+/).some((s) =>
    (FAILURE.test(s) || (FAILS.test(s) && CHECK.test(s))) && OLDER.test(s) && !SETTLED.test(s) && !NEGATED.test(s));
}

/** What is known about the base for a submission: `run` is the verify run bound to it, `text` what
 *  the agent wrote. A base result counts only for the submission's own base commit. Null = nothing to say. */
export function deriveBaseMark(baseSha: string | null, run: Pick<Verification, 'status' | 'validForRevision' | 'log' | 'base'> | null, text: string): BaseMark | null {
  const claimed = claimsOlderFailure(text);
  if (run?.status !== 'failed') return claimed && run?.validForRevision !== true ? { kind: 'claimed', text: 'claimed, not shown', reason: null } : null;
  const base = run.base && run.base.outcome !== null && run.base.sha === baseSha ? run.base : null;
  const sha = base?.sha.slice(0, 7);
  const [kind, label]: [BaseMark['kind'], string] =
    base?.outcome === 'failed' ? ['fails', `shown: fails on base ${sha} too`]
    : base?.outcome === 'passed' ? (claimed ? ['claimed_passes', `claimed, but passes on base ${sha}`] : ['passes', `shown: passes on base ${sha}`])
    : claimed ? ['claimed', base ? 'claimed, not shown (base could not be run)' : 'claimed, not shown']
    : base ? ['not_run', 'base could not be run'] : ['not_checked', 'fails; base not checked'];
  return { kind, text: label, reason: base?.reason ?? null, ...(base ? { runLog: run.log, baseLog: base.log ?? '' } : {}) };
}
