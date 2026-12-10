import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Skipped } from '../bulkActions.js';

/** Skip reasons listed in the menu before it summarizes the rest as "and N more". */
const SKIP_LINES = 5;

export function SkipNotes({ title, skipped }: { title: string; skipped: Skipped[] }) {
  if (skipped.length === 0) return null;
  const more = skipped.length - SKIP_LINES;
  return (
    <div className="af-ctx-skip">
      <span>{title}:</span>
      {skipped.slice(0, SKIP_LINES).map((s) => <span key={s.key}>{s.key}: {s.reason}</span>)}
      {more > 0 && <span>and {more} more</span>}
    </div>
  );
}

/** A context menu at a viewport point, kept on screen; closes on an outside click, scroll or resize. */
export function BulkMenu({ at, onClose, children }: { at: { x: number; y: number }; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(at);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      x: Math.max(4, Math.min(at.x, window.innerWidth - width - 4)),
      y: Math.max(4, Math.min(at.y, window.innerHeight - height - 4)),
    });
  }, [at.x, at.y]);
  useEffect(() => {
    const away = (e: Event) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    document.addEventListener('mousedown', away);
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', onClose, true);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onClose, true);
    };
  }, [onClose]);
  return (
    <div ref={ref} className="af-ctx" role="menu" aria-label="Actions for the selected tasks" style={{ left: pos.x, top: pos.y }}>
      {children}
    </div>
  );
}
