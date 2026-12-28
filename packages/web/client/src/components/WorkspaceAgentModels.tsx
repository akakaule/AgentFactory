import type { AgentModelsView, ModelProfile, ReportedProfile, WorkspaceModelLayer } from '../types.js';
import {
  MAX_QUOTA_FALLBACKS, MAX_REVIEWERS, ROLE_LABEL, describeProfile, fallbackListError, fileDefault, getRole, modelIdError, nextEngine, reviewerListError, toProfile, withRole,
  type ProfileRole,
} from '../agentModelMeta.js';
import { ModelProfileEditor } from './ModelProfileEditor.js';

const STEPS = 5; // spec, implementation, review, visualization, feedback evaluator

/** Workspace settings › Agents › models: per-role overrides of the board's global model settings. A
 *  review override is the WHOLE reviewer list (decision 5); ticking it copies the global list. */
export function WorkspaceAgentModels({ view, draft, onChange, fallbacks, fallbacksError, fallbacksDisabled, onRetryFallbacks, onFallbacksChange }: {
  view: AgentModelsView;
  draft: WorkspaceModelLayer;
  onChange: (next: WorkspaceModelLayer) => void;
  fallbacks?: ModelProfile[] | null | undefined;
  fallbacksError?: string | null | undefined;
  fallbacksDisabled?: boolean | undefined;
  onRetryFallbacks?: (() => void) | undefined;
  onFallbacksChange?: ((next: ModelProfile[]) => void) | undefined;
}) {
  const global = view.settings.global;
  const catalog = view.catalog;

  // what the workspace inherits for a role: the board global, else the config files' default
  const inherited = (role: ProfileRole): { profile: ModelProfile; text: string } => {
    const g = getRole(global, role);
    if (g) return { profile: g, text: describeProfile(g, catalog) };
    const d = fileDefault(view.defaults, role);
    if (d.kind === 'one') { const p = toProfile(d.value as ReportedProfile); return { profile: p, text: `${describeProfile(p, catalog)} (config file)` }; }
    return { profile: { engine: 'claude' }, text: d.kind === 'varies' ? 'config files (varies by supervisor)' : 'config file' };
  };
  const inheritedReviewers = (): { list: ModelProfile[]; text: string } => {
    if (global.reviewers) return { list: global.reviewers, text: global.reviewers.map((p) => describeProfile(p, catalog)).join(' + ') };
    const d = fileDefault(view.defaults, 'reviewers');
    if (d.kind === 'one') {
      const list = (d.value as ReportedProfile[]).map(toProfile);
      return { list, text: `${list.map((p) => describeProfile(p, catalog)).join(' + ')} (config file)` };
    }
    return { list: [{ engine: 'codex' }], text: d.kind === 'varies' ? 'config files (varies by supervisor)' : 'config file' };
  };

  const overridden = (['description', 'implementation', 'visualization', 'feedbackEval'] as const).filter((r) => getRole(draft, r)).length
    + (draft.reviewers ? 1 : 0);

  const profileRow = (role: ProfileRole) => {
    const own = getRole(draft, role);
    const inh = inherited(role);
    return (
      <div key={role} className="af-wsm-row">
        <div className="af-wsm-row-h">
          <strong>{ROLE_LABEL[role]}</strong>
          <span className="af-wsm-uses">{own ? '' : `Uses global: ${inh.text}`}</span>
          <label>
            <input type="checkbox" aria-label={`Override ${ROLE_LABEL[role]} for this workspace`} checked={own !== undefined}
              onChange={(e) => onChange(withRole(draft, role, e.target.checked ? inh.profile : undefined))} />
            Override for this workspace
          </label>
        </div>
        {own && <ModelProfileEditor label={`Workspace ${ROLE_LABEL[role]}`} value={own} catalog={catalog} onChange={(p) => onChange(withRole(draft, role, p))} />}
      </div>
    );
  };

  const reviewers = draft.reviewers;
  const inhR = inheritedReviewers();
  const listErr = reviewers ? reviewerListError(reviewers) : null;
  const fbErr = fallbacks ? fallbackListError(fallbacks) : null;
  const swapFb = (i: number, j: number) => onFallbacksChange?.(fallbacks!.map((x, k) => (k === i ? fallbacks![j]! : k === j ? fallbacks![i]! : x)));
  const setReviewers = (list: ModelProfile[] | undefined) => {
    const next = { ...draft };
    if (list) next.reviewers = list; else delete next.reviewers;
    onChange(next);
  };

  return (
    <div>
      <div className="af-wsf-label">Agent models — {overridden} of {STEPS} steps overridden</div>
      <div style={{ marginTop: '6px' }}>
        {profileRow('description')}
        {profileRow('implementation')}
        <div className="af-wsm-row">
          <div className="af-wsm-row-h">
            <strong>Review</strong>
            <span className="af-wsm-uses">{reviewers ? '' : `Uses global: ${inhR.text}`}</span>
            <label>
              <input type="checkbox" aria-label="Override Review for this workspace" checked={reviewers !== undefined}
                onChange={(e) => setReviewers(e.target.checked ? inhR.list : undefined)} />
              Override for this workspace
            </label>
          </div>
          {reviewers?.map((p, i) => (
            <div key={i} className="af-mcard-reviewer">
              <div className="af-mcard-reviewer-h">
                <span>Reviewer {i + 1}</span>
                <button type="button" className="af-mini danger" disabled={reviewers.length <= 1} onClick={() => setReviewers(reviewers.filter((_, j) => j !== i))}>Remove</button>
              </div>
              <ModelProfileEditor label={`Workspace reviewer ${i + 1}`} value={p} catalog={catalog} onChange={(next) => setReviewers(reviewers.map((r, j) => (j === i ? next : r)))} />
            </div>
          ))}
          {listErr && <div className="af-err" role="alert">{listErr}</div>}
          {reviewers && (
            <div>
              <button type="button" className="af-mini" disabled={reviewers.length >= MAX_REVIEWERS}
                onClick={() => setReviewers([...reviewers, { engine: nextEngine(reviewers.at(-1)?.engine ?? 'claude') }])}>
                + Add reviewer
              </button>
            </div>
          )}
        </div>
        {onFallbacksChange && (
          <div className="af-wsm-row">
            <div className="af-wsm-row-h">
              <strong>When quota runs out</strong>
              <span className="af-wsm-uses">{!fallbacks ? '' : fallbacks.length === 0 ? 'Empty — tasks wait until quota resets' : `${fallbacks.length} fallback ${fallbacks.length === 1 ? 'model' : 'models'}, tried in order`}</span>
            </div>
            {fallbacks === null || fallbacks === undefined ? (
              fallbacksError
                ? <div className="af-err" role="alert">Could not load fallbacks: {fallbacksError} {onRetryFallbacks && <button type="button" className="af-mini" onClick={onRetryFallbacks}>Retry</button>}</div>
                : <div className="af-wsf-hint">Loading quota fallbacks…</div>
            ) : (
              <fieldset disabled={fallbacksDisabled} style={{ border: 0, padding: 0, margin: 0 }}>
                {fallbacks.map((p, i) => (
                  <div key={i} className="af-mcard-reviewer">
                    <div className="af-mcard-reviewer-h">
                      <span>Fallback {i + 1}</span>
                      <span>
                        <button type="button" className="af-mini" disabled={fallbacksDisabled || i === 0} aria-label={`Move fallback ${i + 1} up`} onClick={() => swapFb(i, i - 1)}>Up</button>{' '}
                        <button type="button" className="af-mini" disabled={fallbacksDisabled || i === fallbacks.length - 1} aria-label={`Move fallback ${i + 1} down`} onClick={() => swapFb(i, i + 1)}>Down</button>{' '}
                        <button type="button" className="af-mini danger" disabled={fallbacksDisabled} onClick={() => onFallbacksChange(fallbacks.filter((_, j) => j !== i))}>Remove</button>
                      </span>
                    </div>
                    <ModelProfileEditor label={`Quota fallback ${i + 1}`} value={p} catalog={catalog} onChange={(next) => onFallbacksChange(fallbacks.map((r, j) => (j === i ? next : r)))} />
                  </div>
                ))}
                {fbErr && <div className="af-err" role="alert">{fbErr}</div>}
                <div><button type="button" className="af-mini" disabled={fallbacksDisabled || fallbacks.length >= MAX_QUOTA_FALLBACKS} onClick={() => onFallbacksChange([...fallbacks, { engine: nextEngine(fallbacks.at(-1)?.engine ?? 'claude') }])}>+ Add fallback</button></div>
              </fieldset>
            )}
          </div>
        )}
        <details>
          <summary style={{ fontSize: '12px', color: 'var(--ink-3)', cursor: 'pointer', padding: '6px 0' }}>Other agents</summary>
          {profileRow('visualization')}
          {profileRow('feedbackEval')}
        </details>
      </div>
    </div>
  );
}

/** Whether a workspace draft can be saved (model ids and the reviewer list are valid). */
export function workspaceModelsValid(draft: WorkspaceModelLayer, fallbacks?: ModelProfile[] | null): boolean {
  const profiles = [draft.stages?.description, draft.stages?.implementation, draft.visualization, draft.feedbackEval];
  return profiles.every((p) => modelIdError(p?.model) === null)
    && (!draft.reviewers || reviewerListError(draft.reviewers) === null)
    && (!fallbacks || fallbackListError(fallbacks) === null);
}
