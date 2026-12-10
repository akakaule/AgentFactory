import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { TranscriptSection } from '../../client/src/components/TranscriptSection.js';
import type { TranscriptResponse } from '../../client/src/types.js';

vi.mock('../../client/src/api.js', () => ({
  api: { getTranscript: vi.fn() },
}));

async function getApiMock() {
  const mod = await import('../../client/src/api.js');
  return mod.api as unknown as { getTranscript: ReturnType<typeof vi.fn> };
}

beforeEach(async () => {
  (await getApiMock()).getTranscript.mockReset();
});

const finalRes: TranscriptResponse = {
  state: 'final', engine: 'claude', attempt: 1, bytes: 2048,
  blocks: [
    { id: 'a:0', role: 'assistant', at: null, sidechain: false, kind: 'text', text: 'Hello from the agent' },
    { id: 'b:0', role: 'assistant', at: null, sidechain: false, kind: 'bash', command: 'npm test', description: null, stdout: 'all passing', stderr: null, exitCode: 0, isError: false, truncated: false },
  ],
};

describe('TranscriptSection', () => {
  it('renders transcript metadata and blocks inline', async () => {
    const mocked = await getApiMock();
    mocked.getTranscript.mockResolvedValue(finalRes);

    render(<TranscriptSection taskKey="AF-7" status="done" />);

    expect(await screen.findByText('2 blocks')).toBeInTheDocument();
    expect(screen.getByText('Hello from the agent')).toBeInTheDocument();
    expect(screen.getByText('npm test')).toBeInTheDocument();
    expect(mocked.getTranscript).toHaveBeenCalledWith('AF-7');
  });

  it('renders an empty state when state is none', async () => {
    const mocked = await getApiMock();
    mocked.getTranscript.mockResolvedValue({ state: 'none', engine: null, attempt: null, bytes: null, blocks: [] });

    render(<TranscriptSection taskKey="AF-8" status="backlog" />);

    await waitFor(() => expect(mocked.getTranscript).toHaveBeenCalledWith('AF-8'));
    expect(screen.getByText(/No transcript captured/i)).toBeInTheDocument();
  });
});
