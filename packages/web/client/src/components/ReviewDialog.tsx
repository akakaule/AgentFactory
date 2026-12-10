import { useId, type ReactNode } from 'react';
import { Modal } from './Modal.js';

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
 * The review panel's overlays: a modal dialog over the task detail dialog,
 * inheriting stacked Escape-to-close, focus trapping, and opener focus restoration from `Modal`.
 */
export function ReviewDialog({ title, eyebrow, subtitle, variant, onClose, footer, children }: Props) {
  const titleId = useId();

  return (
    <Modal
      unstyled
      overlayClassName={`af-rv-overlay ${variant}`}
      className="af-rv-dialog"
      ariaLabelledBy={titleId}
      autoFocusField
      onClose={onClose}
    >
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
    </Modal>
  );
}
