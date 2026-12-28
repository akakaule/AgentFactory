import { useEffect, useState, type ReactNode } from 'react';
import type {
  AgentModelsView, CredentialHealthView, DiagnosticStatus, IntakeSettings, ModelProfile, Workspace, WorkspaceDiagnosis, WorkspaceModelLayer,
} from '../types.js';
import { shortDateTime, timeAgo } from '../time.js';
import { api } from '../api.js';
import { wsColor } from '../wsColor.js';
import { AGENT_PROMPT_FIELDS } from '../agentPromptMeta.js';
import { AdoSyncSection, toDraft, fromDraft, type AdoSyncDraft } from './AdoSyncSection.js';
import { WorkspaceAgentModels, workspaceModelsValid } from './WorkspaceAgentModels.js';
import {
  BaseBranchField, CiGateFields, PrCreationField, WorkerHostField, PROFILE_FIELD_LABEL, normalizeProfileDraft, profilePatch, toProfileDraft,
  type ProfileDraft, type ProfilePatch,
} from './RepoProfileFields.js';
import { WorkspaceAutomationSection, applyAutomation, toAutomationDraft, type AutomationDraft } from './WorkspaceAutomationSection.js';
import { SourceBadge } from './controls.js';

/** The sections of the settings form, in page order (also the targets of `section` deep links). */
export const WORKSPACE_SECTIONS = [
  { id: 'repository', label: 'Repository' },
  { id: 'access', label: 'Access' },
  { id: 'gate', label: 'Quality gate' },
  { id: 'delivery', label: 'Delivery' },
  { id: 'agents', label: 'Agents' },
  { id: 'automation', label: 'Automation' },
  { id: 'items', label: 'Work items' },
] as const;
export type WorkspaceSection = typeof WORKSPACE_SECTIONS[number]['id'];

const sectionId = (s: WorkspaceSection) => `ws-sec-${s}`;
const scrollTo = (s: WorkspaceSection) => document.getElementById(sectionId(s))?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });

/** The PAT's last check: works / expiring / rejected / couldn't check (with the detail as the title). */
function CredentialBadge({ credential }: { credential: CredentialHealthView | undefined }) {
  if (!credential) return null;
  const [cls, text] =
    credential.state === 'ok' ? ['ok', `works · checked ${timeAgo(credential.checkedAt)}`]
    : credential.state === 'expiring' ? ['expiring', `works · expires in ${credential.expiresInDays}d`]
    : credential.state === 'failing' ? ['failing', `rejected since ${shortDateTime(credential.failingSince ?? credential.checkedAt)}`]
    : ['unreachable', `couldn't check · ${timeAgo(credential.checkedAt)}`];
  return <span className={`af-cred-badge ${cls}`} title={credential.error ?? undefined}>{text}</span>;
}

const STATUS_ICON: Record<DiagnosticStatus, { icon: string; title: string }> = {
  ok: { icon: '✓', title: 'ok' },
  failed: { icon: '✕', title: 'failed' },
  not_applicable: { icon: '–', title: 'not applicable' },
};

/** The token scopes the workspace's git host needs, given what is turned on. */
function tokenScopes(remote: Workspace['remote'], importOn: boolean, localCiOn: boolean): { label: string; why: string; needed: boolean }[] | null {
  if (remote?.provider === 'azdo') {
    return [
      { label: 'Code (Read & write)', why: 'push branches and open PRs', needed: true },
      { label: 'Work Items (Read & write)', why: 'work-item import', needed: importOn },
      { label: 'Code (Status)', why: 'Publish local CI status', needed: localCiOn },
    ];
  }
  if (remote?.provider === 'github') {
    return [
      { label: 'Pull requests (Read & write)', why: 'open PRs', needed: true },
      { label: 'Contents (Read & write)', why: 'push branches and merge', needed: true },
      { label: 'Commit statuses (Read & write)', why: 'Publish local CI status', needed: localCiOn },
    ];
  }
  return null;
}

function originText(remote: Workspace['remote']): string | null {
  if (remote === undefined) return null;
  if (remote === null) return 'no recognised git host';
  return remote.provider === 'azdo' ? `Azure DevOps · ${remote.organization} / ${remote.project}` : 'GitHub';
}

function Section({ id, title, help, children }: { id: WorkspaceSection; title: string; help: string; children: ReactNode }) {
  return (
    <section id={sectionId(id)} className="af-wsp-sec" aria-labelledby={`${sectionId(id)}-h`}>
      <div className="af-wsp-sec-l">
        <h3 id={`${sectionId(id)}-h`}>{title}</h3>
        <p>{help}</p>
      </div>
      <div className="af-wsp-sec-f">{children}</div>
    </section>
  );
}

export interface WorkspaceSettingsProps {
  workspace: Workspace;
  workspaces: Workspace[]; // for the workspace's colour
  taskCount: number;
  credential: CredentialHealthView | undefined;
  onCheck: (workspace: string) => Promise<void>;
  onSaved: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  switchBlocked?: boolean; // the page refused to leave because of unsaved changes: say so in the save bar
  initialSection?: WorkspaceSection | null;
  hosts?: string[]; // hosts a dispatcher runs on: the Default worker host choices
}

/** One workspace's settings, in sections, with a save bar for unsaved changes. Mount it with
 *  `key={workspace.name}`: the drafts belong to the workspace it was mounted for. */
export function WorkspaceSettings({ workspace, workspaces, taskCount, credential, onCheck, onSaved, onDirtyChange, switchBlocked = false, initialSection = null, hosts = [] }: WorkspaceSettingsProps) {
  const name = workspace.name;
  const po = workspace.promptOverrides ?? {};
  const overridesOf = (p: Record<string, string | undefined>) => Object.fromEntries(AGENT_PROMPT_FIELDS.map((f) => [f.key, p[f.key] ?? '']));

  // baselines: what is saved; drafts: what the form shows
  const [base, setBase] = useState(() => ({
    repoPath: workspace.repoPath, policy: workspace.policy ?? '', verifyCommand: workspace.verifyCommand ?? '', baseInstall: workspace.baseInstallCommand ?? '', overrides: overridesOf(po),
  }));
  const [repoPath, setRepoPath] = useState(base.repoPath);
  const [policy, setPolicy] = useState(base.policy);
  const [verifyCommand, setVerifyCommand] = useState(base.verifyCommand);
  const [baseInstall, setBaseInstall] = useState(base.baseInstall);
  const [overrides, setOverrides] = useState<Record<string, string>>(base.overrides);
  const [pat, setPat] = useState('');
  const [adoInitial, setAdoInitial] = useState<AdoSyncDraft>(() => toDraft(workspace.adoSync));
  const [ado, setAdo] = useState<AdoSyncDraft>(adoInitial);
  const [profileInitial, setProfileInitial] = useState<ProfileDraft>(() => toProfileDraft(workspace));
  const [profile, setProfile] = useState<ProfileDraft>(profileInitial);
  const [models, setModels] = useState<AgentModelsView | null>(null);
  const [modelDraft, setModelDraft] = useState<WorkspaceModelLayer | null>(null);
  const [savedFallbacks, setSavedFallbacks] = useState<ModelProfile[] | null>(null);
  const [fallbacksErr, setFallbacksErr] = useState<string | null>(null);
  const [fallbackDraft, setFallbackDraft] = useState<ModelProfile[] | null>(null);
  const [intake, setIntake] = useState<IntakeSettings | null>(null);
  const [intakeError, setIntakeError] = useState<string | null>(null);
  const [automation, setAutomation] = useState<AutomationDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState<WorkspaceDiagnosis | null>(null);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagnoseErr, setDiagnoseErr] = useState<string | null>(null);

  const loadFallbacks = () => {
    setFallbacksErr(null);
    api.getQuota?.().then((q) => setSavedFallbacks(q.fallbacks?.[name] ?? [])).catch((e: unknown) => setFallbacksErr(e instanceof Error ? e.message : 'Could not load fallbacks'));
  };
  useEffect(() => { api.getAgentModels().then(setModels).catch(() => setModels(null)); }, []);
  useEffect(() => { loadFallbacks(); }, [name]);
  useEffect(() => { api.getIntakeSettings().then(setIntake).catch((e: Error) => setIntakeError(e.message)); }, []);
  useEffect(() => { if (initialSection) scrollTo(initialSection); }, [initialSection]);

  const savedModels = models?.settings.workspaces[name] ?? {};
  const modelsDirty = modelDraft !== null && JSON.stringify(modelDraft) !== JSON.stringify(savedModels);
  const fallbacksDirty = savedFallbacks !== null && fallbackDraft !== null && JSON.stringify(fallbackDraft) !== JSON.stringify(savedFallbacks);
  const savedAutomation = intake ? toAutomationDraft(intake, name) : null;
  const shownAutomation = automation ?? savedAutomation;
  const automationDirty = automation !== null && savedAutomation !== null
    && (automation.assess !== savedAutomation.assess || (automation.assess && automation.autoApprove) !== savedAutomation.autoApprove);
  const adoDirty = JSON.stringify(ado) !== JSON.stringify(adoInitial);
  const profileChanges = profilePatch(profileInitial, profile);
  const overridesDirty = AGENT_PROMPT_FIELDS.some((f) => (overrides[f.key] ?? '').trim() !== (base.overrides[f.key] ?? '').trim());

  const changes: string[] = [];
  if (repoPath !== base.repoPath) changes.push('Repo path');
  if (pat.trim() !== '') changes.push('Git PAT');
  if (verifyCommand !== base.verifyCommand) changes.push('Verify command');
  if (baseInstall !== base.baseInstall) changes.push('Install command for the base run');
  if (policy !== base.policy) changes.push('Engineering policy');
  for (const k of Object.keys(profileChanges) as (keyof ProfilePatch)[]) changes.push(PROFILE_FIELD_LABEL[k]);
  if (modelsDirty) changes.push('Agent models');
  if (fallbacksDirty) changes.push('When quota runs out');
  if (overridesDirty) changes.push('Prompt overrides');
  if (automationDirty) changes.push('Automation');
  if (adoDirty) changes.push('Work items');
  const dirty = changes.length > 0;

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const check = () => {
    setChecking(true);
    return onCheck(name).catch((e: Error) => setErr(e.message)).finally(() => setChecking(false));
  };

  const discard = () => {
    setRepoPath(base.repoPath); setPolicy(base.policy); setVerifyCommand(base.verifyCommand); setBaseInstall(base.baseInstall); setOverrides(base.overrides);
    setPat(''); setAdo(adoInitial); setProfile(profileInitial); setModelDraft(null); setFallbackDraft(null); setAutomation(null); setErr(null);
  };

  const handleSave = async () => {
    setSaving(true);
    setErr(null);
    const body: Parameters<typeof api.updateWorkspace>[1] = { policy, verifyCommand };
    if (baseInstall !== base.baseInstall) body.baseInstallCommand = baseInstall;
    if (repoPath.trim() !== '') body.repoPath = repoPath.trim();
    if (pat.trim() !== '') body.pat = pat.trim();
    if (overridesDirty) {
      body.promptOverrides = Object.fromEntries(
        AGENT_PROMPT_FIELDS.map((f) => [f.key, (overrides[f.key] ?? '').trim()] as const).filter(([, v]) => v !== ''),
      );
    }
    if (adoDirty) body.adoSync = fromDraft(ado);
    Object.assign(body, profileChanges);
    try {
      // the model and intake documents are board-wide: re-read each and change only this workspace's part
      if (modelsDirty && models) {
        const fresh = await api.getAgentModels();
        setModels(await api.setAgentModels({ global: fresh.settings.global, workspaces: { ...fresh.settings.workspaces, [name]: modelDraft! } }));
        setModelDraft(null);
      }
      if (fallbacksDirty && savedFallbacks !== null && fallbackDraft) {
        const res = await api.setQuotaFallbacks(name, fallbackDraft);
        setSavedFallbacks(res.fallbacks[name] ?? []);
        setFallbackDraft(null);
      }
      if (automationDirty && automation) {
        const fresh = await api.getIntakeSettings();
        setIntake(await api.setIntakeSettings(applyAutomation(fresh, name, automation)));
        setAutomation(null);
      }
      const workspaceDirty = repoPath !== base.repoPath || pat.trim() !== '' || verifyCommand !== base.verifyCommand
        || baseInstall !== base.baseInstall || policy !== base.policy || Object.keys(profileChanges).length > 0
        || overridesDirty || adoDirty;
      if (!workspaceDirty) { onSaved(); return; }
      await api.updateWorkspace(name, body);
      if (body.pat !== undefined) void check();
      setPat('');
      const savedOverrides = overridesOf(Object.fromEntries(Object.entries(overrides).map(([k, v]) => [k, v.trim()])));
      setBase({ repoPath: body.repoPath ?? base.repoPath, policy, verifyCommand, baseInstall, overrides: savedOverrides });
      setRepoPath(body.repoPath ?? base.repoPath);
      setOverrides(savedOverrides);
      const savedProfile = normalizeProfileDraft(profile);
      setProfileInitial(savedProfile);
      setProfile(savedProfile);
      if (adoDirty) {
        const savedAdo = toDraft(fromDraft(ado));
        setAdoInitial(savedAdo);
        setAdo(savedAdo);
      }
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const clearPat = () => {
    setSaving(true);
    setErr(null);
    api.updateWorkspace(name, { pat: null })
      .then(() => { setPat(''); onSaved(); })
      .catch((e: Error) => setErr(e.message))
      .finally(() => setSaving(false));
  };

  const runDiagnose = () => {
    setDiagnosing(true);
    setDiagnoseErr(null);
    api.diagnoseWorkspace(name)
      .then(setDiagnosis)
      .catch((e: Error) => { setDiagnosis(null); setDiagnoseErr(e.message); })
      .finally(() => setDiagnosing(false));
  };

  const remote = workspace.remote;
  const origin = originText(remote);
  const scopes = tokenScopes(remote, ado.enabled, profile.publishVerificationStatus === 'on');
  const ciLabel = { '': 'any red check', legacy: 'any red check', required: 'required checks only', none: 'CI ignored' }[profileInitial.ciMode];
  const access =
    credential?.state === 'failing' ? { tone: 'bad', text: 'PAT rejected · work is held' }
    : credential?.state === 'expiring' ? { tone: 'warn', text: `PAT expires in ${credential.expiresInDays}d` }
    : workspace.hasPat ? { tone: 'ok', text: 'PAT set' }
    : { tone: 'warn', text: "No PAT · uses this machine's git login" };
  const cards: { section: WorkspaceSection; title: string; tone: string; text: string }[] = [
    { section: 'access', title: 'Access', ...access },
    { section: 'gate', title: 'Quality gate', tone: base.verifyCommand ? 'ok' : 'warn', text: `${base.verifyCommand ? 'Verify set' : 'No verify command'} · ${ciLabel}` },
    {
      section: 'delivery', title: 'Delivery', tone: 'ok',
      text: `${profileInitial.createPullRequests === 'off' ? 'You open PRs' : 'Watcher opens PRs'}${workspace.profile?.baseBranch.value ? ` → ${workspace.profile.baseBranch.value}` : ''}`,
    },
    {
      section: 'automation', title: 'Automation', tone: 'neutral',
      text: `${savedAutomation ? `Intake ${savedAutomation.assess ? 'on' : 'off'}` : 'Intake …'} · import ${adoInitial.enabled ? 'on' : 'off'}`,
    },
  ];
  const promptCount = AGENT_PROMPT_FIELDS.filter((f) => (base.overrides[f.key] ?? '') !== '').length;

  return (
    <div className="af-wsp-form">
      <header className="af-wsp-head">
        <div className="af-wsp-title">
          <span className="af-ws-dot" style={{ background: wsColor(workspaces, name) }}></span>
          <h2>{name}</h2>
          {remote && <span className="af-src detected">{remote.provider === 'azdo' ? 'Azure DevOps' : 'GitHub'}</span>}
          <span className="grow"></span>
          <button type="button" className="af-mini" onClick={runDiagnose} disabled={diagnosing}
            title="Read-only check of the repo path, origin, base branch, tools, verify command and credentials">
            {diagnosing ? 'Diagnosing…' : 'Run diagnose'}
          </button>
        </div>
        <div className="af-wsp-sub mono">
          {workspace.repoPath}{origin ? ` · ${origin}` : ''} · {taskCount} {taskCount === 1 ? 'task' : 'tasks'}
        </div>
        {diagnoseErr && <div className="af-err">{diagnoseErr}</div>}
        {diagnosis && (
          <ul className="af-wsp-diag">
            {diagnosis.checks.map((c) => {
              const s = STATUS_ICON[c.status];
              return (
                <li key={c.id} data-testid="diagnostic-row" data-status={c.status}>
                  <span className={`ic ${c.status}`} title={s.title} aria-label={s.title}>{s.icon}</span>
                  <b>{c.label}</b>
                  <span>{c.reason}{c.detail ? <> — <span className="mono">{c.detail}</span></> : null}</span>
                </li>
              );
            })}
          </ul>
        )}
        <div className="af-wsp-cards">
          {cards.map((c) => (
            <a key={c.section} href={`#${sectionId(c.section)}`} className={`af-wsp-card ${c.tone}`}
              onClick={(e) => { e.preventDefault(); scrollTo(c.section); }}>
              <span className="t">{c.title}</span>
              <span className="v">{c.text}</span>
            </a>
          ))}
        </div>
      </header>

      <nav className="af-wsp-secnav" aria-label="Sections">
        {WORKSPACE_SECTIONS.map((s) => (
          <a key={s.id} href={`#${sectionId(s.id)}`} onClick={(e) => { e.preventDefault(); scrollTo(s.id); }}>{s.label}</a>
        ))}
      </nav>

      <Section id="repository" title="Repository" help="Where agents create task worktrees, and the branch PRs target and diffs compare against.">
        <div className="af-wsf">
          <label htmlFor={`ws-${workspace.id}-path`} className="af-wsf-label">Repo path</label>
          <input id={`ws-${workspace.id}-path`} type="text" className="mono" value={repoPath} onChange={(e) => setRepoPath(e.target.value)} placeholder="/absolute/path/to/repo" />
          <div className="af-wsf-hint">Absolute path to the workspace's git repo on the board's machine.</div>
        </div>
        <BaseBranchField workspace={workspace} draft={profile} onChange={setProfile} />
      </Section>

      <Section id="access" title="Access" help="The token used to push, verify and talk to the git host. Without one, this machine's git login is used.">
        <div className="af-wsf">
          <div className="af-wsf-head">
            <label htmlFor={`ws-${workspace.id}-pat`} className="af-wsf-label">Git PAT</label>
            <span className={workspace.hasPat ? 'af-pat-state set' : 'af-pat-state'}>{workspace.hasPat ? 'set ✓' : 'not set'}</span>
            <CredentialBadge credential={credential} />
          </div>
          <div className="af-wsf-row">
            <input id={`ws-${workspace.id}-pat`} type="password" value={pat} onChange={(e) => setPat(e.target.value)} autoComplete="off"
              placeholder={workspace.hasPat ? 'Enter a new PAT to replace the stored one' : 'Paste a personal access token'} />
            <button type="button" className="af-mini" onClick={() => void check()} disabled={checking} title="Test the workspace's git credential against the host now">
              {checking ? 'Checking…' : 'Check now'}
            </button>
            {workspace.hasPat && (
              <button type="button" className="af-mini danger" onClick={clearPat} disabled={saving} title="Remove the stored PAT (fall back to env vars)">Clear</button>
            )}
          </div>
        </div>
        {scopes ? (
          <div className="af-wsf">
            <span className="af-wsf-label">Scopes this workspace needs</span>
            <ul className="af-wsp-scopes" aria-label="Token scopes">
              {scopes.map((s) => (
                <li key={s.label} data-needed={String(s.needed)}>
                  <span className="ic">{s.needed ? '✓' : '○'}</span>{s.label} <span className="why">— {s.needed ? s.why : `only for ${s.why}`}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="af-wsf-hint">The origin is not on GitHub or Azure DevOps, so no PRs are opened or watched here.</div>
        )}
      </Section>

      <Section id="gate" title="Quality gate" help="What an implementation must pass before review, and which CI results count on its PR.">
        <div className="af-wsf">
          <div className="af-wsf-head">
            <label htmlFor={`ws-${workspace.id}-verify`} className="af-wsf-label">Verify command</label>
            <SourceBadge kind={workspace.verifyCommand ? 'set' : 'unset'} testId="source-verifyCommand" />
          </div>
          <textarea id={`ws-${workspace.id}-verify`} className="mono" rows={2} value={verifyCommand}
            onChange={(e) => setVerifyCommand(e.target.value.replace(/\r?\n/g, ' '))}
            onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
            placeholder="e.g. dagger --progress=plain call ci or npm test && npm run build" />
          <div className="af-wsf-hint">Must pass in the task worktree before an implementation is submitted. One command line.</div>
        </div>
        <div className="af-wsf">
          <div className="af-wsf-head">
            <label htmlFor={`ws-${workspace.id}-base-install`} className="af-wsf-label">Install command for the base run</label>
            <SourceBadge kind={workspace.baseInstallCommand ? 'set' : 'unset'} />
          </div>
          <input id={`ws-${workspace.id}-base-install`} className="mono" value={baseInstall} onChange={(e) => setBaseInstall(e.target.value)} placeholder="e.g. npm ci" />
          <div className="af-wsf-hint">When the verify command fails, it is tried on the base commit in a new, empty folder. This command runs there first and is needed for the base run. If the verify command installs by itself, enter a harmless command such as <code>git --version</code>.</div>
        </div>
        <div className="af-wsf">
          <div className="af-wsf-head">
            <label htmlFor={`ws-${workspace.id}-policy`} className="af-wsf-label">Engineering policy</label>
            <SourceBadge kind={workspace.policy ? 'set' : 'unset'} />
          </div>
          <textarea id={`ws-${workspace.id}-policy`} rows={3} value={policy} onChange={(e) => setPolicy(e.target.value)}
            placeholder="e.g. All new code is TDD. Public APIs need doc comments. No new deps without a note." />
          <div className="af-wsf-hint">Given to every worker and reviewer in this workspace.</div>
        </div>
        <CiGateFields workspace={workspace} draft={profile} onChange={setProfile} />
      </Section>

      <Section id="delivery" title="Delivery" help="How an implementation becomes a pull request and gets merged.">
        <PrCreationField workspace={workspace} draft={profile} onChange={setProfile} />
        <div className="af-wsf-hint">Merging is set in the watcher config: on GitHub it merges once the PR is ready (not a draft) and checks pass on the approved head.</div>
      </Section>

      <Section id="agents" title="Agents" help="Models and prompts for this workspace. Anything not overridden comes from the board's global settings.">
        <WorkerHostField workspace={workspace} draft={profile} onChange={setProfile} hosts={hosts} />
        {models ? <WorkspaceAgentModels view={models} draft={modelDraft ?? savedModels} onChange={setModelDraft}
          fallbacks={savedFallbacks === null ? null : (fallbackDraft ?? savedFallbacks)} fallbacksError={fallbacksErr} fallbacksDisabled={saving}
          onRetryFallbacks={loadFallbacks} onFallbacksChange={(next) => { if (!saving) setFallbackDraft(next); }} /> : <div className="af-wsf-hint">Loading model settings…</div>}
        <details className="af-wsp-prompts">
          <summary>Prompt overrides — {promptCount} of {AGENT_PROMPT_FIELDS.length} set · blank uses the global prompt</summary>
          {AGENT_PROMPT_FIELDS.map((f) => (
            <div key={f.key} className="af-wsf">
              <label className="af-wsf-label" htmlFor={`ws-${workspace.id}-prompt-${f.key}`}>{f.label}</label>
              <textarea id={`ws-${workspace.id}-prompt-${f.key}`} aria-label={`override ${f.label}`} rows={2} value={overrides[f.key] ?? ''}
                onChange={(e) => setOverrides((prev) => ({ ...prev, [f.key]: e.target.value }))} placeholder="(inherit global default)" />
            </div>
          ))}
        </details>
      </Section>

      <Section id="automation" title="Automation" help="Task Intelligence for this workspace. Its thresholds are board-wide, in the Task Intelligence panel.">
        <WorkspaceAutomationSection settings={intake} error={intakeError} draft={shownAutomation} onChange={setAutomation} />
      </Section>

      <Section id="items" title="Work items" help="Import Azure DevOps work items as tasks and write their state back.">
        <AdoSyncSection workspace={workspace} draft={ado} onChange={setAdo} />
      </Section>

      {dirty && (
        <section className={'af-wsp-savebar' + (switchBlocked ? ' blocked' : '')} aria-label="Unsaved changes">
          <span className="msg">
            {switchBlocked && <b>Save or discard your changes to {name} first. </b>}
            <b>{changes.length} unsaved {changes.length === 1 ? 'change' : 'changes'}</b>
            <span className="list"> — {changes.join(', ')}</span>
          </span>
          {err && <span className="af-err">{err}</span>}
          <button type="button" className="af-mini" onClick={discard} disabled={saving}>Discard</button>
          <button type="button" className="af-btn-primary" onClick={() => void handleSave()}
            disabled={saving || !workspaceModelsValid(modelDraft ?? savedModels, fallbackDraft)}>
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </section>
      )}
      {!dirty && err && <div className="af-err" role="alert">{err}</div>}
    </div>
  );
}
