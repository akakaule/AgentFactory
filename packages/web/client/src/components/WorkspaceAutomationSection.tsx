import type { IntakeSettings } from '../types.js';
import { Switch } from './controls.js';

/** This workspace's Task Intelligence membership as the editor holds it. */
export interface AutomationDraft { assess: boolean; autoApprove: boolean }

export function toAutomationDraft(settings: IntakeSettings, workspace: string): AutomationDraft {
  return { assess: settings.workspaces.includes(workspace), autoApprove: settings.autoApproveWorkspaces.includes(workspace) };
}

const withMember = (list: string[], name: string, member: boolean): string[] =>
  member ? (list.includes(name) ? list : [...list, name]) : list.filter((w) => w !== name);

/**
 * `fresh` (the settings as just re-read) with only this workspace's membership changed. Auto-approve
 * needs an assessment, so a workspace that stops being assessed leaves auto-approve too.
 */
export function applyAutomation(fresh: IntakeSettings, workspace: string, draft: AutomationDraft): IntakeSettings {
  return {
    ...fresh,
    workspaces: withMember(fresh.workspaces, workspace, draft.assess),
    autoApproveWorkspaces: withMember(fresh.autoApproveWorkspaces, workspace, draft.assess && draft.autoApprove),
  };
}

/** Workspace settings › Automation: whether Task Intelligence assesses this workspace and may auto-approve in it.
 *  The thresholds stay board-wide, in the Task Intelligence panel. */
export function WorkspaceAutomationSection({ settings, error, draft, onChange }: {
  settings: IntakeSettings | null;
  error: string | null;
  draft: AutomationDraft | null;
  onChange: (d: AutomationDraft) => void;
}) {
  if (!settings || !draft) return <div className="af-wsf-hint">{error ? `Task Intelligence settings unavailable: ${error}` : 'Loading Task Intelligence settings…'}</div>;
  const off = settings.mode === 'off';
  return (
    <>
      <div className="af-wsf af-wsf-switch">
        <Switch label="Assess tasks here" checked={draft.assess}
          onToggle={() => onChange({ assess: !draft.assess, autoApprove: draft.assess ? false : draft.autoApprove })} />
        <div>
          <div className="af-wsf-label">Assess tasks here</div>
          <div className="af-wsf-hint">
            {off ? 'Task Intelligence is off for the whole board; this choice is kept for when it is turned on.'
              : `Scores each task's readiness, complexity and risk before an agent claims it. Queue gate: ${settings.queueGate}.`}
          </div>
        </div>
      </div>
      <div className="af-wsf af-wsf-switch">
        <Switch label="Auto-approve clean implementations" checked={draft.assess && draft.autoApprove} disabled={!draft.assess || off}
          onToggle={() => onChange({ ...draft, autoApprove: !draft.autoApprove })} />
        <div>
          <div className="af-wsf-label">Auto-approve clean implementations</div>
          <div className="af-wsf-hint">
            Approves an implementation when its AI review is clean and current and the assessment is at most
            {' '}{settings.autoApproveMaxRisk} risk and {settings.autoApproveMaxComplexity} complexity. A PR and CI still follow.
            {!draft.assess && ' Needs assessment turned on.'}
          </div>
        </div>
      </div>
    </>
  );
}
