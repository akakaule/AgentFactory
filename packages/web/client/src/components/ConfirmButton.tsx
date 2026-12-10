import { useEffect, useState } from 'react';

interface Props {
  label: string;
  confirmLabel: string;
  className: string;
  title?: string | undefined;
  disabled?: boolean | undefined;
  /** Changing this key disarms the button (e.g. when switching tasks). */
  resetKey?: string | number | undefined;
  onConfirm: () => void | Promise<unknown>;
}

/**
 * Two-step confirmation button for destructive/high-impact actions (Cancel task, Delete task,
 * Reassign, Reset). First click arms the button; second click runs `onConfirm` and disarms.
 */
export function ConfirmButton({ label, confirmLabel, className, title, disabled, resetKey, onConfirm }: Props) {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    setArmed(false);
  }, [resetKey]);

  const handleClick = () => {
    if (!armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    void onConfirm();
  };

  return (
    <button
      type="button"
      className={armed ? `${className} armed` : className}
      disabled={disabled}
      title={title}
      onClick={handleClick}
    >
      {armed ? confirmLabel : label}
    </button>
  );
}
