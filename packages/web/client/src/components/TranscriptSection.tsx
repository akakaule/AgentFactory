import type { Status } from '../types.js';
import { useTranscript } from '../useTranscript.js';
import { TranscriptMeta, TranscriptBlocks } from './TranscriptBlocks.js';

/** Per-task agent transcript rendered inline in the detail dialog's Logs tab. */
export function TranscriptSection({ taskKey, status }: { taskKey: string; status: Status }) {
  const { state, blocks, bytes, engine } = useTranscript(taskKey, status);
  if (state === 'none') return <div className="af-dt-empty">No transcript captured for this task.</div>;
  return (
    <>
      <div className="af-tx-row"><TranscriptMeta engine={engine} count={blocks.length} bytes={bytes} state={state} /></div>
      <TranscriptBlocks blocks={blocks} />
    </>
  );
}
