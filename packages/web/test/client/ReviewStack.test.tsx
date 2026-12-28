import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReviewStack } from '../../client/src/components/ReviewStack.js';
import type { LookView } from '../../client/src/types.js';

const bump = vi.hoisted(() => ({ now: () => {} }));
vi.mock('../../client/src/useEventStream.js', () => ({ useEventStream: (cb: () => void) => { bump.now = cb; } }));
vi.mock('../../client/src/api.js', () => ({ api: { getLook: vi.fn(), approve: vi.fn(), requestChanges: vi.fn() } }));
import { api } from '../../client/src/api.js';

const A = 'a'.repeat(40);
const card = (kind: string, id: string, title: string, detail = 'why') => ({ kind, id, title, detail }) as LookView['cards'][number];
const risk = card('high_risk', '1'.repeat(16), 'High risk');
const noTests = card('tests_unknown', '2'.repeat(16), 'No test run on record for this commit');
const finding = card('must_fix', '3'.repeat(16), 'Must fix', '<b>Loans</b> with a fine are deleted');
const look = (over: Partial<LookView> = {}): LookView => ({
  key: 'AF-7', title: 'Clean up old loans', submission: { id: 3, headSha: A }, cards: [risk, noTests],
  lines: [{ label: 'Criteria', text: '4, no concern raised' }], fileCount: 1,
  files: [{ path: 'src/loans.ts', added: 12, removed: 3, test: false, generated: false }], ...over,
});
const refused = (over: object) => Object.assign(new Error('the server says no'), { status: 409, ...over });

const calls = { onClose: vi.fn(), onFull: vi.fn(), onDecided: vi.fn() };
const show = () => render(<ReviewStack taskKey="AF-7" status="done" {...calls} />);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
async function open(which: 'Approve anyway' | 'Request changes', text = '') {
  await userEvent.click(await screen.findByRole('button', { name: which }));
  if (text) await userEvent.type(screen.getByRole('textbox'), text);
}

const device = new Map<string, string>();
beforeEach(() => {
  device.clear();
  vi.stubGlobal('localStorage', { getItem: (k: string) => device.get(k) ?? null, setItem: (k: string, v: string) => { device.set(k, v); }, removeItem: (k: string) => { device.delete(k); } });
  for (const fn of [...Object.values(calls), ...Object.values(api)]) vi.mocked(fn).mockReset();
  vi.mocked(api.getLook).mockResolvedValue(look());
  vi.mocked(api.approve).mockResolvedValue({} as never);
  vi.mocked(api.requestChanges).mockResolvedValue({} as never);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('what the screen shows', () => {
  it('has the cards in the order of the server, what is fine as lines, the commit and the files', async () => {
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [finding, risk, noTests] }));
    show();
    expect(await screen.findByRole('heading', { name: 'Needs a careful look: 3' })).toBeInTheDocument();
    const items = within(screen.getByRole('list', { name: 'Needs a careful look' })).getAllByRole('listitem');
    expect(items.map((i) => i.querySelector('strong')!.textContent)).toEqual(['Must fix', 'High risk', 'No test run on record for this commit']);
    expect(items[0]).toHaveTextContent('Serious'); // not by colour alone
    expect(items[0]).toHaveTextContent('<b>Loans</b> with a fine'); // text, never markup
    expect(items[2]).toHaveTextContent('Check');
    expect(screen.getByText('4, no concern raised')).toBeInTheDocument();
    expect(screen.getByText('aaaaaaa')).toBeInTheDocument();
    expect(screen.getByText('src/loans.ts')).toBeInTheDocument();
  });

  it('leads to the full view first, and only without cards straight to Approve', async () => {
    const { unmount } = show();
    await userEvent.click(await screen.findByRole('button', { name: 'Open in full' }));
    expect(calls.onFull).toHaveBeenCalled();
    expect(button('Open in full')).toHaveClass('af-btn-primary');
    unmount();
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [] }));
    show();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    expect(approve).toHaveClass('af-btn-primary');
    await userEvent.click(approve);
    expect(api.approve).toHaveBeenCalledWith('AF-7', undefined, { submissionId: 3, headSha: A, cards: [] });
  });

  it('opens the full view for a task that is not up for this decision', async () => {
    vi.mocked(api.getLook).mockRejectedValue(refused({ code: 'not_in_review' }));
    show();
    await waitFor(() => expect(calls.onFull).toHaveBeenCalled());
  });

  it('says when it cannot load, and tries again', async () => {
    vi.mocked(api.getLook).mockRejectedValueOnce(new Error('Request timed out'));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Request timed out');
    await userEvent.click(button('Try again'));
    expect(await screen.findByText('High risk')).toBeInTheDocument();
  });
});

describe('deciding', () => {
  it('needs a reason and sends the submission, the commit and the cards that were shown', async () => {
    show();
    await open('Approve anyway');
    expect(button('Approve')).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: /reason/i }), ' Tried it. ');
    await userEvent.click(button('Approve'));
    expect(api.approve).toHaveBeenCalledWith('AF-7', 'Tried it.', { submissionId: 3, headSha: A, cards: [risk.id, noTests.id] });
    await waitFor(() => expect(calls.onDecided).toHaveBeenCalled());
    expect(device.size).toBe(0);
  });

  it('sends the same for request changes', async () => {
    show();
    await open('Request changes', 'Keep loans with a fine.');
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).toHaveBeenCalledWith('AF-7', 'Keep loans with a fine.', { submissionId: 3, headSha: A, cards: [risk.id, noTests.id] });
  });

  it('sends once, however often it is pressed', async () => {
    let answer!: () => void;
    vi.mocked(api.approve).mockReturnValue(new Promise((r) => { answer = () => r({} as never); }));
    show();
    await open('Approve anyway', 'Fine');
    const send = button('Approve');
    act(() => { send.click(); send.click(); });
    expect(send).toBeDisabled();
    await act(async () => answer());
    expect(api.approve).toHaveBeenCalledTimes(1);
  });

  it('shows a new card as new after a refusal, keeps the text, and a second press goes through', async () => {
    vi.mocked(api.approve).mockRejectedValueOnce(refused({ code: 'cards_changed' }));
    show();
    await open('Approve anyway', 'Fine');
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [finding, risk, noTests] }));
    await userEvent.click(button('Approve'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was decided');
    const [first, second] = screen.getAllByRole('listitem');
    expect(first).toHaveTextContent('New');
    expect(second).not.toHaveTextContent('New');
    expect(screen.getByRole('textbox')).toHaveValue('Fine');
    expect(api.approve).toHaveBeenCalledTimes(1); // never by itself
    await userEvent.click(button('Approve'));
    expect(vi.mocked(api.approve).mock.calls[1]![2]!.cards).toEqual([finding.id, risk.id, noTests.id]);
  });

  it('shows a newer version and asks whether the text still fits', async () => {
    vi.mocked(api.requestChanges).mockRejectedValueOnce(refused({ code: 'newer_submission' }));
    show();
    await open('Request changes', 'Again');
    vi.mocked(api.getLook).mockResolvedValue(look({ submission: { id: 4, headSha: 'b'.repeat(40) } }));
    await userEvent.click(button('Send back'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/newer version.*text still fits/i);
    expect(screen.getByText('bbbbbbb')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Again');
  });

  it('offers only request changes once the branch moved, with the text', async () => {
    vi.mocked(api.approve).mockRejectedValueOnce(refused({ code: 'branch_moved' }));
    show();
    await open('Approve anyway', 'Fine');
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [card('branch_moved', '9'.repeat(16), 'The branch moved'), risk] }));
    await userEvent.click(button('Approve'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/a reload does not help/i);
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull();
    await open('Request changes');
    expect(screen.getByRole('textbox')).toHaveValue('Fine');
    expect(button('Send back')).toBeEnabled();
  });

  it('says that nobody knows when no answer came, and looks again instead of sending again', async () => {
    vi.mocked(api.approve).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    show();
    await open('Approve anyway', 'Fine');
    await userEvent.click(button('Approve'));
    expect(await screen.findByRole('alert')).toHaveTextContent('not known whether');
    expect(api.getLook).toHaveBeenCalledTimes(2);
    expect(api.approve).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveValue('Fine');
  });

  it('shows where the task is when somebody else decided, and still has the text', async () => {
    vi.mocked(api.approve).mockRejectedValueOnce(refused({ code: 'not_in_review' }));
    show();
    await open('Approve anyway', 'Fine');
    await userEvent.click(button('Approve'));
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer in review (Done)');
    expect(screen.getByRole('textbox')).toHaveValue('Fine');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(button('Open in full')).toBeInTheDocument();
  });
});

describe('what a person typed', () => {
  it('is still there after the sign-in ended and the page was loaded again', async () => {
    vi.mocked(api.approve).mockRejectedValueOnce(refused({ status: 401 }));
    const first = show();
    await open('Approve anyway', 'Tried it at home');
    await userEvent.click(button('Approve'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/sign-in has ended.*text is kept/i);
    expect(screen.getByRole('textbox')).toHaveValue('Tried it at home');
    first.unmount();
    show();
    expect(await screen.findByRole('textbox')).toHaveValue('Tried it at home');
    expect(button('Approve')).toBeEnabled();
  });

  it('survives Cancel, the other decision and leaving the screen', async () => {
    const first = show();
    await open('Approve anyway', 'half a thought');
    await userEvent.click(button('Cancel'));
    await open('Request changes');
    expect(screen.getByRole('textbox')).toHaveValue('half a thought');
    first.unmount();
    render(<ReviewStack taskKey="AF-8" status="in_review" {...calls} />);
    await open('Request changes');
    expect(screen.getByRole('textbox')).toHaveValue(''); // another task
  });

  it('never goes along unseen: Approve without an open form sends no text', async () => {
    show();
    await open('Request changes', 'This is wrong');
    await userEvent.click(button('Cancel'));
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [] }));
    await act(async () => bump.now());
    await userEvent.click(button('Approve'));
    expect(api.approve).toHaveBeenCalledWith('AF-7', undefined, { submissionId: 3, headSha: A, cards: [] });
  });

  it('is not disturbed: the cards stand still while the form is open', async () => {
    show();
    await open('Approve anyway', 'Fin');
    await act(async () => bump.now());
    expect(screen.queryByText('Something changed.')).toBeNull(); // the board changed, this task did not
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [finding, risk, noTests] }));
    await act(async () => bump.now());
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    await userEvent.click(await screen.findByRole('button', { name: 'Show what changed' }));
    expect(await screen.findAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByRole('textbox')).toHaveValue('Fin');
  });

  it('gives way to the keyboard, and only to that: a somewhat shorter visible area keeps the full height', async () => {
    const heard = new Set<() => void>();
    const view = { height: 873, offsetTop: 0, scale: 1, addEventListener: (_: string, f: () => void) => heard.add(f), removeEventListener: (_: string, f: () => void) => heard.delete(f) };
    vi.stubGlobal('visualViewport', view);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(932);
    show();
    await screen.findByText('High risk');
    const sheet = screen.getByRole('dialog');
    expect(sheet.style.height).toBe(''); // an installed app on an iPhone: short by the status bar
    act(() => { view.height = 540; view.offsetTop = 20; heard.forEach((f) => f()); });
    expect(sheet.style.height).toBe('540px');
    expect(sheet.style.transform).toBe('translateY(20px)');
    act(() => { view.height = 873; view.offsetTop = 0; heard.forEach((f) => f()); });
    expect(sheet.style.height).toBe('');
  });

  it('without a form open the screen follows the board', async () => {
    show();
    await screen.findByText('High risk');
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [finding] }));
    await act(async () => bump.now());
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });
});
