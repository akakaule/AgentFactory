import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { DeliverySection } from '../../client/src/components/detail/DeliverySection.js';
import { DeliveryChip } from '../../client/src/components/DeliveryChip.js';
import type { DeliverySummary, TaskDetailView } from '../../client/src/types.js';

type Post = NonNullable<DeliverySummary['postMerge']>;
const post = (over: Partial<Post>): Post => ({
  required: ['gate'], prUrl: 'https://github.com/acme/widgets/pull/42', mergedAt: '2026-03-01T12:00:00.000Z', sha: 'b'.repeat(40),
  state: 'watching', reason: null, checks: [{ name: 'gate', outcome: 'missing', url: null }],
  lastReadAt: '2026-03-01T13:00:00.000Z', lastAttemptAt: '2026-03-01T13:00:00.000Z', lastError: null, settledAt: null, attempt: 2, attemptStartedAt: '2026-03-01T13:00:00.000Z', followUp: null, ...over,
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
    expect(text).toContain('last complete read 1h ago');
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

  it.each([
    [{ state: 'unknown', reason: 'not_finished', settledAt, checks: [{ name: 'gate', outcome: 'pending', url: null }] }, ['still running when last read', 'gate: running when last read']],
    [{ state: 'unknown', reason: 'not_read_in_time', settledAt }, ['no complete read from 1 hour after the merge', 'gate: not seen']],
    [{ state: 'red', settledAt, checks: [{ name: 'gate', outcome: 'red', url: null }, { name: 'lint', outcome: 'missing', url: null }] }, ['gate: failed', 'lint: not seen']],
  ] as Array<[Partial<Post>, string[]]>)('says what was last seen, not what is true now: %j', (p, words) => {
    const { container } = show(p);
    for (const w of words) expect(container.textContent).toContain(w);
    expect(container.textContent).not.toContain('never ran');
  });

  it('a page left open stops saying green so far or still checking when the six hours are over', () => {
    vi.useRealTimers(); vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-03-01T17:59:00.000Z'));
    const green = show({ state: 'green', checks: [{ name: 'gate', outcome: 'success', url: null }] });
    const waiting = render(<DeliveryChip delivery={delivery({ state: 'watching', checks: [{ name: 'gate', outcome: 'pending', url: null }] })} />);
    expect(green.container.textContent).toContain('green so far');
    expect(waiting.container.textContent).toContain('still checking');
    act(() => { vi.advanceTimersByTime(2 * 60_000); });
    expect(green.container.textContent).not.toContain('green so far');
    expect(green.container.textContent).toContain('Merge commit: unknown');
    expect(waiting.container.textContent).toContain('unknown');
  });

  it('links a check and names the follow-up', () => {
    show({ state: 'red', settledAt, followUp: 'AF-7', checks: [{ name: 'gate', outcome: 'red', url: 'https://ci/gate' }] });
    expect(screen.getByRole('link', { name: 'gate' })).toHaveAttribute('href', 'https://ci/gate');
    expect(screen.getByText(/follow-up AF-7 was made for the repair/)).toBeInTheDocument();
  });

  it('says why a read failed and that nothing was read', () => {
    const { container } = show({ state: 'unknown', reason: 'read_error', lastError: 'github 403', lastReadAt: null, settledAt });
    expect(container.textContent).toContain('github 403');
    expect(container.textContent).toContain('never read');
  });
});
