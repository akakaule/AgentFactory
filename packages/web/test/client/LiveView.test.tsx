import { useState } from 'react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LiveView } from '../../client/src/views/LiveView.js';
import { Modal } from '../../client/src/components/Modal.js';
import { robotFor } from '../../client/src/components/FactoryArt.js';

vi.mock('../../client/src/api.js', () => ({
  api: {
    listAgents: vi.fn(), listSupervisors: vi.fn().mockResolvedValue([]),
    getAttention: vi.fn().mockResolvedValue({ occurrences: [], outbox: [] }),
    addComment: vi.fn().mockResolvedValue({}), reassign: vi.fn().mockResolvedValue({}),
  },
}));

async function getApiMock() {
  const mod = await import('../../client/src/api.js');
  return mod.api as unknown as {
    listAgents: ReturnType<typeof vi.fn>;
    addComment: ReturnType<typeof vi.fn>;
    reassign: ReturnType<typeof vi.fn>;
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const agent = (over: Record<string, any> = {}) => ({
  // each task's session has its own id, and a test gives the task's next session another one
  agentSessionId: Number((over.key ?? 'AF-12').match(/\d+$/)?.[0]),
  key: 'AF-12', title: 'Build the thing', status: 'in_progress', workspace: 'repo-a', stage: 'implementation',
  label: 'worker-1', phase: 'running build', phaseAt: new Date().toISOString(),
  recent: [{ msg: 'running build', at: new Date().toISOString() }],
  tokensIn: 4100, tokensOut: 900, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(),
  ...over,
});

/** A promise settled by hand, so an answer can arrive late. */
function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** An answer in which the server says no. An error without a status is a lost answer. */
const refusal = (message: string, status = 409) => Object.assign(new Error(message), { status });

const NOTE_UNKNOWN = 'Could not confirm that the note was sent. Check the task\'s activity before sending it again.';
const REASSIGN_UNKNOWN = 'Could not confirm the reassign. Check the task before reassigning it again.';

/** The error the real client gives when the server does not answer in time. */
async function timeoutError() {
  const real = await vi.importActual<typeof import('../../client/src/api.js')>('../../client/src/api.js');
  const fetching = vi.spyOn(globalThis, 'fetch').mockImplementation((_, init) => new Promise((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  vi.useFakeTimers();
  const failed = real.api.getBuild().then(() => { throw new Error('answered'); }, (e: Error) => e);
  await vi.advanceTimersByTimeAsync(real.REQUEST_TIMEOUT_MS);
  vi.useRealTimers();
  fetching.mockRestore();
  return failed;
}

/** The belt from left to right: the robot's name and task, or 'Idle'. */
const belt = () => [...document.querySelectorAll('.af-line-cell')].map((cell) =>
  cell.querySelector('.af-line-task')?.getAttribute('aria-label')?.split(', ').slice(0, 2).join(' ') ?? 'Idle');
const fleet = (...numbers: number[]) => numbers.map((n) => agent({ key: `AF-${n}`, title: `Task ${n}` }));
const poll = () => act(() => vi.advanceTimersByTimeAsync(2500));

describe('LiveView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Node's file-less storage shadows jsdom's implementation.
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('opts into the assembly line, remembers it and lets the user return to the original list', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent({ host: 'builder', label: 'bot-alpha' })]);
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const first = render(<LiveView onOpen={onOpen} />);
    expect(screen.getByRole('button', { name: 'List', pressed: true })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Assembly line' }));
    const station = await screen.findByRole('button', { name: /AF-12.*Build the thing/ });
    expect(station).toHaveTextContent('Implement');
    expect(station).toHaveTextContent('running build');
    expect(station).toHaveTextContent('builder');
    expect(station).toHaveTextContent('bot-alpha');
    await user.click(station);
    expect(onOpen).toHaveBeenCalledWith('AF-12');
    first.unmount();
    render(<LiveView onOpen={onOpen} />);
    expect(screen.getByRole('button', { name: 'Assembly line', pressed: true })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'List' }));
    expect(await screen.findByText('Build the thing')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Factory floor' })).not.toBeInTheDocument();
  });

  it('keeps the toggle available when idle and never invents tasks or activity', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([]);
    vi.stubGlobal('localStorage', { ...localStorage, setItem: () => { throw new Error('Storage disabled'); } });
    const user = userEvent.setup();
    render(<LiveView onOpen={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Assembly line' }));
    const floor = await screen.findByRole('region', { name: 'Factory floor' });
    expect(within(floor).queryByRole('button', { name: /AF-/ })).toBeNull();
    expect(screen.getByText('No agents running')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Reassign/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'List' }));
    expect(screen.getByText('No agents running')).toBeVisible();
  });

  it('shows more than five workers, handles quiet sessions, and filters real milestones newest first', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([
      agent({ key: 'AF-1', recent: [{ at: '2026-01-03T02:03:04Z', msg: 'Newer event' }] }),
      ...[2, 3, 4, 5].map(n => agent({ key: `AF-${n}`, recent: [], label: null })),
      agent({ key: 'AF-6', stage: 'description', heartbeatAt: '2020-01-01T00:00:00Z',
        recent: [{ at: '2026-01-01T02:03:04Z', msg: 'Older event' }] }),
    ]);
    const onOpen = vi.fn();
    const user = userEvent.setup();
    render(<LiveView onOpen={onOpen} />);
    await user.click(screen.getByRole('button', { name: 'Assembly line' }));
    const floor = within(await screen.findByRole('region', { name: 'Factory floor' }));
    expect(floor.getAllByRole('button', { name: /^Note for/ })).toHaveLength(6);
    const sixth = floor.getByRole('button', { name: /AF-6,/ });
    expect(sixth).toHaveTextContent('Spec');
    expect(sixth).toHaveTextContent(/quiet/i);
    const feed = within(screen.getByRole('region', { name: 'Live activity' }));
    expect(feed.getAllByRole('button')[0]).toHaveTextContent('Newer event');
    const filter = feed.getByRole('combobox');
    await user.selectOptions(filter, feed.getByRole('option', { name: /AF-6/ }));
    expect(feed.queryByText('Newer event')).toBeNull();
    await user.click(feed.getByText('Older event'));
    expect(onOpen).toHaveBeenCalledWith('AF-6');
  });

  it('preserves note drafts and two-click reassign in the factory', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);
    const user = userEvent.setup();
    render(<LiveView onOpen={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /^Note for/ }));
    await user.type(screen.getByRole('textbox'), 'check the logs');
    await user.click(screen.getByRole('button', { name: 'Assembly line' }));
    expect(await screen.findByRole('textbox')).toHaveValue('check the logs');
    await user.click(screen.getByRole('button', { name: /^Send note/ }));
    expect(mocked.addComment).toHaveBeenCalledWith('AF-12', 'check the logs');
    await user.click(screen.getByRole('button', { name: /^Reassign/ }));
    expect(mocked.reassign).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /^Confirm reassign\?/ }));
    expect(mocked.reassign).toHaveBeenCalledWith('AF-12', 12);
  });

  it('keeps polling when motion is paused and drops ended agents and their filter', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent(), agent({ key: 'AF-13', title: 'Second', recent: [] })]);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const user = userEvent.setup();
    render(<LiveView onOpen={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Assembly line' }));
    await user.click(await screen.findByRole('button', { name: 'Pause animation' }));
    await user.selectOptions(screen.getByRole('combobox'), screen.getByRole('option', { name: /AF-12/ }));
    mocked.listAgents.mockResolvedValue([agent({ key: 'AF-13', title: 'Second', phase: 'building now',
      recent: [{ msg: 'Latest progress', at: new Date().toISOString() }] })]);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(screen.queryByText('AF-12')).toBeNull();
    expect(screen.getByText('Latest progress')).toBeVisible();
    expect(screen.getByText('building now')).toBeVisible();
    expect(screen.getByRole('button', { name: /^Echo 13, AF-13/ })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Resume animation' }));
    await user.click(screen.getByRole('button', { name: 'Expand view' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Second');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('disarms reassign on a new claim and shows a failed action inside the expanded view', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const user = userEvent.setup();
    render(<LiveView onOpen={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Assembly line' }));
    await user.click(await screen.findByRole('button', { name: 'Expand view' }));
    await user.click(screen.getByRole('button', { name: /^Reassign/ }));
    mocked.listAgents.mockResolvedValue([agent({ startedAt: '2026-03-01T10:00:00Z' })]);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    await user.click(screen.getByRole('button', { name: /^Reassign/ }));
    expect(mocked.reassign).not.toHaveBeenCalled();
    mocked.reassign.mockRejectedValueOnce(refusal('Cannot release claim'));
    await user.click(screen.getByRole('button', { name: /^Confirm reassign\?/ }));
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('Cannot release claim');
  });

  describe('stations and robots', () => {
    it('keeps every station and name when an agent leaves, and gives the empty station to a new agent', async () => {
      const mocked = await getApiMock();
      const all = fleet(1, 2, 3, 4, 5, 6);
      mocked.listAgents.mockResolvedValue(all);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await screen.findByRole('button', { name: /AF-6,/ });
      const before = belt();
      expect(new Set(before).size).toBe(6);

      mocked.listAgents.mockResolvedValue(all.filter((a) => a.key !== 'AF-1'));
      await poll();
      expect(belt()).toEqual(['Idle', ...before.slice(1)]);

      mocked.listAgents.mockResolvedValue([...fleet(9), ...all.filter((a) => a.key !== 'AF-1' && a.key !== 'AF-3')]);
      await poll();
      expect(belt()).toEqual([expect.stringContaining('AF-9'), before[1], 'Idle', ...before.slice(3)]);

      // only empty stations at the end, beyond the first five, go
      mocked.listAgents.mockResolvedValue(all.filter((a) => a.key === 'AF-2'));
      await poll();
      expect(belt()).toEqual(['Idle', before[1], 'Idle', 'Idle', 'Idle']);
    });

    it('keeps a robot and its station over a switch to List, and its name and look over a reload', async () => {
      const mocked = await getApiMock();
      const all = fleet(1, 2, 3, 4, 5, 6);
      mocked.listAgents.mockResolvedValue(all);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      const paint = (key: string) => document.querySelector<HTMLElement>(`.af-line-cell:has([aria-label*="${key},"])`)!.style.getPropertyValue('--paint');
      const first = render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await screen.findByRole('button', { name: /AF-6,/ });
      mocked.listAgents.mockResolvedValue(all.slice(2));
      await poll();
      const before = belt();
      const look = paint('AF-6');
      await user.click(screen.getByRole('button', { name: 'List' }));
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      expect(belt()).toEqual(before);

      first.unmount();
      render(<LiveView onOpen={vi.fn()} />);
      await screen.findByRole('button', { name: /AF-6,/ });
      expect(belt().sort()).toEqual([...before.filter((b) => b !== 'Idle'), 'Idle'].sort());
      expect(paint('AF-6')).toBe(look);
      // the activity feed calls it by the same name
      expect(screen.getByRole('option', { name: /AF-6/ })).toHaveTextContent(before.find((b) => b.includes('AF-6'))!.split(' AF-')[0]!);
    });

    it('redraws the robot when another task takes over its station in one poll', async () => {
      const mocked = await getApiMock();
      mocked.listAgents.mockResolvedValue(fleet(1));
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await screen.findByRole('button', { name: /AF-1,/ });
      const plates = () => [...document.querySelectorAll('.worker .name text')].map((plate) => plate.textContent);
      expect(plates()).toEqual(['Bolt 1']);
      mocked.listAgents.mockResolvedValue(fleet(7));
      await poll();
      expect(plates()).toEqual(['Pixel 7']);
    });

    it('has a robot for any task key', () => {
      expect(robotFor('AF-7')).toEqual({ look: 2, name: 'Pixel 7' });
      expect(robotFor('AF-12345678901234567893')).toEqual({ look: 3, name: 'Echo 12345678901234567893' });
      for (const key of ['', 'DRAFT', 'AF-' + '9'.repeat(400)]) expect(robotFor(key).look).toBeLessThan(5);
      expect(robotFor('DRAFT').name).toBe('Pip DRAFT');
    });

    it('keeps an activity row, and the focus on it, when the oldest of ten milestones drops out', async () => {
      const mocked = await getApiMock();
      const milestone = (n: number) => ({ msg: `step ${n}`, at: new Date(Date.UTC(2026, 0, 1, 10, n)).toISOString() });
      const steps = Array.from({ length: 10 }, (_, i) => milestone(i));
      steps[8] = steps[7]!; // the same message in the same moment, twice
      const worker = agent({ recent: steps });
      mocked.listAgents.mockResolvedValue([worker]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      const row = await screen.findByRole('button', { name: /step 5/ });
      const twins = screen.getAllByRole('button', { name: /step 7/ });
      expect(twins).toHaveLength(2);
      row.focus();
      mocked.listAgents.mockResolvedValue([{ ...worker, recent: [...steps.slice(1), milestone(10)] }]);
      await poll();
      expect(screen.getByRole('button', { name: /step 10/ })).toBeVisible();
      expect(screen.getByRole('button', { name: /step 5/ })).toBe(row);
      expect(row).toHaveFocus();
      expect(screen.getAllByRole('button', { name: /step 7/ })).toEqual(twins);
    });

    it('leaves out stored milestones that are not one, and shows the others', async () => {
      const mocked = await getApiMock();
      const at = new Date().toISOString();
      mocked.listAgents.mockResolvedValue([
        agent({ key: 'AF-1', recent: [null] }),
        agent({ key: 'AF-2', recent: [{ msg: 'no time' }, { msg: 'bad time', at: 'soon' }, { msg: 'no text for a time', at: { toString: null } }, { at }, 'text', { msg: 'tests pass', at }] }),
      ]);
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      expect(await screen.findByRole('button', { name: /AF-1,/ })).toBeVisible();
      const rows = within(screen.getByRole('region', { name: 'Live activity' })).getAllByRole('button');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveTextContent('tests pass');
    });

    it.each([[0, 5], [4, 1], [5, 0], [6, 0]])('with %i agents running shows %i sleeping robots', async (running, sleeping) => {
      const mocked = await getApiMock();
      mocked.listAgents.mockResolvedValue(fleet(...Array.from({ length: running }, (_, i) => i + 1)));
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await screen.findByRole('region', { name: 'Factory floor' });
      expect(document.querySelectorAll('.worker.idle')).toHaveLength(sleeping);
      expect(screen.queryAllByText('Idle')).toHaveLength(sleeping);
    });

    it('turns an agent quiet 90 seconds after its last heartbeat', async () => {
      const mocked = await getApiMock();
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      mocked.listAgents.mockResolvedValue([agent({ heartbeatAt: new Date(Date.now() - 88_500).toISOString() })]);
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      expect(await screen.findByRole('button', { name: /AF-12.*, live$/ })).toBeVisible();
      expect(screen.getByRole('heading', { name: 'Live agents 1 active' })).toBeVisible();
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByRole('button', { name: /AF-12.*, live$/ })).toBeVisible();
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByRole('button', { name: /AF-12.*, quiet$/ })).toBeVisible();
      expect(document.querySelectorAll('.worker.quiet')).toHaveLength(1);
      expect(screen.getByRole('heading', { name: 'Live agents 0 active · 1 quiet' })).toBeVisible();
    });

    it('starts in List when the stored mode cannot be read, and states no count before the first answer', async () => {
      const mocked = await getApiMock();
      const answer = deferred<unknown[]>();
      mocked.listAgents.mockReturnValue(answer.promise);
      vi.stubGlobal('localStorage', { getItem: () => { throw new Error('Storage disabled'); }, setItem: () => {} });
      render(<LiveView onOpen={vi.fn()} />);
      expect(screen.getByRole('button', { name: 'List', pressed: true })).toBeVisible();
      expect(screen.getByRole('heading', { name: 'Live agents' })).toBeVisible();
      expect(screen.queryByText('No agents running')).toBeNull();
      await act(async () => answer.resolve([]));
      expect(screen.getByRole('heading', { name: 'Live agents 0 active' })).toBeVisible();
      expect(screen.getByText('No agents running')).toBeVisible();
    });

    it('follows the width of the belt itself, not only the window', async () => {
      const mocked = await getApiMock();
      mocked.listAgents.mockResolvedValue(fleet(1));
      let resized!: () => void;
      const observed: Element[] = [];
      vi.stubGlobal('ResizeObserver', class {
        constructor(callback: () => void) { resized = callback; }
        observe(el: Element) { observed.push(el); }
        disconnect() {}
      });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await screen.findByRole('button', { name: /AF-1,/ });
      expect(screen.queryByRole('button', { name: 'Next station' })).toBeNull();
      const pan = document.querySelector('.af-line-pan')!;
      expect(observed).toContain(pan);
      Object.defineProperties(pan, { clientWidth: { value: 800 }, scrollWidth: { value: 1000 } });
      act(() => resized());
      expect(screen.getByRole('button', { name: 'Next station' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Previous station' })).toBeDisabled();
    });
  });

  describe('actions belong to a session', () => {
    it('names the repeated controls after their task and describes the task button', async () => {
      const mocked = await getApiMock();
      const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
      mocked.listAgents.mockResolvedValue([agent({ host: 'builder' }), agent({
        key: 'AF-13', label: 'worker-2', startedAt: ago(3870), heartbeatAt: ago(330), tokensIn: null, tokensOut: null,
      })]);
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      for (const mode of ['List', 'Assembly line']) {
        await user.click(screen.getByRole('button', { name: mode }));
        await user.click(await screen.findByRole('button', { name: 'Note for AF-12' }));
        expect(screen.getByRole('textbox', { name: 'Note text for AF-12' })).toHaveFocus();
        expect(screen.getByRole('button', { name: 'Send note for AF-12' })).toBeVisible();
        await user.click(screen.getByRole('button', { name: 'Cancel note for AF-12' }));
        await user.click(screen.getByRole('button', { name: 'Reassign AF-13' }));
        expect(screen.getByRole('button', { name: 'Confirm reassign? AF-13' })).toBeVisible();
      }
      expect(screen.getByRole('button', { name: /AF-12, Build the thing/ })).toHaveAccessibleDescription(
        'running build, worker-1, builder, workspace repo-a, running for less than 1m, 4.1k tokens in, 900 out');
      expect(screen.getByRole('button', { name: /AF-13, .*, quiet$/ })).toHaveAccessibleDescription(
        'running build, worker-2, workspace repo-a, running for 1h 4m, seen 5m ago');
    });

    it('never carries an armed reassign over to another agent, another mode or a late answer', async () => {
      const mocked = await getApiMock();
      const [one, two] = fleet(1, 2);
      mocked.listAgents.mockResolvedValue([one, two]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      const armed = () => screen.queryByRole('button', { name: /^Confirm reassign/ });

      // armed in one mode, switched to the other: both directions
      await user.click(await screen.findByRole('button', { name: 'Reassign AF-1' }));
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      expect(armed()).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Reassign AF-1' }));
      await user.click(screen.getByRole('button', { name: 'List' }));
      expect(armed()).toBeNull();

      // the armed agent leaves and the other moves up; a poll sent before that answers last
      await user.click(screen.getByRole('button', { name: 'Reassign AF-1' }));
      const late = deferred<unknown[]>();
      mocked.listAgents.mockReturnValueOnce(late.promise);
      await poll();
      mocked.listAgents.mockResolvedValue([two]);
      await poll();
      expect(screen.queryByText('AF-1')).toBeNull();
      expect(armed()).toBeNull();
      await act(async () => late.resolve([one, two]));
      expect(screen.queryByText('AF-1')).toBeNull();
      // even when the same session is listed again, it has to be armed again
      mocked.listAgents.mockResolvedValue([one, two]);
      await poll();
      await user.click(screen.getByRole('button', { name: 'Reassign AF-1' }));
      expect(mocked.reassign).not.toHaveBeenCalled();
    });

    it('keeps an armed reassign on its own agent when six agents change order', async () => {
      const mocked = await getApiMock();
      const six = fleet(1, 2, 3, 4, 5, 6);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      mocked.listAgents.mockResolvedValue(six);
      render(<LiveView onOpen={vi.fn()} />);
      const third = () => document.querySelectorAll('.af-live-actions')[2]!.querySelectorAll('button')[1]!;
      await user.click(await screen.findByRole('button', { name: 'Reassign AF-3' }));
      expect(third()).toHaveAccessibleName('Confirm reassign? AF-3');
      mocked.listAgents.mockResolvedValue([...six].reverse());
      await poll();
      // another agent is under the pointer now: the second click arms it, and reassigns nobody
      expect(third()).toHaveAccessibleName('Reassign AF-4');
      expect(screen.getByRole('button', { name: /^Confirm reassign/ })).toHaveAccessibleName('Confirm reassign? AF-3');
      await user.click(third());
      expect(mocked.reassign).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: /^Confirm reassign/ })).toHaveAccessibleName('Confirm reassign? AF-4');
      // on the belt the button does not move at all
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      const spot = third();
      await user.click(spot);
      mocked.listAgents.mockResolvedValue(six);
      await poll();
      expect(third()).toBe(spot);
      expect(spot).toHaveAccessibleName(/^Confirm reassign/);
    });

    it('gives a new agent on the same task an empty note, and drops an empty one with its agent', async () => {
      const mocked = await getApiMock();
      const [one, two] = fleet(1, 2);
      const next = agent({ key: 'AF-1', startedAt: '2026-03-01T10:00:00Z' });
      const last = agent({ key: 'AF-1', startedAt: '2026-03-02T10:00:00Z' });
      mocked.listAgents.mockResolvedValue([one, two]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      const field = () => screen.queryByRole('textbox', { name: 'Note text for AF-1' });
      await user.click(await screen.findByRole('button', { name: 'Note for AF-1' }));
      await user.type(field()!, 'first line{Enter}  second line');
      await user.click(screen.getByRole('button', { name: 'Note for AF-2' }));
      await user.type(screen.getByRole('textbox', { name: 'Note text for AF-2' }), '  ');

      mocked.listAgents.mockResolvedValue([next]);
      await poll();
      expect(field()).toBeNull();
      expect(screen.getByRole('alert').querySelector('span')!.textContent).toBe('AF-1 · Draft from an ended session.\nfirst line\n  second line');
      // the empty note of AF-2 is gone for good, also when the same session is listed again
      mocked.listAgents.mockResolvedValue([next, two]);
      await poll();
      expect(screen.queryByRole('textbox')).toBeNull();

      // two notes left on one task: each Dismiss is described by its own message
      await user.click(screen.getByRole('button', { name: 'Note for AF-1' }));
      expect(field()).toHaveValue('');
      await user.type(field()!, 'from the second agent');
      mocked.listAgents.mockResolvedValue([last]);
      await poll();
      const dismiss = screen.getAllByRole('button', { name: 'Dismiss note for AF-1' });
      expect(dismiss).toHaveLength(2);
      const second = dismiss.find((button) => document.getElementById(button.getAttribute('aria-describedby')!)!.textContent!.includes('from the second agent'))!;
      expect(second).toHaveAccessibleDescription(/^AF-1 · Draft from an ended session\.\s+from the second agent$/);
      await user.click(second);
      expect(screen.getByRole('alert')).toHaveTextContent('first line second line');
    });

    it('goes back to a note with text when Note is pressed again, and only Cancel discards it', async () => {
      const mocked = await getApiMock();
      mocked.listAgents.mockResolvedValue(fleet(1, 2));
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      const note = (n: number) => user.click(screen.getByRole('button', { name: `Note for AF-${n}` }));
      const field = (n: number) => screen.queryByRole('textbox', { name: `Note text for AF-${n}` });
      await screen.findByRole('button', { name: 'Note for AF-1' });
      await note(1);
      await user.keyboard('for one');
      await note(2);
      await user.keyboard('for two');
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await note(1);
      expect(field(1)).toHaveValue('for one');
      expect(field(1)).toHaveFocus();
      expect(field(2)).toHaveValue('for two');

      // a note that could not be sent
      mocked.addComment.mockRejectedValueOnce(new Error('offline'));
      await user.click(screen.getByRole('button', { name: 'Send note for AF-1' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(NOTE_UNKNOWN);
      await note(1);
      expect(field(1)).toHaveValue('for one');
      expect(field(1)).toHaveFocus();
      expect(screen.getByRole('alert')).toHaveTextContent(NOTE_UNKNOWN);

      await user.click(screen.getByRole('button', { name: 'Cancel note for AF-1' }));
      expect(field(1)).toBeNull();
      await note(1);
      expect(field(1)).toHaveValue('');
      await note(1); // empty: Note closes it again
      expect(field(1)).toBeNull();
      expect(field(2)).toHaveValue('for two');
    });

    it('returns the focus to the Note button when a note closes, and keeps it in the expanded view', async () => {
      const mocked = await getApiMock();
      const [one, two] = fleet(1, 2);
      mocked.listAgents.mockResolvedValue([one, two]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      const note = (key: string) => screen.getByRole('button', { name: `Note for ${key}` });
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await user.click(await screen.findByRole('button', { name: 'Expand view' }));
      await user.click(note('AF-1'));
      await user.click(screen.getByRole('button', { name: 'Cancel note for AF-1' }));
      expect(note('AF-1')).toHaveFocus();

      await user.click(note('AF-1'));
      await user.keyboard('hello');
      await user.click(screen.getByRole('button', { name: 'Send note for AF-1' }));
      expect(note('AF-1')).toHaveFocus();

      // sent while the person already writes the next one: the focus stays there
      const answer = deferred();
      mocked.addComment.mockReturnValueOnce(answer.promise);
      await user.click(note('AF-1'));
      await user.keyboard('again');
      await user.click(screen.getByRole('button', { name: 'Send note for AF-1' }));
      await user.click(note('AF-2'));
      await act(async () => answer.resolve({}));
      expect(screen.getByRole('textbox', { name: 'Note text for AF-2' })).toHaveFocus();

      // the agent leaves under the open note: Tab stays in the dialog
      mocked.listAgents.mockResolvedValue([one]);
      await poll();
      await user.tab();
      expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    });

    it('shows a reassign error on its own row, and in view when that agent is gone or replaced', async () => {
      const mocked = await getApiMock();
      const [one, two] = fleet(1, 2);
      mocked.listAgents.mockResolvedValue([one, two]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      const fail = async () => {
        const answer = deferred();
        mocked.reassign.mockReturnValueOnce(answer.promise);
        await user.click(await screen.findByRole('button', { name: 'Reassign AF-1' }));
        await user.click(screen.getByRole('button', { name: /^Confirm reassign/ }));
        return () => act(async () => answer.reject(refusal('Cannot release claim')));
      };
      await (await fail())();
      expect(screen.getByRole('alert').closest('.af-live-row')).toHaveTextContent('Task 1');
      expect(screen.getByRole('heading', { name: 'Live agents 2 active' })).toBeVisible();

      // gone while the request ran, seen from the expanded view
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await user.click(screen.getByRole('button', { name: 'Expand view' }));
      const reject = await fail();
      mocked.listAgents.mockResolvedValue([two]);
      await poll();
      await reject();
      expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('AF-1 · The server refused the reassign (Cannot release claim)');

      // the task has a new agent: the old error is not that agent's
      mocked.listAgents.mockResolvedValue([agent({ key: 'AF-1', startedAt: '2026-03-01T10:00:00Z' }), two]);
      await poll();
      expect(screen.getByRole('alert').closest('.af-line-cell')).toBeNull();
      await user.keyboard('{Escape}');
      await user.click(screen.getByRole('button', { name: 'List' }));
      expect(screen.getByRole('alert').closest('.af-live-row')).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Dismiss reassign error for AF-1' }));
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it.each([['the first request fails first', 0], ['the last request fails first', 1]])('keeps two reassign errors apart when %s', async (_, first) => {
      const mocked = await getApiMock();
      const [one, two, three] = fleet(1, 2, 3);
      mocked.listAgents.mockResolvedValue([one, two, three]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await screen.findByRole('button', { name: 'Reassign AF-1' });
      const confirm = async (key: string) => {
        const answer = deferred();
        mocked.reassign.mockReturnValueOnce(answer.promise);
        await user.click(screen.getByRole('button', { name: `Reassign ${key}` }));
        await user.click(screen.getByRole('button', { name: `Confirm reassign? ${key}` }));
        return () => act(async () => answer.reject(refusal(`${key} refused`)));
      };
      const rejections = [await confirm('AF-1'), await confirm('AF-2')];
      await rejections[first]!();
      await rejections[1 - first]!();
      const row = (n: number) => screen.getByText(`Task ${n}`).closest<HTMLElement>('.af-live-row')!;
      expect(within(row(1)).getByRole('alert')).toHaveTextContent('AF-1 refused');
      expect(within(row(2)).getByRole('alert')).toHaveTextContent('AF-2 refused');

      // one of them ends; reassigning a third agent, or the other one again, leaves its message alone
      mocked.listAgents.mockResolvedValue([two, three]);
      await poll();
      await confirm('AF-3');
      expect(screen.getAllByRole('alert')).toHaveLength(2);
      await confirm('AF-2');
      expect(screen.getByRole('alert')).toHaveTextContent('AF-1 · The server refused the reassign (AF-1 refused)');
      await user.click(screen.getByRole('button', { name: 'Dismiss reassign error for AF-1' }));
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps the focus in the expanded view when the focused control goes away or is disabled', async () => {
      const mocked = await getApiMock();
      const [one, two, three] = fleet(1, 2, 3);
      mocked.listAgents.mockResolvedValue([one, two, three]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await user.click(await screen.findByRole('button', { name: 'Expand view' }));
      const dialog = screen.getByRole('dialog');
      const tabStaysInside = async () => { await user.tab(); expect(dialog).toContainElement(document.activeElement as HTMLElement); };

      // reassigned, and the agent goes
      const answer = deferred();
      mocked.reassign.mockReturnValueOnce(answer.promise);
      await user.click(screen.getByRole('button', { name: 'Reassign AF-1' }));
      await user.click(screen.getByRole('button', { name: 'Confirm reassign? AF-1' }));
      mocked.listAgents.mockResolvedValue([two, three]);
      await poll();
      await tabStaysInside();

      // a message about an agent that is gone, dismissed
      await act(async () => answer.reject(new Error('refused')));
      await user.click(screen.getByRole('button', { name: 'Dismiss reassign error for AF-1' }));
      await tabStaysInside();

      // Send is disabled while the note is on its way, and then the note closes
      const sent = deferred();
      mocked.addComment.mockReturnValueOnce(sent.promise);
      await user.click(screen.getByRole('button', { name: 'Note for AF-2' }));
      await user.keyboard('hello');
      await user.click(screen.getByRole('button', { name: 'Send note for AF-2' }));
      await act(async () => sent.resolve({}));
      expect(screen.getByRole('button', { name: 'Note for AF-2' })).toHaveFocus();
    });

    it.each([['Tab', false], ['Shift+Tab', true]])('never puts a lost focus on the control of another agent, with %s', async (_, shift) => {
      const mocked = await getApiMock();
      mocked.addComment.mockClear();
      mocked.reassign.mockClear();
      const [one, two, three] = fleet(1, 2, 3);
      mocked.listAgents.mockResolvedValue([one, two, three]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await user.click(await screen.findByRole('button', { name: 'Expand view' }));
      const dialog = screen.getByRole('dialog');
      for (const n of [1, 2, 3]) {
        await user.click(screen.getByRole('button', { name: `Note for AF-${n}` }));
        await user.keyboard(`note ${n}`);
      }
      await user.click(screen.getByRole('button', { name: 'Reassign AF-3' })); // armed
      const pressed = async () => {
        await user.tab({ shift });
        expect(dialog).toHaveFocus();
        await user.keyboard('{Enter} ');
      };

      // the note of AF-2 is on its way, which disables all its controls at once
      const sent = deferred();
      mocked.addComment.mockReturnValueOnce(sent.promise);
      screen.getByRole('button', { name: 'Send note for AF-2' }).focus();
      await user.keyboard('{Enter}');
      await pressed();
      await act(async () => sent.resolve({}));

      // AF-1 ends while the focus is on its Send button
      screen.getByRole('button', { name: 'Send note for AF-1' }).focus();
      mocked.listAgents.mockResolvedValue([two, three]);
      await poll();
      await pressed();

      expect(mocked.addComment).toHaveBeenCalledTimes(1);
      expect(mocked.reassign).not.toHaveBeenCalled();
      expect(screen.getByRole('textbox', { name: 'Note text for AF-3' })).toHaveValue('note 3');
      expect(screen.getByRole('button', { name: 'Confirm reassign? AF-3' })).toBeVisible();
      expect(screen.getByRole('alert')).toHaveTextContent('note 1');
    });

    it('leaves the focus to a task opened over the expanded view from elsewhere, and takes it back when that closes', async () => {
      const mocked = await getApiMock();
      const [one, two] = fleet(1, 2);
      mocked.listAgents.mockResolvedValue([one, two]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      let openTask!: (key: string) => void; // as a #task= link does
      function Board() {
        const [open, setOpen] = useState<string | null>(null);
        openTask = setOpen;
        const [step, setStep] = useState(true);
        return <>
          <LiveView onOpen={setOpen} />
          {open && <Modal ariaLabel="Task" onClose={() => setOpen(null)}>
            {step && <button onClick={() => setStep(false)}>Approve</button>}
          </Modal>}
        </>;
      }
      render(<Board />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      await user.click(await screen.findByRole('button', { name: 'Expand view' }));
      const sent = deferred();
      mocked.addComment.mockReturnValueOnce(sent.promise);
      await user.click(screen.getByRole('button', { name: 'Note for AF-2' }));
      await user.keyboard('hello');
      await user.click(screen.getByRole('button', { name: 'Send note for AF-2' }));
      act(() => openTask('AF-1'));
      expect(screen.getByRole('dialog', { name: 'Task' })).toHaveFocus();
      await user.click(screen.getByRole('button', { name: 'Approve' })); // it removes itself
      mocked.listAgents.mockResolvedValue([two]);
      await poll();
      expect(document.body).toHaveFocus();
      await act(async () => sent.resolve({})); // the note closes behind the task
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(document.body).toHaveFocus();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', { name: 'Task' })).toBeNull();
      await user.tab();
      expect(screen.getByRole('dialog', { name: 'Assembly line' })).toContainElement(document.activeElement as HTMLElement);
    });

    it.each([
      ['List', 'a lost answer', new TypeError('Failed to fetch'), false],
      ['Assembly line', 'a lost answer', new TypeError('Failed to fetch'), false],
      ['Assembly line', 'a server error', refusal('500', 500), false],
      ['List', 'a refusal', refusal('Task is done'), true],
      ['Assembly line', 'a refusal', refusal('Task is done'), true],
    ])('in %s, says what the server answered, or that it did not: %s', async (mode, _, error, refused) => {
      const mocked = await getApiMock();
      const [one, two, three] = fleet(1, 2, 3);
      mocked.listAgents.mockResolvedValue([one, two, three]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: mode }));
      await user.click(await screen.findByRole('button', { name: 'Note for AF-1' }));
      await user.keyboard('check the logs');
      mocked.addComment.mockRejectedValueOnce(error);
      await user.click(screen.getByRole('button', { name: 'Send note for AF-1' }));
      mocked.reassign.mockRejectedValueOnce(error);
      await user.click(screen.getByRole('button', { name: 'Reassign AF-2' }));
      await user.click(screen.getByRole('button', { name: 'Confirm reassign? AF-2' }));
      // the same text on the row and, once the agent is gone, in the notice
      const note = refused ? `The server refused this note (${error.message})` : NOTE_UNKNOWN;
      const reassign = refused ? `The server refused the reassign (${error.message})` : REASSIGN_UNKNOWN;
      expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([note, reassign]);
      expect(screen.getByRole('textbox')).toHaveValue('check the logs');

      mocked.listAgents.mockResolvedValue([three]);
      await poll();
      expect(screen.getAllByRole('alert').map((alert) => alert.querySelector('span')!.textContent)).toEqual([
        `AF-2 · ${reassign}`,
        `AF-1 · ${note}\ncheck the logs`,
      ]);
    });

    it('does not repeat the advice to reload after a timeout, which would lose every note', async () => {
      const timeout = await timeoutError();
      expect(timeout.message).toContain('Reload');
      const mocked = await getApiMock();
      const [one, two, three] = fleet(1, 2, 3);
      mocked.listAgents.mockResolvedValue([one, two, three]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(await screen.findByRole('button', { name: 'Note for AF-2' }));
      await user.keyboard('for two');
      await user.click(screen.getByRole('button', { name: 'Note for AF-1' }));
      await user.keyboard('for one');
      mocked.addComment.mockRejectedValueOnce(timeout);
      await user.click(screen.getByRole('button', { name: 'Send note for AF-1' }));
      mocked.reassign.mockRejectedValueOnce(timeout);
      await user.click(screen.getByRole('button', { name: 'Reassign AF-1' }));
      await user.click(screen.getByRole('button', { name: 'Confirm reassign? AF-1' }));
      for (const agents of [[one, two, three], [two, three]]) {
        mocked.listAgents.mockResolvedValue(agents);
        await poll();
        expect(screen.getAllByRole('alert')).toHaveLength(2);
        expect(document.body).not.toHaveTextContent(/reload/i);
      }
      expect(screen.getByText(/for one$/)).toBeVisible();
      expect(screen.getByRole('textbox', { name: 'Note text for AF-2' })).toHaveValue('for two');
    });

    it('sends one reassign at a time for a session, and offers it again after a refusal', async () => {
      const mocked = await getApiMock();
      mocked.reassign.mockClear();
      const [one, two] = fleet(1, 2);
      mocked.listAgents.mockResolvedValue([one, two]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      const button = (n: number) => screen.getByRole('button', { name: new RegExp(`reassign\\?? AF-${n}$`, 'i') });
      await screen.findByRole('button', { name: 'Reassign AF-1' });
      const answer = deferred();
      mocked.reassign.mockReturnValueOnce(answer.promise);
      for (let i = 0; i < 4; i++) await user.click(button(1));
      expect(mocked.reassign).toHaveBeenCalledTimes(1);
      expect(button(1)).toBeDisabled();
      expect(button(2)).toBeEnabled();
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      expect(button(1)).toBeDisabled();

      await act(async () => answer.reject(refusal('Cannot release claim')));
      expect(screen.getByRole('alert')).toHaveTextContent('The server refused the reassign (Cannot release claim)');
      expect(button(1)).toBeEnabled();
      await user.click(button(1));
      await user.click(button(1));
      expect(mocked.reassign).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it.each(['List', 'Assembly line'])('in %s, offers no second reassign after one that succeeded, until its agent is gone', async (mode) => {
      const mocked = await getApiMock();
      mocked.reassign.mockClear();
      const [one, two] = fleet(1, 2);
      mocked.listAgents.mockResolvedValue([one, two]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: mode }));
      const button = () => screen.getByRole('button', { name: /reassign\?? AF-1$/i });
      await screen.findByRole('button', { name: 'Reassign AF-1' });
      mocked.reassign.mockResolvedValueOnce({}).mockRejectedValueOnce(refusal('Task is queued'));
      for (let i = 0; i < 4; i++) await user.click(button());
      await poll(); // the agent is still listed
      for (let i = 0; i < 2; i++) await user.click(button());
      expect(mocked.reassign).toHaveBeenCalledTimes(1);
      expect(button()).toBeDisabled();

      mocked.listAgents.mockResolvedValue([two]);
      await poll();
      expect(screen.queryByRole('alert')).toBeNull();
      // nothing is left of it, also when the same session is listed again
      mocked.listAgents.mockResolvedValue([one, two]);
      await poll();
      expect(button()).toBeEnabled();
      mocked.reassign.mockReset().mockResolvedValue({});
    });

    it('says only what it knows of a note that may have been saved: after an edit, and after a refusal', async () => {
      const mocked = await getApiMock();
      const [one, two, three] = fleet(1, 2, 3);
      mocked.listAgents.mockResolvedValue([one, two, three]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await screen.findByRole('button', { name: 'Note for AF-1' });
      const send = async (n: number, error: Error) => {
        mocked.addComment.mockRejectedValueOnce(error);
        await user.click(screen.getByRole('button', { name: `Send note for AF-${n}` }));
      };
      // saved without its last space, and the answer is lost; then the space is deleted
      await user.click(screen.getByRole('button', { name: 'Note for AF-1' }));
      await user.keyboard('Check logs ');
      await send(1, new TypeError('Failed to fetch'));
      expect(mocked.addComment).toHaveBeenLastCalledWith('AF-1', 'Check logs');
      await user.click(screen.getByRole('textbox', { name: 'Note text for AF-1' }));
      await user.keyboard('{End}{Backspace}');
      // the answer is lost, and the second send is refused
      await user.click(screen.getByRole('button', { name: 'Note for AF-2' }));
      await user.keyboard('Try again');
      await send(2, new TypeError('Failed to fetch'));
      await send(2, refusal('Task is archived'));
      expect(screen.getByRole('alert')).toHaveTextContent(/^The server refused this note \(Task is archived\)$/);

      mocked.listAgents.mockResolvedValue([three]);
      await poll();
      expect(screen.getAllByRole('alert').map((alert) => alert.querySelector('span')!.textContent).sort()).toEqual([
        'AF-1 · Draft from an ended session.\nCheck logs',
        'AF-2 · The server refused this note (Task is archived)\nTry again',
      ]);
      expect(document.body).not.toHaveTextContent(/not sent|before this note was sent|failed/i);
    });

    it.each(['List', 'Assembly line', 'Expand view'])('opens the task from a message about an ended session, and keeps the message: %s', async (mode) => {
      const mocked = await getApiMock();
      const [one, two, three] = fleet(1, 2, 3);
      mocked.listAgents.mockResolvedValue([one, two, three]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      function Board() {
        const [open, setOpen] = useState<string | null>(null);
        return <>
          <LiveView onOpen={setOpen} />
          {open && <Modal ariaLabel={'Task ' + open} onClose={() => setOpen(null)}>{null}</Modal>}
        </>;
      }
      render(<Board />);
      await user.click(screen.getByRole('button', { name: mode === 'List' ? 'List' : 'Assembly line' }));
      await screen.findByRole('button', { name: 'Note for AF-1' });
      if (mode === 'Expand view') await user.click(screen.getByRole('button', { name: mode }));
      await user.click(screen.getByRole('button', { name: 'Note for AF-1' }));
      await user.keyboard('Check logs again');
      mocked.addComment.mockRejectedValueOnce(refusal('Task is archived'));
      await user.click(screen.getByRole('button', { name: 'Send note for AF-1' }));
      mocked.reassign.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await user.click(screen.getByRole('button', { name: 'Reassign AF-2' }));
      await user.click(screen.getByRole('button', { name: 'Confirm reassign? AF-2' }));
      // both agents end, and the first task has a new one
      mocked.listAgents.mockResolvedValue([{ ...one!, startedAt: new Date().toISOString() }, three]);
      await poll();

      for (const [key, text] of [['AF-1', /Check logs again$/], ['AF-2', new RegExp(REASSIGN_UNKNOWN)]] as const) {
        const button = () => screen.getByRole('button', { name: 'Open task ' + key });
        expect(button()).toHaveAccessibleDescription(text);
        await user.click(button());
        expect(screen.getAllByRole('dialog')).toEqual([screen.getByRole('dialog', { name: 'Task ' + key })]);
        expect(screen.getAllByRole('alert')).toHaveLength(2);
        await user.keyboard('{Escape}');
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(screen.getAllByRole('alert')).toHaveLength(2);
        expect(screen.getByText(/Check logs again$/)).toBeVisible();
        expect(button()).toHaveFocus();
        if (mode === 'Expand view') await user.click(screen.getByRole('button', { name: mode }));
      }
    });

    it('settles a note in the draft it was sent from', async () => {
      const mocked = await getApiMock();
      const [one, two] = fleet(1, 2);
      mocked.listAgents.mockResolvedValue([one, two]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      const send = async () => {
        const answer = deferred();
        mocked.addComment.mockReturnValueOnce(answer.promise);
        await user.click(await screen.findByRole('button', { name: 'Note for AF-1' }));
        await user.type(screen.getByRole('textbox', { name: /AF-1$/ }), 'check the logs');
        await user.click(screen.getByRole('button', { name: 'Send note for AF-1' }));
        return answer;
      };
      const first = await send();
      await user.click(screen.getByRole('button', { name: 'Note for AF-2' }));
      await user.type(screen.getByRole('textbox', { name: /AF-2$/ }), 'other');
      await act(async () => first.resolve({}));
      expect(screen.queryByRole('textbox', { name: /AF-1$/ })).toBeNull();
      expect(screen.getByRole('textbox', { name: /AF-2$/ })).toHaveValue('other');

      const second = await send();
      await act(async () => second.reject(new Error('Network down')));
      expect(screen.getByRole('textbox', { name: /AF-1$/ })).toHaveValue('check the logs');
      expect(screen.getByRole('alert').closest('.af-live-row')).toHaveTextContent('Task 1');
      expect(screen.getByRole('textbox', { name: /AF-2$/ })).toHaveValue('other');

      // the text is still there to copy when its agent leaves
      mocked.listAgents.mockResolvedValue([two]);
      await poll();
      expect(screen.getByRole('alert')).toHaveTextContent(`AF-1 · ${NOTE_UNKNOWN} check the logs`);
    });

    it('drops the activity filter when the task gets a new agent', async () => {
      const mocked = await getApiMock();
      const [one, two] = fleet(1, 2);
      mocked.listAgents.mockResolvedValue([one, two]);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const user = userEvent.setup();
      render(<LiveView onOpen={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Assembly line' }));
      const filter = await screen.findByRole('combobox');
      await user.selectOptions(filter, screen.getByRole('option', { name: /AF-1/ }));
      expect(filter).not.toHaveValue('');
      mocked.listAgents.mockResolvedValue([agent({ key: 'AF-1', startedAt: '2026-03-01T10:00:00Z' }), two]);
      await poll();
      expect(filter).toHaveValue('');
    });
  });

  it('keeps focus and place when the expanded view closes, and focus on the switch with a note open', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue(fleet(1, 2, 3, 4, 5, 6));
    // jsdom has no layout. Six stations of 400 units: one fits inline, two when expanded, and like a
    // browser the belt cannot be scrolled past its end.
    const at = new WeakMap<Element, number>();
    const wide = (el: Element) => el.closest('[role=dialog]') ? 800 : 400;
    const layout = [
      vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(2400),
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return wide(this); }),
      vi.spyOn(Element.prototype, 'scrollLeft', 'get').mockImplementation(function (this: Element) { return at.get(this) ?? 0; }),
      vi.spyOn(Element.prototype, 'scrollLeft', 'set').mockImplementation(function (this: Element, x: number) {
        at.set(this, Math.max(0, Math.min(x, 2400 - wide(this))));
      }),
    ];
    const user = userEvent.setup();
    render(<LiveView onOpen={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: 'Note for AF-1' }));
    await user.click(screen.getByRole('button', { name: 'Assembly line' }));
    expect(screen.getByRole('textbox')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Assembly line' })).toHaveFocus();
    const pan = () => document.querySelector('.af-line-pan')!;
    const scrollTo = (x: number) => act(() => { pan().scrollLeft = x; pan().dispatchEvent(new Event('scroll')); });
    const expand = () => user.click(screen.getByRole('button', { name: 'Expand view' }));
    scrollTo(2000); // the last station
    const old = pan();
    await expand();
    expect(pan()).not.toBe(old);
    expect(pan().scrollLeft).toBe(1600); // the last two
    act(() => { pan().dispatchEvent(new Event('scroll')); }); // a browser reports its own clamping too
    await user.keyboard('{Escape}');
    expect(pan().scrollLeft).toBe(2000);
    expect(screen.getByRole('button', { name: 'Expand view' })).toHaveFocus();
    // moved inside the dialog: that is the place to come back to
    await expand();
    scrollTo(800);
    scrollTo(1600);
    await user.keyboard('{Escape}');
    expect(pan().scrollLeft).toBe(1600);
    layout.forEach((spy) => spy.mockRestore());
  });

  it('renders a row per running agent with its current phase', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);

    render(<LiveView onOpen={vi.fn()} />);

    expect(await screen.findByText('Build the thing')).toBeInTheDocument();
    expect(screen.getByText('AF-12')).toBeInTheDocument();
    expect(screen.getByText(/running build/)).toBeInTheDocument();
  });

  it('shows the host each agent runs on, and no host badge when it was not reported', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent({ host: 'agentvm01' }), agent({ key: 'AF-13', title: 'Other', host: null })]);

    render(<LiveView onOpen={vi.fn()} />);

    expect(await screen.findByText('Other')).toBeInTheDocument();
    const badge = screen.getByText('agentvm01');
    expect(badge).toHaveClass('af-hostbadge');
    expect(badge.getAttribute('title')).toBe('Runs on agentvm01');
    expect(document.querySelectorAll('.af-hostbadge')).toHaveLength(1);
  });

  it('shows an empty state when nothing is running', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([]);

    render(<LiveView onOpen={vi.fn()} />);

    expect(await screen.findByText('No agents running')).toBeInTheDocument();
  });

  it('leaves a steering note via addComment', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);
    const user = userEvent.setup();

    render(<LiveView onOpen={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /^Note for/ }));
    await user.type(screen.getByPlaceholderText(/Note for the next agent/), 'try the other API');
    await user.click(screen.getByRole('button', { name: /^Send note/ }));

    expect(mocked.addComment).toHaveBeenCalledWith('AF-12', 'try the other API');
  });

  it('reassign re-queues the task, but only after a confirm click', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);
    const user = userEvent.setup();

    render(<LiveView onOpen={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /^Reassign/ }));
    expect(mocked.reassign).not.toHaveBeenCalled(); // armed, not fired

    await user.click(screen.getByRole('button', { name: /^Confirm reassign\?/ }));
    expect(mocked.reassign).toHaveBeenCalledWith('AF-12', 12);
  });

  it.each(['List', 'Assembly line'])('in %s, shows why the board refused a reassign, and needs two clicks again', async (mode) => {
    const mocked = await getApiMock();
    const reason = 'AF-12 was not reassigned: the session you chose is no longer current. Another session has the task now.';
    mocked.listAgents.mockResolvedValue([agent()]);
    mocked.reassign.mockRejectedValueOnce(refusal(reason));
    const user = userEvent.setup();
    render(<LiveView onOpen={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: mode }));
    await user.click(await screen.findByRole('button', { name: /^Reassign/ }));
    await user.click(screen.getByRole('button', { name: /^Confirm reassign\?/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(`The server refused the reassign (${reason})`);
    expect(screen.getByRole('button', { name: /^Reassign/ })).toBeEnabled();
    expect(mocked.reassign).toHaveBeenCalledTimes(1);
  });

  it.each(['List', 'Assembly line'])('in %s, offers no reassign for a session it cannot name, or whose task is not in progress', async (mode) => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([
      agent({ agentSessionId: undefined, key: 'AF-1' }), // from a board that does not send it
      agent({ agentSessionId: undefined, key: 'AF-2' }),
      agent({ key: 'AF-3', status: 'blocked' }),
    ]);
    const user = userEvent.setup();
    render(<LiveView onOpen={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: mode }));
    const buttons = await screen.findAllByRole('button', { name: /^Reassign/ });
    for (const button of buttons) {
      expect(button).toBeDisabled();
      await user.click(button);
      await user.click(button);
    }
    expect(screen.getAllByRole('button', { name: /^Reassign/ })).toHaveLength(3); // none is armed
    expect(mocked.reassign).not.toHaveBeenCalled();
  });

  it.each(['List', 'Assembly line'])('in %s, disarms when the task is blocked, and names the next session after two new clicks', async (mode) => {
    const mocked = await getApiMock();
    const first = agent();
    mocked.listAgents.mockResolvedValue([first]);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const user = userEvent.setup();
    render(<LiveView onOpen={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: mode }));
    const button = () => screen.getByRole('button', { name: /reassign\?? AF-12$/i });
    await screen.findByRole('button', { name: /^Reassign/ });
    await user.click(button());
    expect(button()).toHaveAccessibleName('Confirm reassign? AF-12');
    mocked.listAgents.mockResolvedValue([{ ...first, status: 'blocked' }]);
    await poll();
    mocked.listAgents.mockResolvedValue([first]);
    await poll();
    expect(button()).toHaveAccessibleName('Reassign AF-12');
    await user.click(screen.getByRole('button', { name: 'Note for AF-12' }));
    await user.type(screen.getByRole('textbox'), 'for worker-1');
    await user.click(button());
    // only the id tells the sessions apart: two can start in the same millisecond
    mocked.listAgents.mockResolvedValue([{ ...first, agentSessionId: 13, label: 'worker-2' }]);
    await poll();
    await user.click(button());
    expect(mocked.reassign).not.toHaveBeenCalled();
    await user.click(button());
    expect(mocked.reassign.mock.calls).toEqual([['AF-12', 13]]);
    // the note stays with the session it was written for
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('AF-12 · Draft from an ended session. for worker-1');
  });

  it('preserves steering note text and shows an inline error when addComment rejects', async () => {
    const mocked = await getApiMock();
    mocked.listAgents.mockResolvedValue([agent()]);
    mocked.addComment.mockRejectedValueOnce(new Error('Network down'));
    const user = userEvent.setup();

    render(<LiveView onOpen={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /^Note for/ }));
    const box = screen.getByPlaceholderText(/Note for the next agent/) as HTMLTextAreaElement;
    await user.type(box, 'keep this draft');
    await user.click(screen.getByRole('button', { name: /^Send note/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent(NOTE_UNKNOWN);
    expect(box.value).toBe('keep this draft');
  });
});
