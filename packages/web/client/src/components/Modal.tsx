import { useEffect, useRef, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useEscapeToClose } from '../useEscapeToClose.js';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function focusablesIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (el) => el.tabIndex >= 0 && !el.closest('[hidden], [aria-hidden="true"]'),
  );
}

export interface ModalProps {
  onClose: () => void;
  children: ReactNode;
  /** Extra classes appended to `.af-modal`. */
  className?: string | undefined;
  /** Extra classes appended to `.af-overlay`. */
  overlayClassName?: string | undefined;
  style?: CSSProperties | undefined;
  ariaLabel?: string | undefined;
  ariaLabelledBy?: string | undefined;
  /** Close when clicking the backdrop outside the dialog (default true). */
  closeOnBackdropClick?: boolean | undefined;
}

/**
 * Reusable modal dialog primitive: handles stacked Escape-to-close via `useEscapeToClose`,
 * backdrop clicks, `role="dialog"` / `aria-modal="true"`, Tab focus containment, and restoring
 * focus to the previously focused element on close.
 */
export function Modal({
  onClose,
  children,
  className,
  overlayClassName,
  style,
  ariaLabel,
  ariaLabelledBy,
  closeOnBackdropClick = true,
}: ModalProps) {
  useEscapeToClose(onClose);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.focus();
    }
    return () => {
      if (opener && opener.isConnected) opener.focus();
    };
  }, []);

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const items = focusablesIn(dialog);
    if (items.length === 0) {
      e.preventDefault();
      dialog.focus();
      return;
    }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || !dialog.contains(active) || active === dialog) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !dialog.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      className={overlayClassName ? `af-overlay ${overlayClassName}` : 'af-overlay'}
      onClick={(e) => {
        if (closeOnBackdropClick && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={className ? `af-modal ${className}` : 'af-modal'}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        tabIndex={-1}
        style={style}
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
