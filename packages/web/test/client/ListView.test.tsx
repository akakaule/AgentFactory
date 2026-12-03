import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ListView } from '../../client/src/views/ListView.js';
import { Modal } from '../../client/src/components/Modal.js';
import type { Task } from '../../client/src/types.js';

vi.mock('../../client/src/api.js', () => ({ api: { setStatus: vi.fn() } }));

async function apiMock() {
  const mod = await import('../../client/src/api.js');
  return mod.api as unknown as { setStatus: ReturnType<typeof vi.fn> };
}

function makeTask(key: string, title: string, status: Task['status'], workspace = 'default'): Task {
  return {
    id: Math.random(), key, title, status, stage: 'implementation', kind: 'code', spec: 'spec', acceptanceCriteria: 'ac',
    resultSummary: null, seq: 1, workspace, claimedBy: null, claimedAt: null, archivedAt: null, aiReview: null, failure: null,
    unmetDependencyCount: 0,
    delivery: null,
    createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
  };
}

const tasks: Task[] = [
  makeTask('AF-6', 'Done task', 'done'),
  makeTask('AF-1', 'Backlog task', 'backlog'),
  makeTask('AF-3', 'In-progress task', 'in_progress'),
  makeTask('AF-4', 'In-review task', 'in_review'),
];

describe('ListView', () => {
  it("shows each task's cost, a dash when none is reported", () => {
    render(<ListView tasks={[
      { ...makeTask('AF-2', 'Costly task', 'in_progress'), costUsd: 1.5 },
      { ...makeTask('AF-5', 'Free task', 'backlog'), costUsd: null },
    ]} onOpen={vi.fn()} />);
    expect(screen.getByRole('columnheader', { name: 'Cost' })).toBeInTheDocument();
    const [costly, free] = screen.getAllByRole('row').slice(1);
    expect(costly!.querySelector('.cost')?.textContent).toBe('$1.50');
    expect(free!.querySelector('.cost')?.textContent).toBe('—');
  });

  it('renders one row per task, sorted active-first / archive-last', () => {
    render(<ListView tasks={tasks} onOpen={vi.fn()} />);
    const titles = screen.getAllByRole('row').slice(1).map((r) => r.querySelector('.ti')?.textContent);
    expect(titles).toEqual(['In-progress task', 'In-review task', 'Backlog task', 'Done task']);
  });

  it('sorts cancelled tasks after done, labelled Cancelled', () => {
    render(<ListView tasks={[makeTask('AF-7', 'Cancelled task', 'cancelled'), ...tasks]} onOpen={vi.fn()} />);
    const titles = screen.getAllByRole('row').slice(1).map((r) => r.querySelector('.ti')?.textContent);
    expect(titles.at(-1)).toBe('Cancelled task');
    expect(screen.getByText('Cancelled')).toBeInTheDocument();
  });

  it('shows status with its label and owner', () => {
    const claimed = { ...makeTask('AF-9', 'Claimed task', 'in_progress'), claimedBy: 'worker-1', claimedAt: '2024-01-01T00:00:00Z' };
    render(<ListView tasks={[claimed, makeTask('AF-1', 'Plain task', 'backlog')]} onOpen={vi.fn()} />);
    expect(screen.getByText('In Progress')).toBeInTheDocument();
    expect(screen.getByText('worker-1')).toBeInTheDocument();
    expect(screen.getByText('you')).toBeInTheDocument();
  });

  it('shows when a row is waiting on unmet dependencies', () => {
    render(
      <ListView
        tasks={[{ ...makeTask('AF-2', 'Waiting task', 'queued'), unmetDependencyCount: 1 }]}
        onOpen={vi.fn()}
      />,
    );

    expect(screen.getByText('Waiting on 1')).toBeInTheDocument();
  });

  it('does not show waiting on a row after the task has started', () => {
    render(
      <ListView
        tasks={[{ ...makeTask('AF-2', 'Active task', 'in_progress'), unmetDependencyCount: 1 }]}
        onOpen={vi.fn()}
      />,
    );

    expect(screen.queryByText('Waiting on 1')).not.toBeInTheDocument();
  });

  it('calls onOpen with the task key when a row is clicked', async () => {
    const onOpen = vi.fn();
    const user = userEvent.setup();
    render(<ListView tasks={tasks} onOpen={onOpen} />);
    await user.click(screen.getByText('In-review task'));
    expect(onOpen).toHaveBeenCalledWith('AF-4');
  });

  it('shows the workspace column only for multi-workspace boards', () => {
    const mixed = [makeTask('AF-1', 'A task', 'backlog', 'repo-a')];
    const { rerender } = render(<ListView tasks={mixed} onOpen={vi.fn()} />);
    expect(screen.queryByText('Workspace')).not.toBeInTheDocument();
    expect(screen.queryByText('repo-a')).not.toBeInTheDocument();

    rerender(<ListView tasks={mixed} multiWs onOpen={vi.fn()} />);
    expect(screen.getByText('Workspace')).toBeInTheDocument();
    expect(screen.getByText('repo-a')).toBeInTheDocument();
  });
});

describe('ListView bulk actions', () => {
  beforeEach(async () => { (await apiMock()).setStatus.mockReset().mockResolvedValue({}); });

  const gated = { ...makeTask('AF-5', 'Gated task', 'backlog'),
    queueGate: { action: 'block', reasons: [{ code: 'outcome_unclear', message: 'the requested outcome is unclear' }] } } as Task;
  // sorted: AF-3 (in progress) first, then the backlog rows in input order
  const bulk: Task[] = [makeTask('AF-1', 'Backlog one', 'backlog'), makeTask('AF-2', 'Backlog two', 'backlog'), makeTask('AF-3', 'Running task', 'in_progress'), gated];
  const row = (title: string) => screen.getByText(title).closest('tr')!;
  const selectedKeys = () => screen.getAllByRole('row').slice(1)
    .filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.querySelector('.c-key')?.textContent);

  it('ctrl-click selects rows without opening them; a plain click still opens', async () => {
    const onOpen = vi.fn();
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={onOpen} />);
    await user.keyboard('{Control>}');
    await user.click(row('Backlog one'));
    await user.click(row('Backlog two'));
    await user.keyboard('{/Control}');
    expect(onOpen).not.toHaveBeenCalled();
    expect(selectedKeys()).toEqual(['AF-1', 'AF-2']);
    expect(screen.getByText('2 selected')).toBeInTheDocument();
    await user.click(row('Running task'));
    expect(onOpen).toHaveBeenCalledWith('AF-3');
  });

  it('a checkbox toggles one row and shift-click extends a range from it', async () => {
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-3' }));
    await user.keyboard('{Shift>}');
    await user.click(row('Backlog two'));
    await user.keyboard('{/Shift}');
    expect(selectedKeys()).toEqual(['AF-3', 'AF-1', 'AF-2']);
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-1' }));
    expect(selectedKeys()).toEqual(['AF-3', 'AF-2']);
  });

  it('the header checkbox selects every row, then clears them', async () => {
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.click(screen.getByRole('checkbox', { name: 'Select all' }));
    expect(selectedKeys()).toHaveLength(4);
    await user.click(screen.getByRole('checkbox', { name: 'Select all' }));
    expect(selectedKeys()).toHaveLength(0);
  });

  it('right-clicking an unselected row selects only that row and opens the menu', async () => {
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-1' }));
    await user.pointer({ keys: '[MouseRight]', target: row('Backlog two') });
    expect(selectedKeys()).toEqual(['AF-2']);
    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: /Queue 1 task/ })).toBeEnabled();
    expect(within(menu).getByRole('menuitem', { name: /Cancel 1 task/ })).toBeEnabled();
  });

  it('right-clicking a selected row keeps the whole selection', async () => {
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-1' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-2' }));
    await user.pointer({ keys: '[MouseRight]', target: row('Backlog two') });
    expect(selectedKeys()).toEqual(['AF-1', 'AF-2']);
    expect(screen.getByRole('menuitem', { name: /Queue 2 tasks/ })).toBeEnabled();
  });

  it('queues the selected tasks that can be queued and says why the rest were skipped', async () => {
    const m = await apiMock();
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={vi.fn()} onChanged={onChanged} />);
    await user.click(screen.getByRole('checkbox', { name: 'Select all' }));
    await user.pointer({ keys: '[MouseRight]', target: row('Backlog one') });
    const menu = screen.getByRole('menu');
    expect(within(menu).getByText(/AF-3: already in progress/i)).toBeInTheDocument();
    expect(within(menu).getByText(/AF-5: Task Intelligence blocks queueing/)).toBeInTheDocument();
    await user.click(within(menu).getByRole('menuitem', { name: /Queue 2 tasks/ }));
    expect(m.setStatus.mock.calls).toEqual([['AF-1', 'queued', undefined, undefined], ['AF-2', 'queued', undefined, undefined]]);
    expect(onChanged).toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Queued 2 tasks.');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('disables Queue when nothing selected can be queued', async () => {
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.pointer({ keys: '[MouseRight]', target: row('Running task') });
    expect(screen.getByRole('menuitem', { name: /Queue/ })).toBeDisabled();
  });

  it('queues a task Task Intelligence flagged for acknowledgment only after a confirm, naming its revision', async () => {
    const m = await apiMock();
    const flagged = { ...makeTask('AF-7', 'Flagged task', 'backlog'),
      queueGate: { action: 'acknowledge', reasons: [{ code: 'scope_unbounded', message: 'the task scope is not bounded' }] },
      intake: { state: 'current', overridden: false, policy: null, assessment: { sourceRevision: 'rev-7' } } } as unknown as Task;
    const user = userEvent.setup();
    render(<ListView tasks={[flagged]} onOpen={vi.fn()} />);
    await user.pointer({ keys: '[MouseRight]', target: row('Flagged task') });
    await user.click(screen.getByRole('menuitem', { name: /Queue 1 task/ }));
    expect(m.setStatus).not.toHaveBeenCalled();
    await user.click(screen.getByRole('menuitem', { name: /Confirm: queue 1 task, 1 flagged/ }));
    expect(m.setStatus).toHaveBeenCalledWith('AF-7', 'queued', undefined, { expectedRevision: 'rev-7' });
  });

  it('cancel asks for confirmation, warning about started work, then cancels every selected task', async () => {
    const m = await apiMock();
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-1' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-3' }));
    await user.pointer({ keys: '[MouseRight]', target: row('Running task') });
    await user.click(screen.getByRole('menuitem', { name: /Cancel 2 tasks/ }));
    expect(m.setStatus).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toHaveTextContent('1 has already started');
    await user.click(screen.getByRole('menuitem', { name: /Confirm cancel 2 tasks/ }));
    expect(m.setStatus.mock.calls).toEqual([['AF-3', 'cancelled'], ['AF-1', 'cancelled']]);
    expect(screen.getByRole('status')).toHaveTextContent('Cancelled 2 tasks.');
  });

  it('reports the tasks that failed and keeps them selected', async () => {
    const m = await apiMock();
    m.setStatus.mockRejectedValueOnce(new Error('only backlog or cancelled tasks can be queued this way'));
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-1' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-2' }));
    await user.pointer({ keys: '[MouseRight]', target: row('Backlog one') });
    await user.click(screen.getByRole('menuitem', { name: /Queue 2 tasks/ }));
    expect(screen.getByRole('status')).toHaveTextContent('Queued 1 task. 1 failed: AF-1: only backlog or cancelled tasks can be queued this way');
    expect(selectedKeys()).toEqual(['AF-1']);
  });

  it('Escape closes the menu, then clears the selection', async () => {
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.pointer({ keys: '[MouseRight]', target: row('Backlog one') });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(selectedKeys()).toEqual(['AF-1']);
    await user.keyboard('{Escape}');
    expect(selectedKeys()).toEqual([]);
  });

  it('does not clear the selection when Escape closes an open modal/drawer on top', async () => {
    const closeDialog = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-1' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-2' }));
    expect(selectedKeys()).toEqual(['AF-1', 'AF-2']);

    rerender(
      <>
        <ListView tasks={bulk} onOpen={vi.fn()} />
        <Modal ariaLabel="Layered dialog" onClose={closeDialog}>
          <p>Dialog body</p>
        </Modal>
      </>,
    );

    await user.keyboard('{Escape}');
    expect(closeDialog).toHaveBeenCalledTimes(1);
    expect(selectedKeys()).toEqual(['AF-1', 'AF-2']);

    rerender(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.keyboard('{Escape}');
    expect(selectedKeys()).toEqual([]);
  });

  it('the selection bar opens the same menu without a right-click', async () => {
    const user = userEvent.setup();
    render(<ListView tasks={bulk} onOpen={vi.fn()} />);
    await user.click(screen.getByRole('checkbox', { name: 'Select AF-1' }));
    await user.click(screen.getByRole('button', { name: 'Actions' }));
    expect(screen.getByRole('menuitem', { name: /Queue 1 task/ })).toBeEnabled();
  });
});
