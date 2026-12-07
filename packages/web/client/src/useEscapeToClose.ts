import { useEffect, useRef } from 'react';

/**
 * Escape closes a dialog — only the top-most one. Each open dialog registers here in mount order;
 * on Escape only the last one registered acts, and it marks the event handled (preventDefault),
 * so a dialog underneath (the task panel behind a settings modal) does not close too, whatever
 * order the window listeners run in. An Escape something else already handled is left alone.
 */
const open: symbol[] = [];

/** True when at least one Escape-dismissable dialog/drawer is currently mounted. */
export function hasOpenDialog(): boolean {
  return open.length > 0;
}

export function useEscapeToClose(onClose: () => void, opts: { skip?: () => boolean } = {}): void {
  const close = useRef(onClose);
  close.current = onClose;
  const skip = useRef(opts.skip);
  skip.current = opts.skip;

  useEffect(() => {
    const id = Symbol('dialog');
    open.push(id);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || open.at(-1) !== id) return;
      if (skip.current?.()) return;
      e.preventDefault();
      close.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      open.splice(open.indexOf(id), 1);
    };
  }, []);
}
