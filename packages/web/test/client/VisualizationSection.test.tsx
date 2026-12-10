import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { VisualizationFrame } from '../../client/src/components/VisualizationFrame.js';

vi.mock('../../client/src/api.js', () => ({
  api: { getVisualizationHtml: vi.fn() },
}));

async function getApiMock() {
  const mod = await import('../../client/src/api.js');
  return mod.api as unknown as { getVisualizationHtml: ReturnType<typeof vi.fn> };
}

beforeEach(async () => {
  (await getApiMock()).getVisualizationHtml.mockReset();
});

describe('VisualizationFrame', () => {
  it('fetches HTML and renders it in a sandboxed iframe', async () => {
    const mocked = await getApiMock();
    mocked.getVisualizationHtml.mockResolvedValue('<html><body>flow</body></html>');

    render(<VisualizationFrame taskKey="AF-7" />);

    const frame = await screen.findByTitle('Change visualization');
    expect(mocked.getVisualizationHtml).toHaveBeenCalledWith('AF-7');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect((frame as HTMLIFrameElement).getAttribute('srcdoc')).toContain('flow');
  });

  it('resets stale html and error when taskKey changes', async () => {
    const mocked = await getApiMock();
    let resolveSecond!: (html: string) => void;
    mocked.getVisualizationHtml
      .mockResolvedValueOnce('<html><body>first-viz</body></html>')
      .mockImplementationOnce(() => new Promise<string>((r) => { resolveSecond = r; }));

    const { rerender } = render(<VisualizationFrame taskKey="AF-1" />);
    const firstFrame = await screen.findByTitle('Change visualization');
    expect(firstFrame.getAttribute('srcdoc')).toContain('first-viz');

    rerender(<VisualizationFrame taskKey="AF-2" />);
    expect(screen.queryByTitle('Change visualization')).toBeNull();
    expect(screen.getByText('Loading…')).toBeInTheDocument();

    resolveSecond('<html><body>second-viz</body></html>');
    const secondFrame = await screen.findByTitle('Change visualization');
    expect(secondFrame.getAttribute('srcdoc')).toContain('second-viz');
  });
});
