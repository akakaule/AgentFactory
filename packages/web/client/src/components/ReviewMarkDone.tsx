import { useState } from 'react';
import type { TaskDetailView } from '../types.js';
import { ReviewDialog } from './ReviewDialog.js';

interface Props {
  submission: TaskDetailView['submission'] | null;
  onMarkDone: (reason: string, prUrl?: string) => Promise<unknown>;
  onClose: () => void;
}

const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : 'unknown');

/**
 * Deliberate human break-glass close for an implementation review whose branch moved after
 * submission (for example, an extra fix was pushed and the PR was merged directly on GitHub/ADO).
 */
export function ReviewMarkDone({ submission, onMarkDone, onClose }: Props) {
  const [reason, setReason] = useState('');
  const [prUrl, setPrUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = () => {
    setBusy(true);
    setError(null);
    onMarkDone(reason.trim(), prUrl.trim() || undefined)
      .then(onClose)
      .catch((e: Error) => {
        setError(e.message);
        setBusy(false);
      });
  };

  const movedSha = submission?.freshness === 'stale' ? submission.lastObservation?.headSha : null;

  return (
    <ReviewDialog
      variant="center"
      title="Mark done (merged externally)?"
      subtitle="Closes this review directly as done without running delivery checks. Your reason is recorded on the task's activity log."
      onClose={onClose}
      footer={<>
        <button type="button" className="af-mini" onClick={onClose}>Back to review</button>
        <button type="button" className="af-rv-override" disabled={busy || reason.trim() === ''} onClick={submit}>
          Mark done
        </button>
      </>}
    >
      {submission && (
        <p className="af-rv-muted">
          {`Submission #${submission.id} (${short(submission.headSha)})${movedSha ? ` · branch moved to ${short(movedSha)}` : ''}`}
        </p>
      )}
      <label className="af-rv-field">
        <span>Why are you closing this directly as done? <span className="af-rv-muted">(required)</span></span>
        <textarea
          rows={3}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="For example: Merged directly in PR #124 after adding a test fix."
        />
      </label>
      <label className="af-rv-field">
        <span>PR URL <span className="af-rv-muted">(optional)</span></span>
        <input
          type="url"
          value={prUrl}
          onChange={(e) => setPrUrl(e.target.value)}
          placeholder="https://github.com/org/repo/pull/124"
        />
      </label>
      {error && <p className="af-rv-error" role="alert">{error}</p>}
    </ReviewDialog>
  );
}
