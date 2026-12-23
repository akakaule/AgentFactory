import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, renderHook, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CommentBox } from '../../client/src/components/CommentBox.js';
import { IntakePanel } from '../../client/src/components/IntakePanel.js';
import { AttachmentLink } from '../../client/src/components/AttachmentImg.js';
import { useTasks } from '../../client/src/useTasks.js';
import { App } from '../../client/src/App.js';
import { api, setToken } from '../../client/src/api.js';
import type { TaskDetail } from '../../client/src/types.js';

describe('CommentBox error handling & input preservation', () => {
  it('keeps draft text and shows an inline error when onSubmit rejects, and clears on resolve', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn()
      .mockRejectedValueOnce(new Error('Server rejected comment'))
      .mockResolvedValueOnce(undefined);

    render(<CommentBox onSubmit={onSubmit} />);
    const textarea = screen.getByPlaceholderText('Add a comment…') as HTMLTextAreaElement;
    await user.type(textarea, 'Important feedback');
    await user.click(screen.getByRole('button', { name: 'Comment' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Server rejected comment');
    expect(textarea.value).toBe('Important feedback');

    await user.click(screen.getByRole('button', { name: 'Comment' }));
    await waitFor(() => expect(textarea.value).toBe(''));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('IntakePanel error handling', () => {
  afterEach(() => vi.restoreAllMocks());

  const intakeTask = (): TaskDetail => ({
    id: 1, key: 'AF-1', title: 'T', spec: 'S', acceptanceCriteria: 'A',
    status: 'backlog', stage: 'description', kind: 'code', workspace: 'default',
    repoPath: '.', claimedBy: null, claimedAt: null, resultSummary: null,
    branch: null, plan: null, originalSpec: null, originalAcceptanceCriteria: null,
    archivedAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    aiReview: null, reviewBrief: null, failure: null, delivery: null, block: null,
    failureTriage: null, hasVisualization: false, visualizationGeneratedAt: null,
    submission: null, visualizationRevision: null, policy: null, verifyCommand: null,
    metrics: { model: null, tokensIn: null, tokensOut: null, costUsd: null, tokenBreakdown: [] },
    links: [], attachments: [], dependencies: [], dependents: [], activity: [],
    queueGate: { action: 'acknowledge', reasons: [] },
    intake: {
      state: 'current', overridden: false,
      policy: { eligibility: 'attention_required', reasons: [{ code: 'vague', message: 'Needs detail' }] },
      assessment: {
        status: 'ok', sourceRevision: 'rev1', assessedAt: '2026-01-01T00:00:00Z',
        provider: { name: 'test' },
        decisions: {
          readiness: { probability: 0.4, parts: {} },
          complexity: { value: 'medium', probabilities: { low: 0.2, medium: 0.6, high: 0.2 } },
          risk: { value: 'medium', probabilities: { low: 0.2, medium: 0.6, high: 0.2 } },
        },
      },
    },
  } as unknown as TaskDetail);

  it('displays an inline error when getIntakeHistory or overrideIntake rejects', async () => {
    vi.spyOn(api, 'getIntakeHistory').mockRejectedValueOnce(new Error('History failed'));
    vi.spyOn(api, 'overrideIntake').mockRejectedValueOnce(new Error('Override failed'));
    const user = userEvent.setup();

    render(<IntakePanel task={intakeTask()} />);
    await user.click(screen.getByRole('button', { name: 'Show assessment history' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('History failed');

    await user.click(screen.getByRole('button', { name: 'Acknowledge and continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Override failed');
  });
});

describe('Token-mode authenticated attachments', () => {
  afterEach(() => {
    setToken(null);
    vi.restoreAllMocks();
  });

  it('uses direct URL in none-mode without fetching a blob', () => {
    setToken(null);
    const fetchSpy = vi.spyOn(api, 'fetchAttachmentBlob');
    render(<AttachmentLink id={42} filename="spec.png" className="af-att" />);
    const img = screen.getByRole('img', { name: 'spec.png' });
    expect(img.getAttribute('src')).toBe('/api/attachments/42');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fetches blob with auth token, uses object URL, and revokes it on unmount', async () => {
    setToken('user-tok-123');
    const blob = new Blob(['png'], { type: 'image/png' });
    const fetchSpy = vi.spyOn(api, 'fetchAttachmentBlob').mockResolvedValueOnce(blob);
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createSpy = vi.fn().mockReturnValue('blob:mock-42');
    const revokeSpy = vi.fn();
    URL.createObjectURL = createSpy;
    URL.revokeObjectURL = revokeSpy;
    try {
      const { unmount } = render(<AttachmentLink id={42} filename="spec.png" className="af-att" />);
      expect(fetchSpy).toHaveBeenCalledWith(42);
      await waitFor(() => {
        expect(screen.getByRole('img', { name: 'spec.png' }).getAttribute('src')).toBe('blob:mock-42');
      });
      expect(createSpy).toHaveBeenCalledWith(blob);

      unmount();
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-42');
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe('useTasks stale response race guard', () => {
  afterEach(() => vi.restoreAllMocks());

  it('drops an out-of-order earlier response when a newer refetch resolves first', async () => {
    let resolveFirst!: (v: unknown[]) => void;
    let resolveSecond!: (v: unknown[]) => void;
    vi.spyOn(api, 'listTasks')
      .mockImplementationOnce(() => new Promise<unknown[]>((r) => { resolveFirst = r; }) as ReturnType<typeof api.listTasks>)
      .mockImplementationOnce(() => new Promise<unknown[]>((r) => { resolveSecond = r; }) as ReturnType<typeof api.listTasks>);

    const { result } = renderHook(() => useTasks());
    result.current.refetch();

    resolveSecond([{ key: 'AF-2' }]);
    await waitFor(() => expect(result.current.tasks.map((t) => t.key)).toEqual(['AF-2']));

    resolveFirst([{ key: 'AF-1' }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(result.current.tasks.map((t) => t.key)).toEqual(['AF-2']);
  });
});

vi.setConfig({ testTimeout: 20_000 }); // opening the form also waits for vitest to compile its module

describe('App duplicate task prevention on attachment retry', () => {
  beforeEach(() => {
    globalThis.EventSource = vi.fn().mockImplementation(() => ({
      addEventListener: vi.fn(),
      close: vi.fn(),
      onerror: null,
    })) as unknown as typeof EventSource;
  });
  afterEach(() => vi.restoreAllMocks());

  it('does not call createTask a second time when attachment upload fails and the user retries', async () => {
    vi.spyOn(api, 'listTasks').mockResolvedValue([]);
    vi.spyOn(api, 'listWorkspaces').mockResolvedValue([
      { id: 1, name: 'default', repoPath: '.', createdAt: '2026-01-01T00:00:00Z', policy: null, verifyCommand: null, hasPat: false, promptOverrides: {} },
    ]);
    vi.spyOn(api, 'getDisplayCurrency').mockResolvedValue({ currency: 'USD', usdToDkk: null });
    const createSpy = vi.spyOn(api, 'createTask').mockResolvedValue({ key: 'AF-99' } as never);
    const attachSpy = vi.spyOn(api, 'addAttachment')
      .mockRejectedValueOnce(new Error('Upload failed'))
      .mockResolvedValueOnce({ id: 1, taskId: 99, filename: 'pasted.png', mime: 'image/png', size: 10 });

    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'New task' }));
    await user.type(await screen.findByPlaceholderText('Task title', {}, { timeout: 10_000 }), 'My task');
    await user.type(screen.getByPlaceholderText('Describe the task…'), 'Some spec');

    // Simulate a pasted image via clipboardData with a tiny fake image and mocked FileReader/downscale
    const imgMod = await import('../../client/src/image.js');
    vi.spyOn(imgMod, 'downscalePastedImage').mockResolvedValue({ mime: 'image/png', dataBase64: 'AAAA' });
    const file = new File(['x'], 'shot.png', { type: 'image/png' });
    const specBox = screen.getByPlaceholderText('Describe the task…');
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: { items: [{ type: 'image/png', getAsFile: () => file }] },
    });
    specBox.dispatchEvent(pasteEvent);
    await screen.findByAltText('shot.png');

    // First submit: createTask succeeds, addAttachment fails -> error displayed, form stays open
    await user.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('Upload failed')).toBeInTheDocument();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(attachSpy).toHaveBeenCalledTimes(1);

    // Retry submit: must NOT call createTask again, only retries the failed attachment upload
    await user.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(attachSpy).toHaveBeenCalledTimes(2));
    expect(createSpy).toHaveBeenCalledTimes(1);
  });
});
