import type { CiMode, EffectiveWorkspaceProfile, Workspace } from '../types.js';
import { SegmentedControl, SourceBadge, Switch, type SourceKind } from './controls.js';

/** Watcher PR creation as the editor holds it: 'on' / 'off', '' = follow the watcher config. */
export type PrSwitch = 'on' | 'off' | '';
/** Local-CI commit status publishing: 'on' / 'off' (default off). */
export type LocalCiStatusSwitch = 'on' | 'off';

/** The editable form of the repository profile: required checks as comma-separated text, '' = unset. */
export interface ProfileDraft { baseBranch: string; requiredChecks: string; ciMode: CiMode | ''; createPullRequests: PrSwitch; publishVerificationStatus: LocalCiStatusSwitch; draftAtReview: boolean; verifyMerge: boolean; targetHost: string }

const toPrSwitch = (v: boolean | null | undefined): PrSwitch => (v == null ? '' : v ? 'on' : 'off');
const toLocalCiStatus = (v: boolean | null | undefined): LocalCiStatusSwitch => (v === true ? 'on' : 'off');

export function toProfileDraft(w: Workspace): ProfileDraft {
  return {
    baseBranch: w.baseBranch ?? '',
    requiredChecks: (w.requiredChecks ?? []).join(', '),
    ciMode: w.ciMode ?? '',
    createPullRequests: toPrSwitch(w.createPullRequests),
    publishVerificationStatus: toLocalCiStatus(w.publishVerificationStatus),
    draftAtReview: w.draftAtReview === true,
    verifyMerge: w.verifyMerge === true,
    targetHost: w.targetHost ?? '',
  };
}

const checkList = (s: string): string[] => s.split(',').map((x) => x.trim()).filter(Boolean);

/** The draft as the server stores it (trimmed branch, normalized check list) — the baseline after a save. */
export function normalizeProfileDraft(d: ProfileDraft): ProfileDraft {
  return {
    baseBranch: d.baseBranch.trim(),
    requiredChecks: checkList(d.requiredChecks).join(', '),
    ciMode: d.ciMode,
    createPullRequests: d.createPullRequests,
    publishVerificationStatus: d.publishVerificationStatus,
    draftAtReview: d.draftAtReview,
    verifyMerge: d.verifyMerge,
    targetHost: d.targetHost,
  };
}

export interface ProfilePatch { baseBranch?: string | null; requiredChecks?: string[] | null; ciMode?: CiMode | null; createPullRequests?: boolean | null; publishVerificationStatus?: boolean | null; draftAtReview?: boolean; verifyMerge?: boolean; targetHost?: string | null }

/** The PATCH fields for the profile values the user changed (only those); '' / [] clears to null. */
export function profilePatch(initial: ProfileDraft, d: ProfileDraft): ProfilePatch {
  const out: ProfilePatch = {};
  if (d.baseBranch.trim() !== initial.baseBranch) out.baseBranch = d.baseBranch.trim() || null;
  const checks = checkList(d.requiredChecks);
  if (checks.join('\n') !== checkList(initial.requiredChecks).join('\n')) out.requiredChecks = checks.length > 0 ? checks : null;
  if (d.ciMode !== initial.ciMode) out.ciMode = d.ciMode || null;
  if (d.createPullRequests !== initial.createPullRequests) out.createPullRequests = d.createPullRequests === '' ? null : d.createPullRequests === 'on';
  if (d.publishVerificationStatus !== initial.publishVerificationStatus) out.publishVerificationStatus = d.publishVerificationStatus === 'on';
  if (d.draftAtReview !== initial.draftAtReview) out.draftAtReview = d.draftAtReview;
  if (d.verifyMerge !== initial.verifyMerge) out.verifyMerge = d.verifyMerge;
  if (d.targetHost !== initial.targetHost) out.targetHost = d.targetHost || null;
  return out;
}

/** The save bar's name for each profile field. */
export const PROFILE_FIELD_LABEL: Record<keyof ProfilePatch, string> = {
  baseBranch: 'Base branch', requiredChecks: 'Required checks', ciMode: 'CI mode',
  createPullRequests: 'Watcher opens PRs', publishVerificationStatus: 'Publish local CI status',
  draftAtReview: 'Open a draft at review', verifyMerge: 'Check the merge commit', targetHost: 'Default worker host',
};

const PROFILE_SOURCE: Record<EffectiveWorkspaceProfile[keyof EffectiveWorkspaceProfile]['source'], SourceKind | null> = {
  configured: 'set', detected: 'detected', default: 'default', unresolved: null,
};

/** The effective value of a profile field and where it comes from. */
function Effective({ field, profile }: { field: keyof EffectiveWorkspaceProfile; profile: EffectiveWorkspaceProfile | undefined }) {
  if (!profile) return null;
  const e = profile[field];
  if (e.source === 'unresolved') {
    return <div className="af-wsf-hint" data-testid={`effective-${field}`}>Effective: could not detect the default branch</div>;
  }
  const value = field === 'requiredChecks'
    ? ((e.value as string[]).length > 0 ? (e.value as string[]).join(', ') : 'none')
    : e.value === null ? 'unresolved' : String(e.value);
  return (
    <div className="af-wsf-hint" data-testid={`effective-${field}`}>
      Effective: <span className="mono">{value}</span> · <SourceBadge kind={PROFILE_SOURCE[e.source] ?? 'default'} />
    </div>
  );
}

interface FieldProps { workspace: Workspace; draft: ProfileDraft; onChange: (d: ProfileDraft) => void }
const setter = ({ draft, onChange }: FieldProps) => <K extends keyof ProfileDraft>(k: K, v: ProfileDraft[K]) => onChange({ ...draft, [k]: v });

export function BaseBranchField(props: FieldProps) {
  const { workspace, draft } = props;
  const set = setter(props);
  const id = `ws-${workspace.id}-base`;
  return (
    <div className="af-wsf">
      <label htmlFor={id} className="af-wsf-label">Base branch</label>
      <input id={id} type="text" className="mono" value={draft.baseBranch} onChange={(e) => set('baseBranch', e.target.value)}
        placeholder="(detect the default branch)" />
      <Effective field="baseBranch" profile={workspace.profile} />
    </div>
  );
}

const CI_OPTIONS: ReadonlyArray<{ value: CiMode | ''; label: string }> = [
  { value: '', label: 'Default' },
  { value: 'legacy', label: 'Any red check' },
  { value: 'required', label: 'Only required checks' },
  { value: 'none', label: 'Ignore CI' },
];

const CI_HELP: Record<CiMode | '', string> = {
  '': 'Default: any red check on the PR sends the task back.',
  legacy: 'Any red check on the PR sends the task back.',
  required: 'Only the required checks below count: only they send the task back, and on GitHub the watcher by default merges once the PR is ready (not a draft) and they pass. With none listed, nothing merges by itself.',
  none: 'CI never sends the task back, and the watcher does not merge: the PR waits for you.',
};

/** CI mode + required checks + the local CI status switch: which check results count. */
export function CiGateFields(props: FieldProps) {
  const { workspace, draft } = props;
  const set = setter(props);
  const checksId = `ws-${workspace.id}-checks`;
  const missing = workspace.remote?.provider !== 'github' ? 'Not configured: this works only with a GitHub origin.'
    : checkList(draft.requiredChecks).length === 0 ? 'Not configured: name at least one required check first.' : null;
  return (
    <>
      <div className="af-wsf">
        <span className="af-wsf-label">CI mode</span>
        <SegmentedControl ariaLabel="CI mode" value={draft.ciMode} options={CI_OPTIONS} onChange={(v) => set('ciMode', v)} />
        <div className="af-wsf-hint">{CI_HELP[draft.ciMode]}</div>
        <Effective field="ciMode" profile={workspace.profile} />
      </div>
      <div className="af-wsf">
        <label htmlFor={checksId} className="af-wsf-label">Required checks</label>
        <input id={checksId} type="text" value={draft.requiredChecks} onChange={(e) => set('requiredChecks', e.target.value)}
          placeholder="e.g. build, test" />
        <Effective field="requiredChecks" profile={workspace.profile} />
      </div>
      <div className="af-wsf af-wsf-switch">
        <Switch label="Check the merge commit" checked={draft.verifyMerge} disabled={missing !== null && !draft.verifyMerge}
          onToggle={() => set('verifyMerge', !draft.verifyMerge)} />
        <div>
          <div className="af-wsf-head">
            <span className="af-wsf-label">Check the merge commit</span>
            <SourceBadge kind={workspace.verifyMerge ? 'set' : 'default'} testId="source-verifyMerge" />
          </div>
          {missing && <div className="af-wsf-hint">{missing}</div>}
          <div className="af-wsf-hint">After a merge the watcher reads the required checks on exactly the merge commit and the task says whether they passed there. Only a merge at exactly the approved commit is verified; after a later push or Update branch the result is unknown. Green needs a check that ran and succeeded: a skipped, neutral or cancelled one proves nothing and reads as not verified. It makes no repair task, because nothing failed: a skipped job did not run, and a cancelled one is often just replaced by a newer push. Red makes one follow-up task per original task and pull request, and can be final at once. Name the gate job that always runs; it can be green while the parts it judges were skipped. Everything else is final between 1 and 6 hours after the merge. The CI mode does not matter.</div>
        </div>
      </div>
      <div className="af-wsf af-wsf-switch">
        <Switch label="Publish local CI status" checked={draft.publishVerificationStatus === 'on'}
          onToggle={() => set('publishVerificationStatus', draft.publishVerificationStatus === 'on' ? 'off' : 'on')} />
        <div>
          <div className="af-wsf-head">
            <span className="af-wsf-label">Publish local CI status</span>
            <SourceBadge kind={workspace.publishVerificationStatus == null ? 'default' : 'set'} testId="source-publishVerificationStatus" />
          </div>
          <div className="af-wsf-hint">Posts a passing verify result to the PR as <span className="mono">agentfactory/local-ci</span>, so CI can take the verified-commit fast path. Needs the commit-status scope.</div>
        </div>
      </div>
    </>
  );
}

const PR_OPTIONS: ReadonlyArray<{ value: PrSwitch; label: string }> = [
  { value: '', label: 'Watcher config' },
  { value: 'on', label: 'Always' },
  { value: 'off', label: 'Never' },
];

/** Whether the watcher opens this workspace's delivery PRs. */
/** The default worker host: only a dispatcher on that machine runs this workspace's workers. */
export function WorkerHostField(props: FieldProps & { hosts: string[] }) {
  const { workspace, draft, hosts } = props;
  const set = setter(props);
  const choices = [...new Set([...hosts, ...(draft.targetHost ? [draft.targetHost] : []), ...(workspace.targetHost ? [workspace.targetHost] : [])])];
  return (
    <div className="af-wsf">
      <div className="af-wsf-head">
        <label className="af-wsf-label" htmlFor={`ws-${workspace.id}-host`}>Default worker host</label>
        <SourceBadge kind={workspace.targetHost ? 'set' : 'default'} testId="source-targetHost" />
      </div>
      <select id={`ws-${workspace.id}-host`} aria-label="Default worker host" value={draft.targetHost} onChange={(e) => set('targetHost', e.target.value)}>
        <option value="">Any host</option>
        {choices.map((h) => <option key={h} value={h}>{h}</option>)}
      </select>
      <div className="af-wsf-hint">
        {draft.targetHost
          ? `Only a dispatcher on ${draft.targetHost} runs this workspace's workers; a task can pick another host. Reviews run anywhere.`
          : 'Any dispatcher that serves this workspace may run its workers.'}
      </div>
    </div>
  );
}

export function PrCreationField(props: FieldProps) {
  const { workspace, draft } = props;
  const set = setter(props);
  return (
    <>
    <div className="af-wsf">
      <div className="af-wsf-head">
        <span className="af-wsf-label">Watcher opens PRs</span>
        <SourceBadge kind={workspace.createPullRequests == null ? 'inherited' : 'set'} testId="source-createPullRequests" />
      </div>
      <SegmentedControl ariaLabel="Watcher opens PRs" value={draft.createPullRequests} options={PR_OPTIONS} onChange={(v) => set('createPullRequests', v)} />
      <div className="af-wsf-hint">
        {draft.createPullRequests === '' ? 'Follows createPullRequests in the watcher config (on unless turned off there).'
          : draft.createPullRequests === 'on' ? 'The watcher opens a PR for every approved implementation.'
          : 'The watcher opens no PRs here; open them yourself after approving.'}
      </div>
    </div>
    {/* Azure DevOps runs no build policy on a draft, so there it would bring nothing */}
    {workspace.remote?.provider === 'github' && (
      <div className="af-wsf af-wsf-switch">
        <Switch label="Open a draft at review" checked={draft.draftAtReview} disabled={draft.createPullRequests === 'off'}
          onToggle={() => set('draftAtReview', !draft.draftAtReview)} />
        <div>
          <div className="af-wsf-head">
            <span className="af-wsf-label">Open a draft at review</span>
            <SourceBadge kind={workspace.draftAtReview == null ? 'default' : 'set'} testId="source-draftAtReview" />
          </div>
          <div className="af-wsf-hint">The watcher opens a draft PR as soon as an implementation is handed in for review, so CI runs before you decide. After your approval the watcher marks it ready for exactly the approved commit. It merges only when the watcher is set to merge.</div>
        </div>
      </div>
    )}
    </>
  );
}
