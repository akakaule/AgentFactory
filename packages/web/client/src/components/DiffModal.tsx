import type { ParsedDiff } from '../diff.js';
import { DiffView } from './DiffView.js';
import { Modal } from './Modal.js';
import { I } from '../icons.js';

interface Props {
  branch: string;
  baseRef: string;
  parsed: ParsedDiff;
  onClose: () => void;
}

export function DiffModal({ branch, baseRef, parsed, onClose }: Props) {
  return (
    <Modal className="af-diffmodal" ariaLabel={`Changes on ${branch}`} onClose={onClose}>
      <div className="af-diffmodal-head">
        {I.branch({})}
        <span className="ref">{branch}</span>
        <span className="vs">vs {baseRef}</span>
        <button className="af-x" onClick={onClose} aria-label="Close">✕</button>
      </div>
      <div className="af-diffmodal-body">
        <DiffView parsed={parsed} />
      </div>
    </Modal>
  );
}
