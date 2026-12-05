import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { shortTime } from '../time.js';
import { Modal } from './Modal.js';

interface Props {
  taskKey: string;
  generatedAt: string | null;
  onClose: () => void;
}

/** The attached change-visualization in a modal — opened on demand from the drawer. Fetches the
 *  stored self-contained HTML and renders it in an isolated iframe: `sandbox="allow-scripts"` with
 *  NO `allow-same-origin` makes the frame an opaque origin, so Mermaid's CDN script runs but the
 *  page can't reach the parent DOM or same-origin cookies. Clones TranscriptModal/DiffModal's
 *  overlay + Escape + close mechanics. */
/** Fetch + sandboxed iframe — shared by the modal and the expanded detail's Changes tab. */
export function VisualizationFrame({ taskKey }: { taskKey: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setHtml(null);
    setError(null);
    api.getVisualizationHtml(taskKey)
      .then((h) => { if (alive) setHtml(h); })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [taskKey]);

  return (
    <>
      {error && <div className="af-viz-msg">Couldn't load visualization: {error}</div>}
      {!error && html == null && <div className="af-viz-msg">Loading…</div>}
      {html != null && (
        <iframe
          className="af-viz-frame"
          sandbox="allow-scripts"
          srcDoc={html}
          title="Change visualization"
        />
      )}
    </>
  );
}

export function VisualizationModal({ taskKey, generatedAt, onClose }: Props) {
  return (
    <Modal className="af-vizmodal" ariaLabel="Change visualization" onClose={onClose}>
      <div className="af-vizmodal-head">
        <span className="ico" aria-hidden="true">📊</span>
        <span className="ref">Change visualization</span>
        {generatedAt && <span className="af-viz-when">generated {shortTime(generatedAt)}</span>}
        <button className="af-x" onClick={onClose} aria-label="Close">✕</button>
      </div>
      <div className="af-vizmodal-body">
        <VisualizationFrame taskKey={taskKey} />
      </div>
    </Modal>
  );
}
