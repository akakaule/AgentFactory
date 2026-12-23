import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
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

/** The dialog on top: a later one in the page is drawn over the ones before it. */
const topDialog = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1);

/** Whether an element may take a lost focus: no dialog is open over it, and no control has the focus. */
export function mayTakeFocus(el: HTMLElement): boolean {
  const top = topDialog();
  const active = document.activeElement;
  return (!top || top.contains(el)) && (!active || active === document.body || active.matches(':disabled'));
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
 * focus to the previously focused element on close. While it is the topmost dialog, nothing outside it
 * can keep the focus.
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
  const place = useRef(-1); // of the control that last had the focus, among the dialog's controls

  // On the document, not on the dialog: when the focused control is removed or disabled the focus is
  // outside the dialog, and so is the next key press.
  useEffect(() => {
    const dialog = dialogRef.current!;
    const onFocusIn = (e: FocusEvent) => {
      if (topDialog() !== dialog) return;
      if (dialog.contains(e.target as Node)) place.current = focusablesIn(dialog).indexOf(e.target as HTMLElement);
      else dialog.focus({ preventScroll: true });
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented || topDialog() !== dialog) return;
      const items = focusablesIn(dialog);
      const active = document.activeElement;
      const first = items[0] ?? dialog;
      const last = items.at(-1) ?? dialog;
      const lost = !active || !dialog.contains(active) || active.matches(':disabled');
      const leaving = e.shiftKey ? active === first || active === dialog : active === last;
      if (!lost && !leaving) return;
      // A lost focus goes on from where it was: what followed the control has moved to its place.
      const next = (lost && items[e.shiftKey ? place.current - 1 : place.current]) || (e.shiftKey ? last : first);
      e.preventDefault();
      next.focus();
      if (document.activeElement !== next) dialog.focus(); // it cannot be focused, in a closed section for example
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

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
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
