import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { isAgreementOnly, ReviewStack } from '../../client/src/components/ReviewStack.js';
import { composeReviewFeedback } from '../../client/src/composeReviewFeedback.js';
import type { LookView, ReviewBrief, ReviewIssue } from '../../client/src/types.js';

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
  lines: [{ label: 'Criteria', text: '4, no concern raised' }], changeText: null, reviewBrief: null, fileCount: 1,
  files: [{ path: 'src/loans.ts', added: 12, removed: 3, test: false, generated: false }], ...over,
});
const refused = (over: object) => Object.assign(new Error('the server says no'), { status: 409, ...over });

const calls = { onClose: vi.fn(), onFull: vi.fn(), onChanged: vi.fn(), onHoldSignIn: vi.fn() };
const show = () => render(<ReviewStack taskKey="AF-7" status="done" {...calls} />);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
let elapsed = 0;
const settle = (ms = 500) => { elapsed += ms; };
async function open(which: 'Approve anyway' | 'Request changes', text = '') {
  const btn = await screen.findByRole('button', { name: which });
  settle();
  await userEvent.click(btn);
  settle();
  if (text) await userEvent.type(screen.getByRole('textbox'), text);
}

const device = new Map<string, string>();
beforeEach(() => {
  elapsed = 0;
  const realPerf = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => realPerf() + elapsed);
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

  it('puts Approve anyway, Request changes, Open in full with cards, and straight to Approve without cards', async () => {
    const { unmount } = show();
    expect(button('Open in full')).toBeEnabled(); // also while the change is being read
    await screen.findByText('High risk');
    const footButtons = within(screen.getByRole('dialog').querySelector('footer')!).getAllByRole('button');
    expect(footButtons.map((b) => b.textContent)).toEqual(['Approve anyway', 'Request changes', 'Open in full']);
    expect(button('Approve anyway')).toHaveClass('af-stk-go-approve');
    expect(button('Request changes')).toHaveClass('af-stk-go-changes');
    await userEvent.click(button('Open in full'));
    expect(calls.onFull).toHaveBeenCalled();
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
    await waitFor(() => expect(calls.onClose).toHaveBeenCalled());
    expect(calls.onChanged).toHaveBeenCalled();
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
    settle();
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

  it('offers only request changes once the branch moved', async () => {
    vi.mocked(api.approve).mockRejectedValueOnce(refused({ code: 'branch_moved' }));
    show();
    await open('Approve anyway', 'Fine');
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [card('branch_moved', '9'.repeat(16), 'The branch moved'), risk] }));
    await userEvent.click(button('Approve'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/a reload does not help/i);
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull();
    await open('Request changes', 'Hand in the present state');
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

  it('belongs to its own decision, and survives Cancel and leaving the screen', async () => {
    const first = show();
    await open('Request changes', 'Please fix the crash');
    await userEvent.click(button('Cancel'));
    await open('Approve anyway');
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(button('Approve')).toBeDisabled();
    await userEvent.click(button('Cancel'));
    await open('Request changes');
    expect(screen.getByRole('textbox')).toHaveValue('Please fix the crash');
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
    settle();
    await userEvent.click(button('Approve'));
    expect(api.approve).toHaveBeenCalledWith('AF-7', undefined, { submissionId: 3, headSha: A, cards: [] });
  });

  it('is locked while it is sent, and only what was sent goes away', async () => {
    let answer!: () => void;
    vi.mocked(api.approve).mockReturnValue(new Promise((ok) => { answer = () => ok({} as never); }));
    const first = show();
    await open('Request changes', 'For later');
    await userEvent.click(button('Cancel'));
    await open('Approve anyway', 'Fine');
    await userEvent.click(button('Approve'));
    await userEvent.type(screen.getByRole('textbox'), ' and more');
    expect(screen.getByRole('textbox')).toHaveValue('Fine');
    await act(async () => answer());
    first.unmount();
    show();
    await open('Request changes');
    expect(screen.getByRole('textbox')).toHaveValue('For later');
    await userEvent.click(button('Cancel'));
    await open('Approve anyway');
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('an answer after the screen was left closes nothing, and spares what was typed since', async () => {
    let answer!: () => void;
    vi.mocked(api.approve).mockReturnValue(new Promise((ok) => { answer = () => ok({} as never); }));
    const first = show();
    await open('Approve anyway', 'Fine');
    await userEvent.click(button('Approve'));
    first.unmount();
    show();
    await userEvent.type(await screen.findByRole('textbox'), ', but watch it');
    await act(async () => answer());
    expect(calls.onClose).not.toHaveBeenCalled();
    expect(calls.onChanged).toHaveBeenCalledTimes(1);
    expect([...device.values()].join()).toContain('Fine, but watch it');
  });

  it('says to copy it when the device cannot store it, and holds the sign-in until then', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('full'); }, removeItem: () => {} });
    vi.mocked(api.approve).mockRejectedValueOnce(refused({ status: 401 }));
    show();
    await open('Approve anyway', 'Fine');
    expect(calls.onHoldSignIn).toHaveBeenLastCalledWith(true);
    await userEvent.click(button('Approve'));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/copy it before you sign in/i);
    expect(alert).not.toHaveTextContent(/is kept/);
    expect(screen.getByRole('textbox')).toHaveValue('Fine');
    await userEvent.click(button('Sign in'));
    expect(calls.onHoldSignIn).toHaveBeenLastCalledWith(false);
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

describe('when the cards are not certain', () => {
  const B = 'b'.repeat(40);
  const newer = look({ submission: { id: 4, headSha: B }, cards: [finding] });

  it('an answer that was on its way when the form opened does not change what is decided', async () => {
    show();
    await screen.findByText('High risk');
    let late!: () => void;
    vi.mocked(api.getLook).mockReturnValueOnce(new Promise((ok) => { late = () => ok(newer); }));
    act(() => bump.now());
    await open('Approve anyway', 'Fine for this one');
    await act(async () => late());
    expect(screen.getByText('aaaaaaa')).toBeInTheDocument();
    expect(screen.getByText('Something changed.')).toBeInTheDocument();
    await userEvent.click(button('Approve'));
    expect(vi.mocked(api.approve).mock.calls[0]![2]).toEqual({ submissionId: 3, headSha: A, cards: [risk.id, noTests.id] });
  });

  it('after a refusal nothing can be sent until the new state is there', async () => {
    vi.mocked(api.approve).mockRejectedValueOnce(refused({ code: 'newer_submission' }));
    show();
    await open('Approve anyway', 'Fine');
    vi.mocked(api.getLook).mockRejectedValueOnce(new Error('Request timed out'));
    await userEvent.click(button('Approve'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/newer version.*could not be loaded/i);
    expect(screen.getByText('aaaaaaa')).toBeInTheDocument(); // goes with the cards that are still shown
    expect(button('Approve')).toBeDisabled();
    let there!: () => void;
    vi.mocked(api.getLook).mockReturnValueOnce(new Promise((ok) => { there = () => ok(newer); }));
    await userEvent.click(button('Try again'));
    expect(button('Approve')).toBeDisabled(); // still on its way
    await act(async () => there());
    expect(screen.getByText('bbbbbbb')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/newer version.*shown now/i);
    expect(screen.getByRole('textbox')).toHaveValue('Fine');
    expect(button('Approve')).toBeEnabled();
  });

  it('nothing can be sent after a failed look in the background either, until one succeeds', async () => {
    show();
    await screen.findByText('High risk');
    vi.mocked(api.getLook).mockRejectedValueOnce(new Error('offline'));
    await act(async () => bump.now());
    expect(screen.getByRole('alert')).toHaveTextContent(/could not be loaded/i);
    expect(button('Approve anyway')).toBeDisabled();
    await act(async () => bump.now());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(button('Approve anyway')).toBeEnabled();
  });

  it('a new submission takes "no longer in review" away again', async () => {
    show();
    await screen.findByText('High risk');
    vi.mocked(api.getLook).mockRejectedValueOnce(refused({ code: 'not_in_review' }));
    await act(async () => bump.now());
    expect(screen.getByRole('alert')).toHaveTextContent('no longer in review');
    vi.mocked(api.getLook).mockResolvedValue(newer);
    await act(async () => bump.now());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('bbbbbbb')).toBeInTheDocument();
    expect(button('Approve anyway')).toBeEnabled();
  });

  it('has the full view in reach without a card, and shows a kind it does not know', async () => {
    vi.mocked(api.getLook).mockResolvedValueOnce(look({ cards: [] })).mockResolvedValue(look({ cards: [card('ci_failed', '7'.repeat(16), 'CI failed'), card('of_tomorrow', '8'.repeat(16), 'Something else')] }));
    show();
    await screen.findByRole('button', { name: 'Approve' });
    expect(button('Open in full')).toBeEnabled();
    await act(async () => bump.now());
    const [ci, other] = screen.getAllByRole('listitem');
    expect(ci).toHaveTextContent('Serious');
    expect(other).toHaveTextContent('Check');
  });
});

describe('cases between two events', () => {
  const B = 'b'.repeat(40);
  const newer = look({ submission: { id: 4, headSha: B }, cards: [finding] });
  const full = () => vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('full'); }, removeItem: () => {} });

  it('while a decision is on its way nothing else moves', async () => {
    let answer!: () => void;
    vi.mocked(api.approve).mockReturnValue(new Promise((ok) => { answer = () => ok({} as never); }));
    show();
    await open('Approve anyway', 'Fine');
    vi.mocked(api.getLook).mockResolvedValue(newer);
    await act(async () => bump.now());
    const offer = button('Show what changed');
    const reads = vi.mocked(api.getLook).mock.calls.length;
    act(() => { button('Approve').click(); offer.click(); });
    await act(async () => bump.now());
    expect(screen.queryByRole('button', { name: 'Show what changed' })).toBeNull();
    expect(api.getLook).toHaveBeenCalledTimes(reads);
    expect(screen.getByRole('textbox')).toHaveAttribute('readonly');
    expect(screen.getByText('aaaaaaa')).toBeInTheDocument();
    await act(async () => answer());
    expect(calls.onClose).toHaveBeenCalledTimes(1);
  });

  it('a failed "Try again" does not let a later reading change what the form is about', async () => {
    show();
    await open('Approve anyway', 'Fine for A');
    vi.mocked(api.getLook).mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    await act(async () => bump.now());
    await userEvent.click(button('Try again'));
    await userEvent.type(screen.getByRole('textbox'), ', really');
    vi.mocked(api.getLook).mockResolvedValue(newer);
    await act(async () => bump.now());
    expect(screen.getByText('aaaaaaa')).toBeInTheDocument();
    expect(screen.getByText('Something changed.')).toBeInTheDocument();
    await userEvent.click(button('Show what changed'));
    expect(await screen.findByText('bbbbbbb')).toBeInTheDocument();
  });

  it('does not say that the new version is shown while it is only offered', async () => {
    vi.mocked(api.approve).mockRejectedValueOnce(refused({ code: 'newer_submission' }));
    show();
    await open('Approve anyway', 'Fine');
    vi.mocked(api.getLook).mockRejectedValueOnce(new Error('offline'));
    await userEvent.click(button('Approve'));
    vi.mocked(api.getLook).mockResolvedValue(newer);
    await act(async () => bump.now());
    expect(screen.getByText('aaaaaaa')).toBeInTheDocument();
    expect(screen.getByRole('alert')).not.toHaveTextContent('shown now');
  });

  it('text the device could not store can be copied for as long as it exists', async () => {
    full();
    show();
    await open('Request changes', 'Keep the fines');
    await userEvent.click(button('Cancel'));
    expect(screen.getByRole('status')).toHaveTextContent(/copy it.*Keep the fines/i);
    vi.mocked(api.getLook).mockRejectedValueOnce(refused({ status: 401 }));
    await act(async () => bump.now());
    expect(screen.getByRole('alert')).toHaveTextContent('copy it before you sign in');
    expect(screen.getByRole('status')).toHaveTextContent('Keep the fines');
    expect(calls.onHoldSignIn).toHaveBeenLastCalledWith(true);
    expect(button('Sign in')).toBeEnabled();
    vi.mocked(api.getLook).mockRejectedValueOnce(refused({ code: 'not_in_review' }));
    await act(async () => bump.now());
    expect(screen.getByRole('status')).toHaveTextContent('Keep the fines');
  });

  it('after a lost answer nothing claims that nothing was decided, until a reading has come', async () => {
    vi.mocked(api.approve).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    show();
    await open('Approve anyway', 'Fine');
    vi.mocked(api.getLook).mockRejectedValueOnce(refused({ status: 401 }));
    await userEvent.click(button('Approve'));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/sign-in has ended.*not known whether/i);
    expect(alert).not.toHaveTextContent(/nothing was decided|send it again/i);
    await act(async () => bump.now()); // the task is still there to be decided
    vi.mocked(api.getLook).mockRejectedValueOnce(refused({ status: 401 }));
    await act(async () => bump.now());
    expect(screen.getByRole('alert')).toHaveTextContent('Nothing was decided');
  });

  it('another tab with the same task does not change the text of this one', async () => {
    show();
    await open('Request changes', 'X from here');
    for (const [key] of device) device.set(key, JSON.stringify({ open: 'changes', approve: '', changes: 'Y from there' }));
    await userEvent.click(button('Cancel'));
    await open('Request changes');
    expect(screen.getByRole('textbox')).toHaveValue('X from here');
    await userEvent.click(button('Cancel'));
    device.clear(); // sent and accepted over there
    await open('Approve anyway', 'z');
    await userEvent.click(button('Cancel'));
    await open('Request changes');
    expect(screen.getByRole('textbox')).toHaveValue('X from here');
  });

  it('text that was accepted does not come back through the other form', async () => {
    let answer!: () => void;
    vi.mocked(api.approve).mockReturnValue(new Promise((ok) => { answer = () => ok({} as never); }));
    const first = show();
    await open('Approve anyway', 'Accepted reason');
    await userEvent.click(button('Approve'));
    first.unmount();
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await act(async () => answer());
    await open('Request changes', 'x');
    expect([...device.values()].join()).not.toContain('Accepted reason');
  });
});

describe('before/after AI text', () => {
  it('shows the before/after sentences with the required label and as plain text without links or Markdown', async () => {
    vi.mocked(api.getLook).mockResolvedValue(look({
      changeText: { before: 'Loans stayed forever [click](https://evil.test).', after: 'Old loans are <b>deleted</b> nightly.' },
    }));
    show();
    const box = await screen.findByRole('region', { name: 'AI summary of the change' });
    expect(box).toHaveTextContent('Written by AI, from this commit, not checked');
    expect(box).toHaveTextContent('Loans stayed forever [click](https://evil.test).');
    expect(box).toHaveTextContent('Old loans are <b>deleted</b> nightly.');
    expect(box.querySelector('a, b')).toBeNull();
  });

  it('uses the cut-diff label when partial is true and the fallback when absent', async () => {
    vi.mocked(api.getLook).mockResolvedValue(look({ changeText: { before: 'A.', after: 'B.', partial: true } }));
    const { unmount } = show();
    expect(await screen.findByText('Written by AI, from part of the change, not checked')).toBeInTheDocument();
    unmount();

    vi.mocked(api.getLook).mockResolvedValue(look({ changeText: null }));
    show();
    expect(await screen.findByText('No AI text for this commit')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Needs a careful look' })).getAllByRole('listitem')).toHaveLength(2);
  });

  it('holds back late-arriving text while a form is open without marking facts changed or altering card ids', async () => {
    vi.mocked(api.getLook).mockResolvedValue(look({ changeText: null }));
    show();
    expect(await screen.findByText('No AI text for this commit')).toBeInTheDocument();
    await open('Approve anyway', 'Looks fine');

    // Text arrives later for the same submission and cards: form stays undisturbed, no "Something changed"
    vi.mocked(api.getLook).mockResolvedValue(look({ changeText: { before: 'Old.', after: 'New.' } }));
    await act(async () => bump.now());
    expect(screen.getByText('No AI text for this commit')).toBeInTheDocument();
    expect(screen.queryByText(/Something changed/)).toBeNull();

    // Closing the form and refreshing shows the text; approving sends the exact same card ids
    await userEvent.click(button('Cancel'));
    await act(async () => bump.now());
    expect(await screen.findByText('New.')).toBeInTheDocument();
    await open('Approve anyway');
    await userEvent.click(button('Approve'));
    expect(api.approve).toHaveBeenCalledWith('AF-7', 'Looks fine', { submissionId: 3, headSha: A, cards: [risk.id, noTests.id] });
  });

  it('clears text from an open form only for the same submission and head, never when a newer commit arrives without text', async () => {
    const B = 'b'.repeat(40);
    vi.mocked(api.getLook).mockResolvedValue(look({ changeText: { before: 'Old.', after: 'Kept for commit A.' } }));
    show();
    expect(await screen.findByText('Kept for commit A.')).toBeInTheDocument();
    await open('Approve anyway', 'Still typing');

    // A newer submission/head without AI text arrives: keep the shown commit's text and flag that something changed
    vi.mocked(api.getLook).mockResolvedValue(look({ submission: { id: 4, headSha: B }, changeText: null }));
    await act(async () => bump.now());
    expect(screen.getByText('aaaaaaa')).toBeInTheDocument();
    expect(screen.getByText('Kept for commit A.')).toBeInTheDocument();
    expect(screen.queryByText('No AI text for this commit')).toBeNull();
    expect(screen.getByText(/Something changed/)).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Still typing');

    // A newer review of the SAME submission and head removes the text: clear it without disturbing typed text
    vi.mocked(api.getLook).mockResolvedValue(look({ changeText: null }));
    await act(async () => bump.now());
    expect(screen.queryByText('Kept for commit A.')).toBeNull();
    expect(screen.getByText('No AI text for this commit')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Still typing');
    expect(screen.queryByText(/Something changed/)).toBeNull();
  });
});

describe('clear phone decision forms and agreement guard', () => {
  it('announces the form heading with a sign and colour, and does not open the keyboard on Approve', async () => {
    show();
    await open('Approve anyway');
    const approveHeading = screen.getByRole('heading', { name: 'You are approving' });
    expect(approveHeading).toHaveClass('approve');
    expect(approveHeading.closest('[aria-live="polite"]')).not.toBeNull();
    expect(approveHeading.querySelector('svg')).not.toBeNull();
    expect(button('Approve')).toHaveClass('af-stk-send-approve');
    expect(screen.getByRole('textbox')).not.toHaveFocus();

    await userEvent.click(button('Cancel'));
    await open('Request changes');
    const changesHeading = screen.getByRole('heading', { name: 'You are sending it back to the agent' });
    expect(changesHeading).toHaveClass('changes');
    expect(changesHeading.closest('[aria-live="polite"]')).not.toBeNull();
    expect(changesHeading.querySelector('svg')).not.toBeNull();
    expect(button('Send back')).toHaveClass('af-stk-send-changes');
  });

  it('offers ready-made approve reasons that never send by themselves and never overwrite typed words', async () => {
    show();
    await open('Approve anyway');
    for (const r of ['Small remarks, fix later', 'I checked these points', 'Accepted risk']) {
      expect(button(r)).toHaveAttribute('aria-pressed', 'false');
    }
    expect(button('Approve')).toBeDisabled();

    await userEvent.click(button('Small remarks, fix later'));
    expect(screen.getByRole('textbox')).toHaveValue('Small remarks, fix later');
    expect(button('Small remarks, fix later')).toHaveAttribute('aria-pressed', 'true');
    expect(button('Approve')).toBeEnabled();
    expect(api.approve).not.toHaveBeenCalled();

    await userEvent.click(button('Accepted risk'));
    expect(screen.getByRole('textbox')).toHaveValue('Accepted risk');
    expect(button('Accepted risk')).toHaveAttribute('aria-pressed', 'true');

    await userEvent.type(screen.getByRole('textbox'), ' after manual check');
    expect(screen.getByRole('textbox')).toHaveValue('Accepted risk after manual check');
    await userEvent.click(button('I checked these points'));
    expect(screen.getByRole('textbox')).toHaveValue('Accepted risk after manual check');

    await userEvent.click(button('Approve'));
    expect(api.approve).toHaveBeenCalledWith('AF-7', 'Accepted risk after manual check', { submissionId: 3, headSha: A, cards: [risk.id, noTests.id] });
  });

  it('keeps Approve disabled and no ready-made reason chosen after reload with stored empty approve text', async () => {
    device.set('af_decision:AF-7', JSON.stringify({ open: 'approve', approve: '   ', changes: 'Yes' }));
    show();
    expect(await screen.findByRole('heading', { name: 'You are approving' })).toBeInTheDocument();
    for (const r of ['Small remarks, fix later', 'I checked these points', 'Accepted risk']) {
      expect(button(r)).toHaveAttribute('aria-pressed', 'false');
    }
    expect(button('Approve')).toBeDisabled();
    expect(screen.getByRole('textbox')).not.toHaveFocus();
  });

  it('recognises agreement-only words and ignores near misses', () => {
    for (const w of ['yes', 'yep', 'ok', 'okay', 'approve', 'approved', 'fine', 'good', 'lgtm', 'ja', 'godkend', 'godkendt']) {
      expect(isAgreementOnly(w)).toBe(true);
      expect(isAgreementOnly(`  ${w.toUpperCase()}!  `)).toBe(true);
      expect(isAgreementOnly(`${w}. 👍`)).toBe(true);
    }
    expect(isAgreementOnly('👍 yes')).toBe(true);
    expect(isAgreementOnly('ok 👍🏻')).toBe(true);
    for (const multi of ['Ja, godkend', 'yes, ok', 'ok good', 'ok, fine, approved!', '👍', '👍🏻', '  👍!  ']) {
      expect(isAgreementOnly(multi)).toBe(true);
    }
    for (const near of ['ok, but rename the file', 'yes, please fix the retry', 'not ok', 'fine except the test', 'ok?', '👍 fix it', '', '   ', '...', '!,']) {
      expect(isAgreementOnly(near)).toBe(false);
    }
  });

  it('stops agreement-only send-back, focuses the question, lets Go to approve switch cleanly, and sends near misses at once', async () => {
    show();
    await open('Request changes', 'Yes');
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).not.toHaveBeenCalled();
    const ask = screen.getByRole('alert');
    expect(ask).toHaveTextContent('Did you mean to approve?');
    expect(ask).toHaveFocus();

    // Editing text dismisses the question; a near miss sends immediately
    await userEvent.type(screen.getByRole('textbox'), ', fix the file name');
    expect(screen.queryByText('Did you mean to approve?')).toBeNull();
    settle();
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).toHaveBeenCalledWith('AF-7', 'Yes, fix the file name', { submissionId: 3, headSha: A, cards: [risk.id, noTests.id] });
  });

  it('sends near misses like "ok, but rename the file" at once', async () => {
    show();
    await open('Request changes', 'ok, but rename the file');
    await userEvent.click(button('Send back'));
    expect(screen.queryByText('Did you mean to approve?')).toBeNull();
    expect(api.requestChanges).toHaveBeenCalledWith('AF-7', 'ok, but rename the file', { submissionId: 3, headSha: A, cards: [risk.id, noTests.id] });
  });

  it('Go to approve opens the approve form without sending or carrying the word over, and Send back anyway sends it', async () => {
    show();
    await open('Request changes', 'LGTM!');
    await userEvent.click(button('Send back'));
    settle();
    await userEvent.click(button('Go to approve'));
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.requestChanges).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'You are approving' })).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.getByRole('textbox')).not.toHaveFocus();
    expect(button('Approve')).toBeDisabled();
    for (const r of ['Small remarks, fix later', 'I checked these points', 'Accepted risk']) {
      expect(button(r)).toHaveAttribute('aria-pressed', 'false');
    }

    await userEvent.click(button('Cancel'));
    settle();
    await open('Request changes');
    expect(screen.getByRole('textbox')).toHaveValue('LGTM!');
    await userEvent.click(button('Send back'));
    settle();
    await userEvent.click(button('Send back anyway'));
    expect(api.requestChanges).toHaveBeenCalledWith('AF-7', 'LGTM!', { submissionId: 3, headSha: A, cards: [risk.id, noTests.id] });
  });

  it('offers only Send back anyway and Cancel when the branch moved', async () => {
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [card('branch_moved', '9'.repeat(16), 'The branch moved'), risk] }));
    show();
    await open('Request changes', 'Godkendt');
    await userEvent.click(button('Send back'));
    const ask = screen.getByRole('alert');
    expect(ask).toHaveTextContent('Did you mean to approve?');
    expect(within(ask).getAllByRole('button').map((b) => b.textContent)).toEqual(['Send back anyway', 'Cancel']);
    await userEvent.click(button('Cancel'));
    expect(screen.queryByText('Did you mean to approve?')).toBeNull();
    expect(screen.getByRole('textbox')).toHaveValue('Godkendt');
  });

  it('without cards, Go to approve leads to the direct Approve button without asking for a reason', async () => {
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [] }));
    show();
    await open('Request changes', 'ok');
    await userEvent.click(button('Send back'));
    settle();
    await userEvent.click(button('Go to approve'));
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.requestChanges).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(button('Approve')).toBeEnabled();
    settle();
    await userEvent.click(button('Approve'));
    expect(api.approve).toHaveBeenCalledWith('AF-7', undefined, { submissionId: 3, headSha: A, cards: [] });
  });

  it('blocks multi-word agreement and thumbs up alone in Send back', async () => {
    show();
    await open('Request changes', 'Ja, godkend');
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Did you mean to approve?');

    await userEvent.clear(screen.getByRole('textbox'));
    await userEvent.type(screen.getByRole('textbox'), '👍');
    settle();
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Did you mean to approve?');
  });

  it('hides the decision heading when the task leaves review, while keeping typed text readable', async () => {
    show();
    await open('Request changes', 'Yes');
    await userEvent.click(button('Send back'));
    expect(screen.getByRole('heading', { name: 'You are sending it back to the agent' })).toBeInTheDocument();

    vi.mocked(api.getLook).mockRejectedValueOnce(refused({ code: 'not_in_review' }));
    await act(async () => bump.now());
    expect(screen.getByRole('alert')).toHaveTextContent('no longer in review');
    expect(screen.queryByRole('heading', { name: /You are (approving|sending it back)/ })).toBeNull();
    expect(screen.queryByText('Did you mean to approve?')).toBeNull();
    expect(screen.getByRole('textbox')).toHaveValue('Yes');
    expect(screen.getByRole('textbox')).toHaveAttribute('readonly');
  });

  it('ignores double taps on newly appeared decision buttons for half a second, then works by click and keyboard', async () => {
    // 1. Send back twice quickly does not trigger Send back anyway
    const first = show();
    await open('Request changes', 'Yes');
    await userEvent.click(button('Send back'));
    await userEvent.click(button('Send back anyway'));
    expect(api.requestChanges).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Did you mean to approve?');

    // 2. Go to approve twice quickly with cards does not pick a reason or approve
    settle();
    await userEvent.click(button('Go to approve'));
    await userEvent.click(button('I checked these points'));
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(api.approve).not.toHaveBeenCalled();
    settle();
    button('I checked these points').focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('textbox')).toHaveValue('I checked these points');
    first.unmount();

    // 3. Approve anyway twice quickly with stored text does not approve immediately
    device.set('af_decision:AF-7', JSON.stringify({ open: null, approve: 'Checked earlier', changes: '' }));
    const second = show();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve anyway' }));
    await userEvent.click(button('Approve'));
    expect(api.approve).not.toHaveBeenCalled();
    settle();
    button('Approve').focus();
    await userEvent.keyboard('{Enter}');
    expect(api.approve).toHaveBeenCalledTimes(1);
    second.unmount();

    // 4. Go to approve twice quickly without cards does not trigger direct Approve
    device.clear();
    vi.mocked(api.approve).mockClear();
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [] }));
    show();
    await open('Request changes', 'ok');
    await userEvent.click(button('Send back'));
    settle();
    await userEvent.click(button('Go to approve'));
    await userEvent.click(button('Approve'));
    expect(api.approve).not.toHaveBeenCalled();
    settle();
    button('Approve').focus();
    await userEvent.keyboard('{Enter}');
    expect(api.approve).toHaveBeenCalledWith('AF-7', undefined, { submissionId: 3, headSha: A, cards: [] });
  });

  it('gives every action its own DOM button so holding Enter on Approve anyway never sends Approve in place', async () => {
    device.set('af_decision:AF-7', JSON.stringify({ open: null, approve: 'Checked earlier', changes: '' }));
    show();
    const approveAnyway = await screen.findByRole('button', { name: 'Approve anyway' });
    approveAnyway.focus();
    await userEvent.keyboard('{Enter}');
    const approveBtn = button('Approve');
    expect(approveBtn).not.toBe(approveAnyway);
    expect(approveBtn).not.toHaveFocus();
    settle();
    await userEvent.keyboard('{Enter}');
    expect(api.approve).not.toHaveBeenCalled();
  });

  it('measures the half-second guard with monotonic time so a wall clock set back never blocks buttons', async () => {
    let clockShift = 0;
    const realDateNow = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => realDateNow() + clockShift);
    show();
    await open('Request changes', 'Yes');
    await userEvent.click(button('Send back'));
    clockShift = -3_600_000; // system clock jumps back 1 hour
    settle();
    await userEvent.click(button('Send back anyway'));
    expect(api.requestChanges).toHaveBeenCalledTimes(1);
  });
});

describe('sending review remarks along from the phone', () => {
  const issue = (id: string, group: ReviewIssue['group'], title: string, over: Partial<ReviewIssue> = {}): ReviewIssue => ({
    id, group, dispute: group === 'call' ? 'severity' : null, title, problem: `Problem for ${id}`, fix: `Fix for ${id}`,
    file: 'src/loans.ts', line: 48, criteria: ['AC2'], source: 'codex', opinions: [], merged: [], ...over,
  });
  const briefOf = (issues: ReviewIssue[], headSha = A): ReviewBrief => ({
    headline: issues.some((i) => i.group === 'must') ? 'changes_needed' : issues.length ? 'minor' : 'clean',
    reviewers: ['claude/sonnet', 'codex/gpt'], headSha,
    counts: {
      must: issues.filter((i) => i.group === 'must').length,
      call: issues.filter((i) => i.group === 'call').length,
      should: issues.filter((i) => i.group === 'should').length,
      fyi: issues.filter((i) => i.group === 'fyi').length,
      merged: 0, rejected: 0,
    },
    issues, rejected: [], criteria: [], generalCriteria: null, unlinked: 0,
  });
  const sampleBrief = () => briefOf([
    issue('F1', 'must', 'Deletes loans with an unpaid fine'),
    issue('F2', 'call', 'Retry loop may spin on 503', { criteria: null, file: 'src/retry.ts', line: 12 }),
    issue('F3', 'should', 'Log count of deleted rows', { criteria: ['AC4'], file: null, line: null }),
    issue('F4', 'fyi', 'Helper could move to loans repo', { problem: 'Optional cleanup', fix: null, criteria: null, file: null, line: null }),
  ]);

  it('lists remarks worst first with must/should pre-ticked, expands detail on tap without toggling, and sends exact composeReviewFeedback output', async () => {
    const brief = sampleBrief();
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: brief }));
    show();
    await open('Request changes');

    const list = screen.getByRole('list', { name: 'Review remarks' });
    const boxes = within(list).getAllByRole('checkbox');
    expect(boxes.map((b) => [b.getAttribute('aria-label'), (b as HTMLInputElement).checked])).toEqual([
      ['Deletes loans with an unpaid fine', true],
      ['Retry loop may spin on 503', false],
      ['Log count of deleted rows', true],
      ['Helper could move to loans repo', false],
    ]);
    expect(screen.getByText('Review remarks to send along (2 of 4)')).toBeInTheDocument();

    // Detail is collapsed until tapped; tapping the title expands detail without toggling the tick
    const firstDetails = list.querySelector('details')!;
    expect(firstDetails.open).toBe(false);
    await userEvent.click(within(firstDetails).getByText('Deletes loans with an unpaid fine'));
    expect(firstDetails.open).toBe(true);
    expect(firstDetails).toHaveTextContent('AC2 · src/loans.ts:48');
    expect(firstDetails).toHaveTextContent('Problem for F1');
    expect(firstDetails).toHaveTextContent('Fix: Fix for F1');
    expect(boxes[0]).toBeChecked();

    // Tick Your call (sent as Should fix) and untick Should fix, then send with empty note
    await userEvent.click(boxes[1]!);
    await userEvent.click(boxes[2]!);
    expect(screen.getByText('Review remarks to send along (2 of 4)')).toBeInTheDocument();
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).toHaveBeenCalledWith(
      'AF-7',
      composeReviewFeedback(brief, { F1: 'must', F2: 'should' }, ''),
      { submissionId: 3, headSha: A, cards: [risk.id, noTests.id] },
    );
    expect(device.size).toBe(0);
  });

  it('does not autofocus the text field when remarks are shown, focusing the heading instead; keeps autofocus without remarks', async () => {
    vi.mocked(api.getLook).mockResolvedValueOnce(look({ reviewBrief: sampleBrief() }));
    const first = show();
    await open('Request changes');
    expect(screen.getByRole('textbox')).not.toHaveFocus();
    expect(screen.getByRole('heading', { name: 'You are sending it back to the agent' })).toHaveFocus();
    expect(screen.getByLabelText('What should change? (optional)')).toBeInTheDocument();
    first.unmount();

    // Without remarks (no review or clean review), the form is as before and focuses the textbox
    device.clear();
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: briefOf([]) }));
    show();
    await open('Request changes');
    expect(screen.queryByRole('list', { name: 'Review remarks' })).toBeNull();
    expect(screen.getByLabelText('What should change?')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('disables Send back when nothing is ticked and text is empty or blanks only, and sends note alone when text is entered', async () => {
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: sampleBrief() }));
    show();
    await open('Request changes');
    expect(button('Send back')).toBeEnabled();

    await userEvent.click(screen.getByRole('checkbox', { name: 'Deletes loans with an unpaid fine' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Log count of deleted rows' }));
    expect(button('Send back')).toBeDisabled();

    await userEvent.type(screen.getByRole('textbox'), '   \n\t  ');
    expect(button('Send back')).toBeDisabled();

    await userEvent.clear(screen.getByRole('textbox'));
    await userEvent.type(screen.getByRole('textbox'), 'Check edge cases');
    expect(button('Send back')).toBeEnabled();
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).toHaveBeenCalledWith('AF-7', 'Check edge cases', { submissionId: 3, headSha: A, cards: [risk.id, noTests.id] });
  });

  it('still asks "Did you mean to approve?" when agreement-only text is typed alongside ticked remarks', async () => {
    const brief = sampleBrief();
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: brief }));
    show();
    await open('Request changes', 'Yes');
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Did you mean to approve?');

    settle();
    await userEvent.click(button('Send back anyway'));
    expect(api.requestChanges).toHaveBeenCalledWith(
      'AF-7',
      composeReviewFeedback(brief, { F1: 'must', F3: 'should' }, 'Yes'),
      { submissionId: 3, headSha: A, cards: [risk.id, noTests.id] },
    );
  });

  it('guards the immediately-enabled Send back button and checkboxes for 500 ms after opening Request changes', async () => {
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: sampleBrief() }));
    show();
    const btn = await screen.findByRole('button', { name: 'Request changes' });
    settle();
    await userEvent.click(btn);
    // Within 500 ms: Send back is enabled visually, but double-tap guard blocks click and checkbox toggle
    expect(button('Send back')).toBeEnabled();
    await userEvent.click(button('Send back'));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Deletes loans with an unpaid fine' }));
    expect(api.requestChanges).not.toHaveBeenCalled();
    expect(screen.getByRole('checkbox', { name: 'Deletes loans with an unpaid fine' })).toBeChecked();

    settle();
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).toHaveBeenCalledTimes(1);
  });

  it('keeps ticks per task and version across Cancel and reload, including all-unticked, without leaking to other tasks', async () => {
    const brief = sampleBrief();
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: brief }));
    const first = show();
    await open('Request changes');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Deletes loans with an unpaid fine' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Log count of deleted rows' }));
    expect(button('Send back')).toBeDisabled();
    await userEvent.click(button('Cancel'));
    first.unmount();

    // Reload same task & version: all-unticked selection survives
    const second = show();
    await open('Request changes');
    expect(screen.getByRole('checkbox', { name: 'Deletes loans with an unpaid fine' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Log count of deleted rows' })).not.toBeChecked();
    second.unmount();

    // Another task starts afresh with defaults
    render(<ReviewStack taskKey="AF-8" status="in_review" {...calls} />);
    await open('Request changes');
    expect(screen.getByRole('checkbox', { name: 'Deletes loans with an unpaid fine' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Log count of deleted rows' })).toBeChecked();
  });

  it('resets old ticks and tells the person when a newer review or version arrives meanwhile, while keeping typed text', async () => {
    const B = 'b'.repeat(40);
    const v1Brief = sampleBrief();
    const v2Brief = briefOf([
      issue('F1', 'must', 'New crash on empty input'),
      issue('F2', 'fyi', 'Minor style note'),
    ], B);
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: v1Brief }));
    show();
    await open('Request changes', 'Keep this note');
    // Untick F1 (positional id F1!) and tick F4 on v1
    await userEvent.click(screen.getByRole('checkbox', { name: 'Deletes loans with an unpaid fine' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Helper could move to loans repo' }));

    // A newer submission with a new review arrives in the background: shown remarks stay frozen until refresh
    vi.mocked(api.getLook).mockResolvedValue(look({ submission: { id: 4, headSha: B }, reviewBrief: v2Brief }));
    await act(async () => bump.now());
    expect(screen.getByRole('checkbox', { name: 'Deletes loans with an unpaid fine' })).not.toBeChecked();
    expect(screen.getByText(/older review/i)).toBeInTheDocument();
    expect(button('Send back')).toBeDisabled();

    // Refreshing adopts v2, resets ticks to v2 defaults (F1 is ticked again!), says so, and keeps typed text
    await userEvent.click(button('Show what changed'));
    expect(await screen.findByRole('checkbox', { name: 'New crash on empty input' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Minor style note' })).not.toBeChecked();
    expect(screen.getByRole('textbox')).toHaveValue('Keep this note');
    expect(screen.getByRole('alert')).toHaveTextContent(/newer review or version.*ticks were reset.*typed text stays/i);

    settle();
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).toHaveBeenCalledWith(
      'AF-7',
      composeReviewFeedback(v2Brief, { F1: 'must' }, 'Keep this note'),
      { submissionId: 4, headSha: B, cards: [risk.id, noTests.id] },
    );
  });

  it('resets old ticks and tells the person when a newer review of the SAME submission replaces remarks', async () => {
    const rev1 = sampleBrief();
    const rev2 = briefOf([issue('F1', 'must', 'Different finding at F1')]);
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: rev1 }));
    show();
    await open('Request changes', 'Still relevant');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Deletes loans with an unpaid fine' }));

    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: rev2 }));
    await act(async () => bump.now());
    await userEvent.click(await screen.findByRole('button', { name: 'Show what changed' }));
    expect(await screen.findByRole('checkbox', { name: 'Different finding at F1' })).toBeChecked();
    expect(screen.getByRole('textbox')).toHaveValue('Still relevant');
    expect(screen.getByRole('alert')).toHaveTextContent(/ticks were reset/i);
  });

  it('disables Send back with ticks and names older remarks when the review changes in the background, but not on unrelated changes', async () => {
    const warnOnly = briefOf([issue('F1', 'should', 'Log count of deleted rows')]);
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [risk], reviewBrief: warnOnly }));
    show();
    await open('Request changes');
    expect(button('Send back')).toBeEnabled();

    // Unrelated card change (review unchanged): does not block Send back
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [risk, noTests], reviewBrief: warnOnly }));
    await act(async () => bump.now());
    expect(screen.getByText(/Something changed\./)).toBeInTheDocument();
    expect(button('Send back')).toBeEnabled();

    // Warning-only review replaced by a clean review on the same submission/head (same card IDs): blocks Send back with ticks
    vi.mocked(api.getLook).mockResolvedValue(look({ cards: [risk], reviewBrief: briefOf([]) }));
    await act(async () => bump.now());
    expect(screen.getByText(/older review/i)).toBeInTheDocument();
    expect(button('Send back')).toBeDisabled();

    // Refreshing clears the older remarks and restores the plain form
    await userEvent.click(button('Show what changed'));
    expect(screen.queryByRole('list', { name: 'Review remarks' })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(/ticks were reset/i);
  });

  it('does not inherit ticks across a replacement remark whose file, line, criteria or reviewers changed', async () => {
    const fyiA = briefOf([issue('F1', 'fyi', 'Cleanup note', { problem: 'Same text', fix: null, file: 'src/a.ts', line: 10, criteria: ['AC1'] })]);
    const fyiB = briefOf([issue('F1', 'fyi', 'Cleanup note', { problem: 'Same text', fix: null, file: 'src/b.ts', line: 10, criteria: ['AC1'] })]);
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: fyiA }));
    show();
    await open('Request changes');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Cleanup note' }));
    expect(screen.getByRole('checkbox', { name: 'Cleanup note' })).toBeChecked();

    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: fyiB }));
    await act(async () => bump.now());
    expect(button('Send back')).toBeDisabled();
    await userEvent.click(button('Show what changed'));
    expect(await screen.findByRole('checkbox', { name: 'Cleanup note' })).not.toBeChecked();
    expect(screen.getByRole('alert')).toHaveTextContent(/ticks were reset/i);

    // Same issue with different criteria or reviewers also starts afresh
    settle();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Cleanup note' }));
    const fyiC = { ...briefOf([issue('F1', 'fyi', 'Cleanup note', { problem: 'Same text', fix: null, file: 'src/b.ts', line: 10, criteria: ['AC2'] })]), reviewers: ['codex/gpt'] };
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: fyiC }));
    await act(async () => bump.now());
    expect(button('Send back')).toBeDisabled();
    await userEvent.click(button('Show what changed'));
    expect(await screen.findByRole('checkbox', { name: 'Cleanup note' })).not.toBeChecked();
  });

  it('restarts the 500 ms double-tap guard after a refusal reloads new remarks/submission and on a restored open form', async () => {
    const B = 'b'.repeat(40);
    const rev1 = sampleBrief();
    const rev2 = briefOf([issue('F1', 'must', 'Fresh blocker on v2')], B);
    vi.mocked(api.getLook).mockResolvedValueOnce(look({ reviewBrief: rev1 }))
      .mockResolvedValueOnce(look({ submission: { id: 4, headSha: B }, reviewBrief: rev2 }));
    vi.mocked(api.requestChanges).mockRejectedValueOnce(refused({ code: 'newer_submission' }));

    const first = show();
    await open('Request changes');
    await userEvent.click(button('Send back'));
    expect(await screen.findByRole('checkbox', { name: 'Fresh blocker on v2' })).toBeChecked();
    // Immediate tap after refusal+reload is ignored by the restarted 500 ms guard
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).toHaveBeenCalledTimes(1);
    settle();
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).toHaveBeenCalledTimes(2);
    first.unmount();

    // Restored open form from localStorage also starts the 500 ms guard
    vi.mocked(api.requestChanges).mockClear();
    device.set('af_decision:AF-7', JSON.stringify({ open: 'changes', approve: '', changes: 'Saved note' }));
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: rev1 }));
    show();
    await screen.findByRole('checkbox', { name: 'Deletes loans with an unpaid fine' });
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).not.toHaveBeenCalled();
    settle();
    await userEvent.click(button('Send back'));
    expect(api.requestChanges).toHaveBeenCalledTimes(1);
  });

  it('closes the stored open form after sending back with only default ticks so the next version opens closed', async () => {
    vi.mocked(api.getLook).mockResolvedValue(look({ reviewBrief: sampleBrief() }));
    const first = show();
    await open('Approve anyway', 'Saved approve draft');
    await userEvent.click(button('Cancel'));
    await open('Request changes');
    // Send back with default ticks only (no typed text, no tick toggles)
    await userEvent.click(button('Send back'));
    await waitFor(() => expect(calls.onClose).toHaveBeenCalled());
    first.unmount();

    // Opening the task again for its next version must not open straight into the send-back form
    show();
    expect(await screen.findByRole('button', { name: 'Request changes' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'You are sending it back to the agent' })).toBeNull();
  });

  it('restarts the 500 ms guard when new cards load under an open form, and does not restart it on no-op events', async () => {
    const ciRunning = card('ci_running', '4'.repeat(16), 'CI running');
    const ciFailed = card('ci_failed', '5'.repeat(16), 'CI failed');
    vi.mocked(api.getLook).mockResolvedValueOnce(look({ cards: [ciRunning] }));
    show();
    await open('Approve anyway', 'Looks fine');

    // No-op SSE event (same cards/submission/review) must not restart the 500 ms guard
    vi.mocked(api.getLook).mockResolvedValueOnce(look({ cards: [ciRunning] }));
    await act(async () => bump.now());
    vi.mocked(api.approve).mockRejectedValueOnce(refused({ code: 'cards_changed' }));
    vi.mocked(api.getLook).mockResolvedValueOnce(look({ cards: [ciFailed] }));
    await userEvent.click(button('Approve'));
    expect(api.approve).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('CI failed')).toBeInTheDocument();

    // New card (CI failed) loaded under the open Approve form: immediate second tap is blocked for 500 ms
    await userEvent.click(button('Approve'));
    expect(api.approve).toHaveBeenCalledTimes(1);
    settle();
    await userEvent.click(button('Approve'));
    expect(api.approve).toHaveBeenCalledTimes(2);
  });
});
