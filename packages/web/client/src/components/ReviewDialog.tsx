import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useEscapeToClose } from '../useEscapeToClose.js';

interface Props {
  title: string;
  /** Small line above the title (e.g. "F1 · Evidence"). */
  eyebrow?: ReactNode;
  /** Shown under the title. */
  subtitle?: ReactNode;
  /** 'side' = the right-hand evidence panel; 'center' = a confirm dialog. */
  variant: 'side' | 'center';
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}

/**
 * The review panel's overlays: a modal dialog over the task drawer. Esc (stacked via
 * `useEscapeToClose`) or the close button closes it and focus returns to whatever opened it.
 */
export function ReviewDialog({ title, eyebrow, subtitle, variant, onClose, footer, children }: Props) {
  useEscapeToClose(onClose);
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // focus the first field when there is one, else the dialog itself
    const field = ref.current?.querySelector<HTMLElement>('textarea, input');
    (field ?? ref.current)?.focus();
    return () => { if (opener && opener.isConnected) opener.focus(); };
  }, []);

  return (
    <div className={'af-rv-overlay ' + variant} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} className="af-rv-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <div className="af-rv-dhead">
          <div className="tx">
            {eyebrow && <span className="eyebrow">{eyebrow}</span>}
            <h2 id={titleId}>{title}</h2>
            {subtitle && <div className="sub">{subtitle}</div>}
          </div>
          <button type="button" className="af-x" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="af-rv-dbody">{children}</div>
        {footer && <div className="af-rv-dfoot">{footer}</div>}
      </div>
    </div>
  );
}
