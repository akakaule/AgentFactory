import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Changes } from '../../client/src/components/Changes.js';
import { MODIFY_MULTI_HUNK } from './fixtures/diffs.js';

vi.mock('../../client/src/api.js', () => ({
  api: { getDiff: vi.fn() },
}));

async function getApiMock() {
  const mod = await import('../../client/src/api.js');
  return mod.api as unknown as { getDiff: ReturnType<typeof vi.fn> };
}

beforeEach(async () => {
  (await getApiMock()).getDiff.mockReset();
});

const props = { taskKey: 'AF-7', branchLabel: 'task/AF-7', updatedAt: '2024-01-01T00:00:00Z' };

describe('Changes', () => {
  it('fetches the diff and shows a compact stat with commits', async () => {
    const mocked = await getApiMock();
    mocked.getDiff.mockResolvedValue({ branch: 'task/AF-7', baseRef: 'main', diff: MODIFY_MULTI_HUNK, commits: 3 });

    render(<Changes {...props} />);

    expect(await screen.findByText('1 file')).toBeInTheDocument();
    expect(screen.getByText('+3')).toBeInTheDocument();
    expect(screen.getByText('−2')).toBeInTheDocument();
    expect(screen.getByText('· 3 commits')).toBeInTheDocument();
    expect(mocked.getDiff).toHaveBeenCalledWith('AF-7');
  });

  it('calls onViewDiff without refetching and renders inline diffs directly', async () => {
    const mocked = await getApiMock();
    mocked.getDiff.mockResolvedValue({ branch: 'task/AF-7', baseRef: 'main', diff: MODIFY_MULTI_HUNK, commits: 1 });
    const onViewDiff = vi.fn();
    const user = userEvent.setup();

    const { rerender } = render(<Changes {...props} onViewDiff={onViewDiff} />);

    await user.click(await screen.findByRole('button', { name: 'View diff' }));
    expect(onViewDiff).toHaveBeenCalledTimes(1);
    expect(mocked.getDiff).toHaveBeenCalledTimes(1);

    rerender(<Changes {...props} inline />);
    expect(await screen.findByText('src/app.ts')).toBeInTheDocument();
  });

  it('shows "No changes" for an empty diff and offers no button', async () => {
    const mocked = await getApiMock();
    mocked.getDiff.mockResolvedValue({ branch: 'task/AF-7', baseRef: 'main', diff: '', commits: 0 });

    render(<Changes {...props} />);

    expect(await screen.findByText('No changes vs main')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View diff' })).not.toBeInTheDocument();
  });

  it('surfaces fetch errors', async () => {
    const mocked = await getApiMock();
    mocked.getDiff.mockRejectedValue(new Error('not a git repository: /tmp/x'));

    render(<Changes {...props} />);

    expect(await screen.findByText('not a git repository: /tmp/x')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View diff' })).not.toBeInTheDocument();
  });
});

describe('Changes — submitted revision (AF-148)', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);

  it('when the branch moved since submission, switches to the submitted snapshot on request', async () => {
    const mocked = await getApiMock();
    mocked.getDiff.mockImplementation(async (_key: string, at?: string) => at === 'submission'
      ? { branch: 'task/AF-7', baseRef: 'c'.repeat(40), diff: MODIFY_MULTI_HUNK, commits: 1, headSha: A }
      : { branch: 'task/AF-7', baseRef: 'main', diff: MODIFY_MULTI_HUNK, commits: 2, headSha: B });
    const user = userEvent.setup();
    render(<Changes {...props} inline submitted={{ id: 3, headSha: A }} />);
    expect(await screen.findByText(/branch moved since submission #3/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show submitted revision' }));
    expect(mocked.getDiff).toHaveBeenLastCalledWith('AF-7', 'submission');
    expect(await screen.findByText(/Submission #3 · commit aaaaaaa/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show current branch' }));
    expect(mocked.getDiff).toHaveBeenLastCalledWith('AF-7');
  });

  it('says nothing when the branch is still at the submitted head', async () => {
    const mocked = await getApiMock();
    mocked.getDiff.mockResolvedValue({ branch: 'task/AF-7', baseRef: 'main', diff: MODIFY_MULTI_HUNK, commits: 1, headSha: A });
    render(<Changes {...props} inline submitted={{ id: 3, headSha: A }} />);
    expect(await screen.findByText('1 file')).toBeInTheDocument();
    expect(screen.queryByText(/branch moved/i)).toBeNull();
  });
});
