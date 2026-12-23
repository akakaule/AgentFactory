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

/** Whether an element may take a lost focus: no dialog is open over it, and no other control has the
 *  focus. A dialog that holds the focus itself, on none of its controls, does not count as one. */
export function mayTakeFocus(el: HTMLElement): boolean {
  const top = [...document.querySelectorAll('[role="dialog"]')].at(-1);
  if (top && !top.contains(el)) return false;
  const active = document.activeElement;
  return !active || active === document.body || active === top || active.matches(':disabled');
}

export interface ModalProps {
  onClose?: (() => void) | undefined;
  children: ReactNode;
  /** Extra classes appended to `.af-modal` (or the sole dialog class when `unstyled` is true). */
  className?: string | undefined;
  /** Extra classes appended to `.af-overlay` (or the sole overlay class when `unstyled` is true). */
  overlayClassName?: string | undefined;
  /** When true, omit the default `.af-overlay` / `.af-modal` base classes. */
  unstyled?: boolean | undefined;
  style?: CSSProperties | undefined;
  ariaLabel?: string | undefined;
  ariaLabelledBy?: string | undefined;
  /** Close when clicking the backdrop outside the dialog (default true). */
  closeOnBackdropClick?: boolean | undefined;
  /** Close when pressing Escape (default true). */
  closeOnEscape?: boolean | undefined;
  /** Focus the first input/textarea inside the dialog on mount instead of the dialog container. */
  autoFocusField?: boolean | undefined;
}

const NOOP = () => {};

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
  unstyled = false,
  style,
  ariaLabel,
  ariaLabelledBy,
  closeOnBackdropClick = true,
  closeOnEscape = true,
  autoFocusField = false,
}: ModalProps) {
  useEscapeToClose(closeOnEscape && onClose ? onClose : NOOP);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      const target = autoFocusField ? dialog.querySelector<HTMLElement>('textarea, input') : null;
      (target ?? dialog).focus();
    }
    return () => {
      if (opener && opener.isConnected) opener.focus();
    };
  }, [autoFocusField]);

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

  const overlayCls = unstyled
    ? (overlayClassName ?? '')
    : (overlayClassName ? `af-overlay ${overlayClassName}` : 'af-overlay');
  const dialogCls = unstyled
    ? (className ?? '')
    : (className ? `af-modal ${className}` : 'af-modal');

  return (
    <div
      className={overlayCls}
      onClick={(e) => {
        if (closeOnBackdropClick && onClose && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={dialogCls}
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
