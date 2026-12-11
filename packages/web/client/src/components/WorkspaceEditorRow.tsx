import { useState } from 'react';
import type { AgentModelsView, CredentialHealthView, Workspace, WorkspaceModelLayer } from '../types.js';
import { shortDateTime, timeAgo } from '../time.js';
import { api } from '../api.js';
import { AGENT_PROMPT_FIELDS } from '../agentPromptMeta.js';
import { AdoSyncSection, toDraft, fromDraft, type AdoSyncDraft } from './AdoSyncSection.js';
import { WorkspaceAgentModels, workspaceModelsValid } from './WorkspaceAgentModels.js';
import { RepoProfileSection, toProfileDraft, profilePatch, normalizeProfileDraft, type ProfileDraft } from './RepoProfileSection.js';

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

export interface WorkspaceEditorRowProps {
  workspace: Workspace;
  dot: string;
  onSaved: () => void;
  models: AgentModelsView | null;
  onModelsSaved: (v: AgentModelsView) => void;
  credential: CredentialHealthView | undefined;
  onCheck: (workspace: string) => Promise<void>;
}

/** One workspace row with inline editing of its repo path, engineering-discipline fields, PAT, and
 *  agent model overrides (`models` = the board's model settings, loaded once by the modal). */
export function WorkspaceEditorRow({ workspace, dot, onSaved, models, onModelsSaved, credential, onCheck }: WorkspaceEditorRowProps) {
  const [checking, setChecking] = useState(false);
  const check = () => {
    setChecking(true);
    return onCheck(workspace.name).catch((e: Error) => setErr(e.message)).finally(() => setChecking(false));
  };
  const [repoPath, setRepoPath] = useState(workspace.repoPath);
  const [policy, setPolicy] = useState(workspace.policy ?? '');
  const [verifyCommand, setVerifyCommand] = useState(workspace.verifyCommand ?? '');
  const [pat, setPat] = useState('');
  const po = workspace.promptOverrides ?? {};
  const [overrides, setOverrides] = useState<Record<string, string>>(
    () => Object.fromEntries(AGENT_PROMPT_FIELDS.map((f) => [f.key, po[f.key] ?? ''])),
  );
  const [adoInitial, setAdoInitial] = useState<AdoSyncDraft>(() => toDraft(workspace.adoSync));
  const [ado, setAdo] = useState<AdoSyncDraft>(adoInitial);
  const [profileInitial, setProfileInitial] = useState<ProfileDraft>(() => toProfileDraft(workspace));
  const [profile, setProfile] = useState<ProfileDraft>(profileInitial);
  const savedModels = models?.settings.workspaces[workspace.name] ?? {};
  const [modelDraft, setModelDraft] = useState<WorkspaceModelLayer | null>(null);
  const modelsDirty = modelDraft !== null && JSON.stringify(modelDraft) !== JSON.stringify(savedModels);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const adoDirty = JSON.stringify(ado) !== JSON.stringify(adoInitial);
  const profileChanges = profilePatch(profileInitial, profile);
  const overridesDirty = AGENT_PROMPT_FIELDS.some((f) => (overrides[f.key] ?? '').trim() !== (po[f.key] ?? ''));
  const dirty =
    repoPath !== workspace.repoPath ||
    policy !== (workspace.policy ?? '') ||
    verifyCommand !== (workspace.verifyCommand ?? '') ||
    pat.trim() !== '' ||
    overridesDirty ||
    adoDirty ||
    Object.keys(profileChanges).length > 0 ||
    modelsDirty;

  const handleSave = () => {
    setSaving(true);
    setErr(null);
    const body: Parameters<typeof api.updateWorkspace>[1] = { policy, verifyCommand };
    if (repoPath.trim() !== '') body.repoPath = repoPath.trim();
    if (pat.trim() !== '') body.pat = pat.trim();
    if (overridesDirty) {
      body.promptOverrides = Object.fromEntries(
        AGENT_PROMPT_FIELDS.map((f) => [f.key, (overrides[f.key] ?? '').trim()] as const).filter(([, v]) => v !== ''),
      );
    }
    if (adoDirty) body.adoSync = fromDraft(ado);
    Object.assign(body, profileChanges);
    const saveModels = modelsDirty && models
      ? api.getAgentModels()
        .then((fresh) => api.setAgentModels({ global: fresh.settings.global, workspaces: { ...fresh.settings.workspaces, [workspace.name]: modelDraft! } }))
        .then((v) => { onModelsSaved(v); setModelDraft(null); })
      : Promise.resolve();
    saveModels
      .then(() => api.updateWorkspace(workspace.name, body))
      .then(() => {
        if (body.pat !== undefined) void check();
        setPat('');
        const saved = normalizeProfileDraft(profile);
        setProfileInitial(saved);
        setProfile(saved);
        if (adoDirty) {
          const savedAdo = toDraft(fromDraft(ado));
          setAdoInitial(savedAdo);
          setAdo(savedAdo);
        }
        onSaved();
      })
      .catch((e: Error) => setErr(e.message))
      .finally(() => setSaving(false));
  };

  const handleClearPat = () => {
    setSaving(true);
    setErr(null);
    api.updateWorkspace(workspace.name, { pat: null })
      .then(() => { setPat(''); onSaved(); })
      .catch((e: Error) => setErr(e.message))
      .finally(() => setSaving(false));
  };

  return (
    <div style={{ padding: '10px', margin: '0 -6px', borderBottom: '1px solid var(--line-soft)', borderRadius: '8px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
        <span className="af-ws-dot" style={{ background: dot }}></span>
        <span style={{ fontWeight: 600, minWidth: '120px' }}>{workspace.name}</span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px', paddingLeft: '22px' }}>
        <label style={{ fontSize: '12px', color: 'var(--ink-3)' }}>Repo path (absolute path to the workspace's git repo)</label>
        <input
          type="text"
          value={repoPath}
          onChange={(e) => setRepoPath(e.target.value)}
          placeholder="/absolute/path/to/repo"
          className="mono"
          style={{ padding: '6px 10px' }}
        />
        <label style={{ fontSize: '12px', color: 'var(--ink-3)' }}>Engineering policy (injected into every agent + reviewer)</label>
        <textarea
          value={policy}
          onChange={(e) => setPolicy(e.target.value)}
          placeholder="e.g. All new code is TDD. Public APIs need doc comments. No new deps without a note."
          rows={3}
          style={{ padding: '6px 10px', resize: 'vertical', fontFamily: 'inherit' }}
        />
        <label style={{ fontSize: '12px', color: 'var(--ink-3)' }}>Verify command (must pass before submit on the implementation stage)</label>
        <input
          type="text"
          value={verifyCommand}
          onChange={(e) => setVerifyCommand(e.target.value)}
          placeholder="e.g. dagger --progress=plain call ci or npm test && npm run build"
          style={{ padding: '6px 10px' }}
        />
        <label style={{ fontSize: '12px', color: 'var(--ink-3)' }}>
          Git PAT (used for push/verify; falls back to env if unset) —{' '}
          <span style={{ color: workspace.hasPat ? 'var(--ok, #16a34a)' : 'var(--ink-3)' }}>
            {workspace.hasPat ? 'set ✓' : 'not set'}
          </span>{' '}
          <CredentialBadge credential={credential} />
        </label>
        <div style={{ display: 'flex', gap: '8px' }}>
          <input
            type="password"
            value={pat}
            onChange={(e) => setPat(e.target.value)}
            placeholder={workspace.hasPat ? 'Enter a new PAT to replace the stored one' : 'Paste a personal access token'}
            autoComplete="off"
            style={{ flex: 1, padding: '6px 10px' }}
          />
          <button className="af-mini" onClick={() => void check()} disabled={checking} title="Test the workspace's git credential against the host now">
            {checking ? 'Checking…' : 'Check now'}
          </button>
          {workspace.hasPat && (
            <button className="af-mini danger" onClick={handleClearPat} disabled={saving} title="Remove the stored PAT (fall back to env vars)">
              Clear
            </button>
          )}
        </div>
        <details style={{ marginTop: '2px' }}>
          <summary style={{ fontSize: '12px', color: 'var(--ink-3)', cursor: 'pointer' }}>
            Agent prompt overrides{Object.keys(po).length ? ` (${Object.keys(po).length} set)` : ''} — blank inherits the global default
          </summary>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' }}>
            {AGENT_PROMPT_FIELDS.map((f) => (
              <div key={f.key} style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                <label style={{ fontSize: '12px', color: 'var(--ink-3)' }}>{f.label}</label>
                <textarea
                  aria-label={`override ${f.label}`}
                  value={overrides[f.key] ?? ''}
                  onChange={(e) => setOverrides((prev) => ({ ...prev, [f.key]: e.target.value }))}
                  placeholder="(inherit global default)"
                  rows={2}
                  style={{ padding: '6px 10px', resize: 'vertical', fontFamily: 'inherit' }}
                />
              </div>
            ))}
          </div>
        </details>
        <RepoProfileSection workspace={workspace} draft={profile} onChange={setProfile} />
        {models && <WorkspaceAgentModels view={models} draft={modelDraft ?? savedModels} onChange={setModelDraft} />}
        <AdoSyncSection workspace={workspace} draft={ado} onChange={setAdo} />
        {err && <div className="af-err">{err}</div>}
        <div>
          <button className="af-btn-primary" onClick={handleSave} disabled={!dirty || saving || (modelDraft !== null && !workspaceModelsValid(modelDraft))}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}
