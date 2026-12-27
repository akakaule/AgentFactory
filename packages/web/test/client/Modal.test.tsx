import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal } from '../../client/src/components/Modal.js';
import { useEscapeToClose } from '../../client/src/useEscapeToClose.js';

function UnderlyingDialog({ onClose }: { onClose: () => void }) {
  useEscapeToClose(onClose);
  return <div data-testid="underlying" />;
}

describe('Modal', () => {
  it('sets dialog ARIA attributes, closes on Escape and backdrop click, and ignores inside clicks', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    const { container } = render(
      <Modal ariaLabel="Example dialog" onClose={onClose}>
        <button type="button">Inside</button>
      </Modal>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Example dialog' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    await user.click(screen.getByRole('button', { name: 'Inside' }));
    expect(onClose).not.toHaveBeenCalled();

    await user.click(container.querySelector('.af-overlay')!);
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('contains Tab/Shift+Tab focus within the dialog and restores focus to the opener on close', async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Open modal</button>
          {open && (
            <Modal ariaLabel="Trapped" onClose={() => setOpen(false)}>
              <button type="button">First</button>
              <button type="button">Last</button>
            </Modal>
          )}
        </>
      );
    }

    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open modal' });
    await user.click(opener);

    const dialog = screen.getByRole('dialog', { name: 'Trapped' });
    expect(dialog).toHaveFocus();

    const first = screen.getByRole('button', { name: 'First' });
    const last = screen.getByRole('button', { name: 'Last' });

    last.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(first).toHaveFocus();

    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('takes a lost focus itself, on none of its controls, when one is removed or disabled', async () => {
    function Harness() {
      const [gone, setGone] = useState(false);
      const [off, setOff] = useState(false);
      return (
        <>
          <button type="button">Behind</button>
          <Modal ariaLabel="Example">
            <button type="button">First</button>
            {!gone && <button type="button" onClick={() => setGone(true)}>Remove</button>}
            <button type="button">Middle</button>
            <button type="button" disabled={off} onClick={() => setOff(true)}>Send</button>
          </Modal>
        </>
      );
    }
    const user = userEvent.setup();
    for (const [name, shift, next] of [['Remove', false, 'First'], ['Remove', true, 'Send'], ['Send', false, 'First'], ['Send', true, 'Middle']] as const) {
      const { unmount } = render(<Harness />);
      screen.getByRole('button', { name }).focus();
      await user.keyboard('{Enter}');
      await user.tab({ shift });
      expect(screen.getByRole('dialog')).toHaveFocus();
      await user.tab({ shift }); // and from there as from the start
      expect(screen.getByRole('button', { name: next }), `${name}, ${shift ? 'Shift+Tab' : 'Tab'}`).toHaveFocus();
      unmount();
    }
  });

  it('lets nothing under the topmost dialog have the focus, and only that dialog acts', async () => {
    const behind = vi.fn();
    const under = vi.fn();
    function Harness({ top }: { top: boolean }) {
      return (
        <>
          <button type="button" onClick={behind}>Behind</button>
          <Modal ariaLabel="Under"><button type="button" onClick={under}>Under one</button><button type="button">Under two</button></Modal>
          {top && <Modal ariaLabel="Top"><button type="button">Top one</button><button type="button">Top two</button></Modal>}
        </>
      );
    }
    const user = userEvent.setup();
    const { rerender } = render(<Harness top />);
    const top = screen.getByRole('dialog', { name: 'Top' });
    for (const name of ['Behind', 'Under one']) {
      screen.getByRole('button', { name }).focus();
      expect(top).toHaveFocus();
      await user.keyboard('{Enter} ');
    }
    expect(behind).not.toHaveBeenCalled();
    expect(under).not.toHaveBeenCalled();
    for (const name of ['Top one', 'Top two', 'Top one']) {
      await user.tab();
      expect(screen.getByRole('button', { name })).toHaveFocus();
    }
    // once the one on top is gone, the other one keeps the focus in
    rerender(<Harness top={false} />);
    expect(screen.getByRole('dialog', { name: 'Under' })).toHaveFocus();
    (document.activeElement as HTMLElement).blur();
    await user.tab();
    expect(screen.getByRole('dialog', { name: 'Under' })).toHaveFocus();
  });

  it('closes only the top-most layered modal on Escape', () => {
    const closeUnder = vi.fn();
    const closeTop = vi.fn();
    render(
      <>
        <UnderlyingDialog onClose={closeUnder} />
        <Modal ariaLabel="Top modal" onClose={closeTop}>
          <button type="button">Top</button>
        </Modal>
      </>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(closeTop).toHaveBeenCalledTimes(1);
    expect(closeUnder).not.toHaveBeenCalled();
  });
});
