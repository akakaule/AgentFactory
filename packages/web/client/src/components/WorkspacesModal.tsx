import { useEffect, useState } from 'react';
import type { AgentModelsView, CredentialHealthView, Workspace } from '../types.js';
import { api } from '../api.js';
import { wsColor } from '../wsColor.js';
import { Modal } from './Modal.js';
import { WorkspaceEditorRow } from './WorkspaceEditorRow.js';

interface Props {
  workspaces: Workspace[];
  focusWorkspace?: string | null; // edit mode: show only this workspace (falls back to the full list if unknown)
  onCreated: () => void;
  onClose: () => void;
  credentials?: CredentialHealthView[]; // last recorded git-credential check per workspace
  onCredentialCheck?: (workspace: string) => Promise<void>; // probe now and refresh `credentials`
}

export function WorkspacesModal({ workspaces, focusWorkspace, onCreated, onClose, credentials = [], onCredentialCheck }: Props) {
  const checkCredential = onCredentialCheck ?? ((ws: string) => api.checkCredential(ws).then(() => undefined));
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [error, setError] = useState<string | null>(null);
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

  const focused = focusWorkspace ? workspaces.find((w) => w.name === focusWorkspace) : undefined;
  const shown = focused ? [focused] : workspaces;
  const heading = focused ? `Edit ${focused.name}` : 'Workspaces';

  return (
    <Modal className="af-ws-modal" ariaLabel={heading} closeOnBackdropClick={false} onClose={onClose} style={{ padding: '16px 20px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>{heading}</h3>
        <button className="af-x" onClick={onClose}>✕</button>
      </div>

      <div style={{ margin: '12px 0' }}>
        {shown.map((w) => (
          <WorkspaceEditorRow
            key={w.id}
            workspace={w}
            dot={wsColor(workspaces, w.name)}
            onSaved={onCreated}
            models={models}
            onModelsSaved={setModels}
            credential={credentials.find((c) => c.workspace === w.name)}
            onCheck={checkCredential}
          />
        ))}
      </div>

      {!focused && (
        <>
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
        </>
      )}
    </Modal>
  );
}
