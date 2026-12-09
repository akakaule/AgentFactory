import { useEffect, useState } from 'react';
import type { AgentModelsView, CredentialHealthView, Workspace, WorkspaceModelLayer } from '../types.js';
import { timeAgo } from '../time.js';
import { api } from '../api.js';
import { wsColor } from '../wsColor.js';
import { AGENT_PROMPT_FIELDS } from '../agentPromptMeta.js';
import { AdoSyncSection, toDraft, fromDraft, type AdoSyncDraft } from './AdoSyncSection.js';
import { WorkspaceAgentModels, workspaceModelsValid } from './WorkspaceAgentModels.js';
import { RepoProfileSection, toProfileDraft, profilePatch, normalizeProfileDraft, type ProfileDraft } from './RepoProfileSection.js';
import { useEscapeToClose } from '../useEscapeToClose.js';

interface Props {
  workspaces: Workspace[];
  focusWorkspace?: string | null; // edit mode: show only this workspace (falls back to the full list if unknown)
  onCreated: () => void;
  onClose: () => void;
  credentials?: CredentialHealthView[]; // last recorded git-credential check per workspace
  onCredentialCheck?: (workspace: string) => Promise<void>; // probe now and refresh `credentials`
}

/** The PAT's last check: works / expiring / rejected / couldn't check (with the detail as the title). */
function CredentialBadge({ credential }: { credential: CredentialHealthView | undefined }) {
  if (!credential) return null;
  const [cls, text] =
    credential.state === 'ok' ? ['ok', `works · checked ${timeAgo(credential.checkedAt)}`]
    : credential.state === 'expiring' ? ['expiring', `works · expires in ${credential.expiresInDays}d`]
    : credential.state === 'failing' ? ['failing', `rejected since ${new Date(credential.failingSince ?? credential.checkedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`]
    : ['unreachable', `couldn't check · ${timeAgo(credential.checkedAt)}`];
  return <span className={`af-cred-badge ${cls}`} title={credential.error ?? undefined}>{text}</span>;
}

/** One workspace row with inline editing of its repo path, engineering-discipline fields, PAT, and
 *  agent model overrides (`models` = the board's model settings, loaded once by the modal). */
function WorkspaceItem({ workspace, dot, onSaved, models, onModelsSaved, credential, onCheck }: {
  workspace: Workspace; dot: string; onSaved: () => void;
  models: AgentModelsView | null; onModelsSaved: (v: AgentModelsView) => void;
  credential: CredentialHealthView | undefined; onCheck: (workspace: string) => Promise<void>;
}) {
  const [checking, setChecking] = useState(false);
  const check = () => {
    setChecking(true);
    return onCheck(workspace.name).catch((e: Error) => setErr(e.message)).finally(() => setChecking(false));
  };
  const [repoPath, setRepoPath] = useState(workspace.repoPath);
  const [policy, setPolicy] = useState(workspace.policy ?? '');
  const [verifyCommand, setVerifyCommand] = useState(workspace.verifyCommand ?? '');
  // The PAT is write-only: we never receive its value, only workspace.hasPat. An empty input means
  // "leave it unchanged"; a typed value replaces it. Clearing is a separate explicit action.
  const [pat, setPat] = useState('');
  const po = workspace.promptOverrides ?? {}; // guard: some fixtures/old payloads omit it
  // per-workspace agent prompt overrides (blank field = inherit the global default)
  const [overrides, setOverrides] = useState<Record<string, string>>(
    () => Object.fromEntries(AGENT_PROMPT_FIELDS.map((f) => [f.key, po[f.key] ?? ''])),
  );
  // Azure DevOps work-item import settings (ADO origins only); sent only when the section changed
  const [adoInitial, setAdoInitial] = useState<AdoSyncDraft>(() => toDraft(workspace.adoSync));
  const [ado, setAdo] = useState<AdoSyncDraft>(adoInitial);
  // repository profile; only the fields the user changed are sent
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
    // empty string clears policy/verifyCommand (server normalises whitespace-only to null); the PAT
    // is only sent when the user typed a new one — omitted, it stays untouched (never accidentally cleared).
    // repoPath is a defining field: sent only when non-empty (it can never be blanked). promptOverrides
    // (replace-whole: blank fields drop → inherit the global) is sent only when the section changed.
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
    // agent model overrides ride the board-wide document: re-read it and send it whole with only this
    // workspace's entry replaced, so another row's or the global tab's save made meanwhile is
    // kept — the server drops an empty entry
    const saveModels = modelsDirty && models
      ? api.getAgentModels()
        .then((fresh) => api.setAgentModels({ global: fresh.settings.global, workspaces: { ...fresh.settings.workspaces, [workspace.name]: modelDraft! } }))
        .then((v) => { onModelsSaved(v); setModelDraft(null); })
      : Promise.resolve();
    saveModels
      .then(() => api.updateWorkspace(workspace.name, body))
      .then(() => {
        // a new PAT gets checked right away, so the badge says whether the host accepts it
        if (body.pat !== undefined) void check();
        setPat('');
        // the row stays mounted after a save: the saved profile is the new comparison baseline, so a
        // later edit (e.g. clearing a value just saved) still produces its patch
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
          placeholder="e.g. npm test && npm run build"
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

export function WorkspacesModal({ workspaces, focusWorkspace, onCreated, onClose, credentials = [], onCredentialCheck }: Props) {
  useEscapeToClose(onClose);
  const checkCredential = onCredentialCheck ?? ((ws: string) => api.checkCredential(ws).then(() => undefined));
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  // the board's agent model settings, shared by every row (each save replaces the whole document)
  const [models, setModels] = useState<AgentModelsView | null>(null);
  useEffect(() => { api.getAgentModels().then(setModels).catch(() => setModels(null)); }, []);

  const handleCreate = () => {
    const n = name.trim();
    const p = repoPath.trim();
    if (!n || !p) {
      setError('Name and repo path are required.');
      return;
    }
    api.createWorkspace({ name: n, repoPath: p })
      .then(() => {
        setName('');
        setRepoPath('');
        setError(null);
        onCreated();
      })
      .catch((e: Error) => setError(e.message));
  };

  // "Edit <ws>" from the switcher opens a single-workspace editor; "New workspace…" / manage opens the full list
  const focused = focusWorkspace ? workspaces.find((w) => w.name === focusWorkspace) : undefined;
  const shown = focused ? [focused] : workspaces;

  return (
    <div className="af-overlay">
      <div className="af-modal af-ws-modal" style={{ padding: '16px 20px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>{focused ? `Edit ${focused.name}` : 'Workspaces'}</h3>
          <button className="af-x" onClick={onClose}>✕</button>
        </div>

        <div style={{ margin: '12px 0' }}>
          {shown.map((w) => (
            <WorkspaceItem key={w.id} workspace={w} dot={wsColor(workspaces, w.name)} onSaved={onCreated} models={models} onModelsSaved={setModels}
              credential={credentials.find((c) => c.workspace === w.name)} onCheck={checkCredential} />
          ))}
        </div>

        {!focused && <>
        {error && <div className="af-err" style={{ marginBottom: '8px' }}>{error}</div>}
        <div style={{ display: 'flex', gap: '8px' }}>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="workspace-slug"
            style={{ flex: '0 0 160px', padding: '6px 10px' }}
          />
          <input
            type="text"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
            placeholder="Absolute repo path"
            style={{ flex: 1, padding: '6px 10px' }}
          />
          <button className="af-btn-primary" onClick={handleCreate}>
            Create workspace
          </button>
        </div>
        </>}
      </div>
    </div>
  );
}
