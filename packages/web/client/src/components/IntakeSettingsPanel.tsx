import { useEffect, useMemo, useState } from 'react';
import type { IntakeSettings, Workspace } from '../types.js';
import { api } from '../api.js';
import { Modal } from './Modal.js';

// every field counts as an edit; workspace order doesn't
const comparable = (s: IntakeSettings) => JSON.stringify({ ...s, workspaces: [...s.workspaces].sort(), autoApproveWorkspaces: [...s.autoApproveWorkspaces].sort() });

const QUEUE_GATE_HELP: Record<IntakeSettings['queueGate'], string> = {
  block: "A flagged task can't be queued until it is edited and re-assessed without flags.",
  acknowledge: 'Queueing a flagged task asks you to acknowledge its flags first.',
  off: 'Flags are advisory only; any task can be queued.',
};

function SwitchRow({ label, help, checked, dimmed, onToggle }: {
  label: string;
  help: string;
  checked: boolean;
  dimmed: boolean;
  onToggle: () => void;
}) {
  return (
    <div className={'af-intake-row' + (dimmed ? ' dim' : '')}>
      <div className="txt">
        <div className="lbl">{label}</div>
        <p className="af-intake-help">{help}</p>
      </div>
      <button className="af-intake-switch" role="switch" aria-checked={checked} aria-label={label} onClick={onToggle} />
    </div>
  );
}

function SegmentedControl<T extends string>({ ariaLabel, value, options, onChange }: {
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="af-dt-seg" role="group" aria-label={ariaLabel}>
      {options.map((opt) => (
        <button key={opt.value} aria-pressed={value === opt.value} onClick={() => onChange(opt.value)}>
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function IntakeSettingsPanel({ workspaces, onSaved, onClose }: { workspaces: Workspace[]; onSaved: () => void; onClose: () => void }) {
  const [saved, setSaved] = useState<IntakeSettings | null>(null);
  const [settings, setSettings] = useState<IntakeSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  useEffect(() => {
    void api.getIntakeSettings().then((s) => { setSaved(s); setSettings(s); }).catch((e: Error) => setError(e.message));
  }, []);

  // Saved opt-ins first, then alphabetical. Ordered by the SAVED selection so tiles never jump under the cursor while editing.
  const ordered = useMemo(() => {
    const optedIn = new Set(saved?.workspaces ?? []);
    return workspaces.map((w) => w.name).sort((a, b) =>
      optedIn.has(a) === optedIn.has(b) ? a.localeCompare(b) : optedIn.has(a) ? -1 : 1);
  }, [workspaces, saved]);

  const loaded = settings !== null && saved !== null;
  const off = settings?.mode === 'off';
  const dirty = loaded && comparable(settings) !== comparable(saved);
  const query = filter.trim().toLowerCase();
  const shown = ordered.filter((name) => name.toLowerCase().includes(query));

  const patch = (next: Partial<IntakeSettings>) => { if (settings) setSettings({ ...settings, ...next }); };
  const setWorkspaces = (names: string[]) => {
    if (!settings) return;
    // auto-approve needs an assessment, so a workspace Task Intelligence stops assessing leaves it too
    setSettings({ ...settings, workspaces: names, autoApproveWorkspaces: settings.autoApproveWorkspaces.filter((w) => names.includes(w)) });
  };
  const toggleAutoApprove = (name: string) => {
    if (!settings) return;
    const list = settings.autoApproveWorkspaces;
    setSettings({ ...settings, autoApproveWorkspaces: list.includes(name) ? list.filter((w) => w !== name) : [...list, name] });
  };
  const assessed = settings ? ordered.filter((name) => settings.workspaces.includes(name)) : [];

  return (
    <Modal
      className="af-intake-modal"
      ariaLabel={loaded ? 'Task Intelligence settings' : error ? 'Task Intelligence settings error' : 'Loading Task Intelligence settings'}
      onClose={onClose}
    >
      <div className="af-intake-mhead">
        <div>
          <h3>Task Intelligence</h3>
          {loaded && (
            <p>Scores each task's readiness, complexity and risk before an agent claims it. Optionally it keeps flagged tasks out of the queue and skips the spec for simple tasks.</p>
          )}
        </div>
        <button className="af-x" onClick={onClose} aria-label="Close">✕</button>
      </div>

      {!loaded ? (
        <div className="af-intake-body">{error ?? 'Loading intake settings…'}</div>
      ) : (
        <>
          <div className="af-intake-body">
            <div className="af-intake-row">
              <div className="txt">
                <div className="lbl">Mode</div>
                <p className="af-intake-help">{off
                  ? 'Off — no task text leaves the board and nothing is assessed. Your workspace selection is kept.'
                  : 'Advisory colours task cards and records every assessment in the activity log.'}</p>
              </div>
              <SegmentedControl
                ariaLabel="Mode"
                value={settings.mode}
                options={[{ value: 'off', label: 'Off' }, { value: 'advisory', label: 'Advisory' }]}
                onChange={(mode) => patch({ mode })}
              />
            </div>

            <div className={'af-intake-ws' + (off ? ' dim' : '')}>
              <div className="af-intake-wshead">
                <span className="lbl">Workspaces</span>
                <span className="af-intake-count"><b>{settings.workspaces.length}</b> of {workspaces.length} opted in</span>
              </div>
              <p className="af-intake-help">Task text is sent to the assessment provider only for the workspaces you opt in here.</p>
              <div className="af-intake-tools">
                <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter workspaces…" aria-label="Filter workspaces" />
                <button className="af-intake-link" onClick={() => setWorkspaces(workspaces.map((w) => w.name))}>Select all</button>
                <button className="af-intake-link" onClick={() => setWorkspaces([])}>Clear</button>
              </div>
              <div className="af-intake-grid">
                {shown.map((name) => {
                  const checked = settings.workspaces.includes(name);
                  return (
                    <label key={name} className={'af-intake-opt' + (checked ? ' sel' : '')} title={name}>
                      <input
                        type="checkbox"
                        aria-label={name}
                        checked={checked}
                        onChange={(e) => setWorkspaces(e.target.checked ? [...settings.workspaces, name] : settings.workspaces.filter((x) => x !== name))}
                      />
                      <span className="box" aria-hidden="true">✓</span>
                      <span className="nm">{name}</span>
                    </label>
                  );
                })}
                {shown.length === 0 && <div className="af-intake-none">No workspace matches “{filter}”.</div>}
              </div>
            </div>

            <SwitchRow
              label="Send workspace policy"
              help="Include each workspace's engineering policy text with the task, so the assessment can judge it against your standards."
              checked={settings.sendWorkspacePolicy}
              dimmed={off}
              onToggle={() => patch({ sendWorkspacePolicy: !settings.sendWorkspacePolicy })}
            />

            <SwitchRow
              label="Skip spec for simple tasks"
              help={`A queued task assessed as simple goes straight to implementation, and the worker writes its acceptance criteria. Spec-stage tasks wait for the assessment (up to ${settings.maxHoldMinutes} min) before a worker starts.`}
              checked={settings.skipSpec}
              dimmed={off}
              onToggle={() => patch({ skipSpec: !settings.skipSpec })}
            />
            {settings.skipSpec && (
              <div className={'af-intake-simple' + (off ? ' dim' : '')} role="group" aria-label="Simple means at most">
                <span className="lbl">Simple means</span>
                <SegmentedControl
                  ariaLabel="Highest complexity"
                  value={settings.skipSpecMaxComplexity}
                  options={[{ value: 'trivial', label: 'Trivial' }, { value: 'small', label: 'Up to small' }]}
                  onChange={(skipSpecMaxComplexity) => patch({ skipSpecMaxComplexity })}
                />
                <label>
                  risk at most
                  <select aria-label="Highest risk" value={settings.skipSpecMaxRisk} onChange={(e) => patch({ skipSpecMaxRisk: e.target.value as IntakeSettings['skipSpecMaxRisk'] })}>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                  </select>
                </label>
                <label>
                  ready at least
                  <input
                    type="number" min={0} max={100} step={5} aria-label="Minimum readiness %"
                    value={Math.round(settings.skipSpecMinReadiness * 100)}
                    onChange={(e) => patch({ skipSpecMinReadiness: Math.min(100, Math.max(0, Number(e.target.value) || 0)) / 100 })}
                  />
                  %
                </label>
              </div>
            )}

            <div className={'af-intake-row' + (off ? ' dim' : '')}>
              <div className="txt">
                <div className="lbl">Auto-approve clean implementation reviews</div>
                <p className="af-intake-help">
                  In the workspaces you pick, an implementation review approves itself when the AI review found nothing,
                  every acceptance criterion is met, and the task is rated at or under the limits below. Approved work
                  opens a PR, and on GitHub the PR merges on its own once CI passes on the approved commit. High risk and
                  large or architectural work always waits for you.
                </p>
              </div>
            </div>
            <div className={'af-intake-simple' + (off ? ' dim' : '')}>
              <div className="af-intake-chips" role="group" aria-label="Auto-approve workspaces">
                {assessed.map((name) => (
                  <button key={name} className="af-intake-chip" aria-pressed={settings.autoApproveWorkspaces.includes(name)} onClick={() => toggleAutoApprove(name)}>{name}</button>
                ))}
                {assessed.length === 0 && <span className="af-intake-none">Opt a workspace in above first.</span>}
              </div>
            </div>
            <div className={'af-intake-simple' + (off ? ' dim' : '')} role="group" aria-label="Auto-approve at most">
              <span className="lbl">Approve when</span>
              <SegmentedControl
                ariaLabel="Auto-approve highest complexity"
                value={settings.autoApproveMaxComplexity}
                options={[
                  { value: 'trivial', label: 'Trivial' },
                  { value: 'small', label: 'Up to small' },
                  { value: 'medium', label: 'Up to medium' },
                ]}
                onChange={(autoApproveMaxComplexity) => patch({ autoApproveMaxComplexity })}
              />
              <label>
                risk at most
                <select aria-label="Auto-approve highest risk" value={settings.autoApproveMaxRisk} onChange={(e) => patch({ autoApproveMaxRisk: e.target.value as IntakeSettings['autoApproveMaxRisk'] })}>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                </select>
              </label>
            </div>

            <div className={'af-intake-row' + (off ? ' dim' : '')}>
              <div className="txt">
                <div className="lbl">Queueing flagged tasks</div>
                <p className="af-intake-help">{QUEUE_GATE_HELP[settings.queueGate]}</p>
              </div>
              <SegmentedControl
                ariaLabel="Queueing flagged tasks"
                value={settings.queueGate}
                options={[
                  { value: 'off', label: 'Allow' },
                  { value: 'acknowledge', label: 'Acknowledge' },
                  { value: 'block', label: 'Block' },
                ]}
                onChange={(queueGate) => patch({ queueGate })}
              />
            </div>

            <SwitchRow
              label="Require a current assessment to queue"
              help="Also refuse tasks Task Intelligence hasn't assessed yet, must re-assess after an edit, or couldn't assess. Imported work items then wait in Backlog."
              checked={settings.queueRequiresAssessment}
              dimmed={off}
              onToggle={() => patch({ queueRequiresAssessment: !settings.queueRequiresAssessment })}
            />

            <SwitchRow
              label="Flag low readiness"
              help="Flag a task whose readiness (the weakest of outcome, scope and verifiability) is below the threshold."
              checked={settings.readinessNeedsAttention}
              dimmed={off}
              onToggle={() => patch({ readinessNeedsAttention: !settings.readinessNeedsAttention })}
            />
            {settings.readinessNeedsAttention && (
              <div className={'af-intake-simple' + (off ? ' dim' : '')}>
                <label>
                  readiness below
                  <input
                    type="number" min={0} max={100} step={5} aria-label="Flag readiness below %"
                    value={Math.round(settings.readinessThreshold * 100)}
                    onChange={(e) => patch({ readinessThreshold: Math.min(100, Math.max(0, Number(e.target.value) || 0)) / 100 })}
                  />
                  %
                </label>
              </div>
            )}

            <SwitchRow
              label="Flag architectural work"
              help="Flag implementation work rated architectural; it needs a reviewed spec first."
              checked={settings.architecturalNeedsAttention}
              dimmed={off}
              onToggle={() => patch({ architecturalNeedsAttention: !settings.architecturalNeedsAttention })}
            />

            <div className={'af-intake-row' + (off ? ' dim' : '')}>
              <div className="txt">
                <div className="lbl">Flag risk</div>
                <p className="af-intake-help">Flag a task whose impact if wrong is rated at or above this level.</p>
              </div>
              <select
                aria-label="Flag risk at or above"
                value={settings.riskAttentionLevel ?? ''}
                onChange={(e) => patch({ riskAttentionLevel: (e.target.value || null) as IntakeSettings['riskAttentionLevel'] })}
              >
                <option value="">never</option>
                <option value="low">low or higher</option>
                <option value="medium">medium or higher</option>
                <option value="high">high or higher</option>
                <option value="critical">critical</option>
              </select>
            </div>
          </div>

          <div className="af-intake-foot">
            {error && <span className="af-err">{error}</span>}
            {!error && dirty && <span className="af-intake-dirty">Unsaved changes</span>}
            <span className="sp" />
            <button className="af-mini" onClick={onClose}>Cancel</button>
            <button
              className="af-btn-primary"
              disabled={!dirty}
              onClick={() => api.setIntakeSettings(settings).then(() => { onSaved(); onClose(); }).catch((e: Error) => setError(e.message))}
            >
              Save
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
