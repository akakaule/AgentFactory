import { useState } from 'react';

interface Props {
  onSubmit: (text: string) => unknown | Promise<unknown>;
}

export function CommentBox({ onSubmit }: Props) {
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(trimmed);
      setText('');
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Could not post comment.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="af-cbox">
      <textarea
        value={text}
        onChange={(e) => { setText(e.target.value); if (error) setError(null); }}
        placeholder="Add a comment…"
        rows={3}
        disabled={submitting}
      />
      {error && <div className="af-err" role="alert">{error}</div>}
      <div className="row">
        <button className="af-btn-primary" style={{ height: 32 }} onClick={() => void handleSubmit()} disabled={submitting}>
          {submitting ? 'Posting…' : 'Comment'}
        </button>
      </div>
    </div>
  );
}
