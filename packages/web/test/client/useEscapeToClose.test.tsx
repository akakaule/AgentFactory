import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { useEscapeToClose } from '../../client/src/useEscapeToClose.js';

function Dialog({ onClose }: { onClose: () => void }) {
  useEscapeToClose(onClose);
  return <div />;
}

const escape = () => fireEvent.keyDown(window, { key: 'Escape' });

describe('useEscapeToClose', () => {
  it('closes the dialog on Escape and ignores other keys', () => {
    const onClose = vi.fn();
    render(<Dialog onClose={onClose} />);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();
    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes only the top-most of stacked dialogs, then the one below', () => {
    const below = vi.fn();
    const top = vi.fn();
    const { rerender } = render(<><Dialog onClose={below} /><Dialog onClose={top} /></>);
    escape();
    expect(top).toHaveBeenCalledTimes(1);
    expect(below).not.toHaveBeenCalled();
    rerender(<><Dialog onClose={below} /></>);
    escape();
    expect(below).toHaveBeenCalledTimes(1);
    expect(top).toHaveBeenCalledTimes(1);
  });

  it('leaves an Escape that something else already handled', () => {
    const onClose = vi.fn();
    render(<Dialog onClose={onClose} />);
    const handled = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
    expect(onClose).not.toHaveBeenCalled();
  });
});
