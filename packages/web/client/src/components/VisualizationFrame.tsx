import { useEffect, useState } from 'react';
import { api } from '../api.js';

/**
 * Fetch + sandboxed iframe for a task's change visualization.
 * `sandbox="allow-scripts"` without `allow-same-origin` gives the frame an opaque origin,
 * so embedded scripts run without reaching the parent DOM or cookies.
 */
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
