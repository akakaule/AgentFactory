import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal } from '../../client/src/components/Modal.js';
import { DiffModal } from '../../client/src/components/DiffModal.js';
import { TranscriptModal } from '../../client/src/components/TranscriptModal.js';
import { VisualizationModal } from '../../client/src/components/VisualizationModal.js';
import { useEscapeToClose } from '../../client/src/useEscapeToClose.js';

vi.mock('../../client/src/api.js', () => ({
  api: {
    getVisualizationHtml: vi.fn().mockResolvedValue('<p>viz</p>'),
  },
}));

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
});

describe('Layered modals use useEscapeToClose stack', () => {
  it('DiffModal closes on Escape without closing an underlying dialog', () => {
    const closeUnder = vi.fn();
    const closeDiff = vi.fn();
    render(
      <>
        <UnderlyingDialog onClose={closeUnder} />
        <DiffModal branch="feature/AF-1" baseRef="main" parsed={{ files: [], adds: 0, dels: 0 }} onClose={closeDiff} />
      </>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(closeDiff).toHaveBeenCalledTimes(1);
    expect(closeUnder).not.toHaveBeenCalled();
  });

  it('TranscriptModal closes on Escape without closing an underlying dialog', () => {
    const closeUnder = vi.fn();
    const closeTx = vi.fn();
    render(
      <>
        <UnderlyingDialog onClose={closeUnder} />
        <TranscriptModal blocks={[]} bytes={0} engine="claude" state="final" onClose={closeTx} />
      </>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(closeTx).toHaveBeenCalledTimes(1);
    expect(closeUnder).not.toHaveBeenCalled();
  });

  it('VisualizationModal closes on Escape without closing an underlying dialog', () => {
    const closeUnder = vi.fn();
    const closeViz = vi.fn();
    render(
      <>
        <UnderlyingDialog onClose={closeUnder} />
        <VisualizationModal taskKey="AF-1" generatedAt={null} onClose={closeViz} />
      </>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(closeViz).toHaveBeenCalledTimes(1);
    expect(closeUnder).not.toHaveBeenCalled();
  });
});
