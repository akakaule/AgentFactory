import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DeliverySection } from '../../client/src/components/detail/DeliverySection.js';
import { DeliveryChip } from '../../client/src/components/DeliveryChip.js';
import type { DeliverySummary, TaskDetailView } from '../../client/src/types.js';

type Post = NonNullable<DeliverySummary['postMerge']>;
const post = (over: Partial<Post>): Post => ({
  required: ['gate'], prUrl: 'https://github.com/acme/widgets/pull/42', mergedAt: '2026-03-01T12:00:00.000Z', sha: 'b'.repeat(40),
  state: 'watching', reason: null, checks: [{ name: 'gate', outcome: 'missing', url: null }],
  lastReadAt: '2026-03-01T13:00:00.000Z', lastAttemptAt: '2026-03-01T13:00:00.000Z', lastError: null, settledAt: null, attempt: 2, followUp: null, ...over,
});
const delivery = (p: Partial<Post>): DeliverySummary => ({
  provider: 'github', branch: 'b', prUrl: 'https://github.com/acme/widgets/pull/42', prId: '#42', prState: 'merged', checksState: 'unknown', failing: [],
  checkedAt: '2026-03-01T13:00:00.000Z', stateChangedAt: '2026-03-01T12:00:00.000Z', postMerge: post(p),
});
const show = (p: Partial<Post>) => render(
  <DeliverySection task={{ key: 'AF-1', status: 'done', delivery: delivery(p) } as unknown as TaskDetailView} runAction={vi.fn()} onMutated={vi.fn()} />);
const settledAt = '2026-03-01T13:00:00.000Z';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.parse('2026-03-01T14:00:00.000Z')); });
afterEach(() => { vi.useRealTimers(); });

describe('DeliverySection: the merge commit', () => {
  it('case eight: shows the commit, the check, the reason and the times', () => {
    const { container } = show({ state: 'not_verified', reason: 'check_missing', settledAt });
    const text = container.querySelector('.af-postmerge')!.textContent!;
    expect(text).toContain('Merge commit: not verified');
    expect(text).toContain('bbbbbbb');
    expect(text).toContain('gate');
    expect(text).toContain('never ran');
    expect(text).toContain('merged 2h ago');
    expect(text).toContain('last read 1h ago');
  });

  it.each([
    [{ state: 'green', settledAt }, 'verified green', ' ok'],
    [{ state: 'green' }, 'green so far', ''],
    [{ state: 'red', settledAt }, 'red', ' fail'],
    [{ state: 'not_verified', reason: 'no_verdict', settledAt }, 'not verified', ' warn'],
    [{ state: 'unknown', reason: 'not_finished', settledAt }, 'unknown', ' warn'],
    [{ state: 'watching' }, 'still checking', ''],
  ] as Array<[Partial<Post>, string, string]>)('%j reads "%s" in the section and on the chip', (p, label, tone) => {
    const { container, unmount } = show(p);
    expect(container.querySelector('.af-postmerge')!.textContent).toContain(`Merge commit: ${label}`);
    unmount();
    const chip = render(<DeliveryChip delivery={delivery(p)} />);
    expect(screen.getByText(`PR #42 merge: ${label}`)).toBeInTheDocument();
    expect(chip.container.firstElementChild!.className).toBe('af-delivery' + tone);
  });

  it('links a check and names the follow-up', () => {
    show({ state: 'red', settledAt, followUp: 'AF-7', checks: [{ name: 'gate', outcome: 'red', url: 'https://ci/gate' }] });
    expect(screen.getByRole('link', { name: 'gate' })).toHaveAttribute('href', 'https://ci/gate');
    expect(screen.getByText(/AF-7/)).toBeInTheDocument();
  });

  it('says why a read failed and that nothing was read', () => {
    const { container } = show({ state: 'unknown', reason: 'read_error', lastError: 'github 403', lastReadAt: null, settledAt });
    expect(container.textContent).toContain('github 403');
    expect(container.textContent).toContain('never read');
  });
});
