import type { EvidenceItem, TaskDetail } from './types.js';

/** Commit status context published by the watcher when a workspace's local CI verification
 *  proves the approved commit (`agentfactory/local-ci` on GitHub; genre `agentfactory`,
 *  name `local-ci` on Azure DevOps). */
export const LOCAL_CI_STATUS_CONTEXT = 'agentfactory/local-ci';
export const LOCAL_CI_STATUS_GENRE = 'agentfactory';
export const LOCAL_CI_STATUS_NAME = 'local-ci';

/** Extract the leading executable token of a shell command, honouring simple quotes. */
function leadingToken(command: string): string {
  const m = /^\s*(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(command);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
}

/** True when `command` invokes the Dagger CLI (`dagger` or `dagger.exe`, bare or with a path). */
export function isDaggerCommand(command: string | null | undefined): boolean {
  if (!command) return false;
  const tok = leadingToken(command);
  if (!tok) return false;
  const base = tok.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  return base === 'dagger' || base === 'dagger.exe' || base === 'dagger.cmd';
}

/** Return the newest runner verification in `detail.evidence` that proved `headSha` cleanly
 *  (`source === 'runner' && state === 'passed'` — bound to the current submission with
 *  `valid_for_revision = 1`), or null when none proves that exact commit. When `expectedCommand`
 *  is given, the verification's recorded command (`label`) must also match it so a workspace
 *  policy upgrade cannot promote an older weaker run. Self-reported worker `verify:` comments
 *  (`source === 'reported'`) never qualify. */
export function findProvenVerification(
  detail: Pick<TaskDetail, 'evidence'>,
  headSha: string | null | undefined,
  expectedCommand?: string | null,
): EvidenceItem | null {
  if (!headSha || !detail.evidence || detail.evidence.length === 0) return null;
  const target = headSha.toLowerCase();
  const requiredCmd = expectedCommand !== undefined && expectedCommand !== null ? expectedCommand.trim() : null;
  if (expectedCommand !== undefined && (!requiredCmd || requiredCmd.length === 0)) return null;
  const matches = detail.evidence.filter(
    (e) =>
      e.source === 'runner' &&
      e.state === 'passed' &&
      e.headSha !== null &&
      e.headSha.toLowerCase() === target &&
      (requiredCmd === null || e.label.trim() === requiredCmd),
  );
  if (matches.length === 0) return null;
  return matches.sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
}
