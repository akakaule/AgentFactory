import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SupervisorStrip } from '../../client/src/components/SupervisorStrip.js';

vi.mock('../../client/src/api.js', () => ({ api: { listSupervisors: vi.fn(), getBuild: vi.fn().mockResolvedValue({ version: '0.3.0' }), getAttention: vi.fn().mockResolvedValue({ occurrences: [], outbox: [] }) } }));

async function mockSupervisors(value: unknown) {
  const mod = await import('../../client/src/api.js');
  (mod.api.listSupervisors as ReturnType<typeof vi.fn>).mockResolvedValue(value);
}

const sup = (over: Record<string, unknown> = {}) => ({
  name: 'dispatcher', kind: 'dispatcher', workspaces: ['default'], inFlight: 1, capacity: 2,
  pollSeconds: 15, polls: 9, version: null, startedAt: '', lastSeenAt: new Date().toISOString(),
  healthy: true, staleSeconds: 3, ...over,
});

describe('SupervisorStrip', () => {
  it('renders a healthy supervisor with its busy count', async () => {
    await mockSupervisors([sup()]);
    render(<SupervisorStrip />);
    expect(await screen.findByText('dispatcher')).toBeInTheDocument();
    expect(screen.getByText(/1\/2 busy/)).toBeInTheDocument();
  });

  it('shows the host a supervisor runs on, and nothing when it did not report one', async () => {
    await mockSupervisors([sup({ name: 'dispatcher-vm', host: 'agentvm01' }), sup({ name: 'reviewer', kind: 'reviewer', host: null })]);
    render(<SupervisorStrip />);
    expect(await screen.findByText('dispatcher-vm')).toBeInTheDocument();
    expect(screen.getByText('@ agentvm01')).toBeInTheDocument();
    expect(screen.getAllByText(/^@ /)).toHaveLength(1);
    expect(screen.getByText('dispatcher-vm').closest('.af-sup')!.getAttribute('title')).toContain('host: agentvm01');
  });

  it('names the build a supervisor runs, and marks one that is not the board\'s build', async () => {
    await mockSupervisors([
      sup({ name: 'dispatcher', version: '0.3.0' }),
      sup({ name: 'dispatcher-vm', version: '0.2.0-4-gdeadbee' }),
      sup({ name: 'reviewer', kind: 'reviewer', version: null }),
    ]);
    render(<SupervisorStrip />);
    const chip = (name: string) => screen.getByText(name).closest('.af-sup')!;
    expect(await screen.findByText('dispatcher-vm')).toBeInTheDocument();
    // every chip that reported a build says so in its tooltip
    expect(chip('dispatcher').getAttribute('title')).toContain('version: 0.3.0');
    expect(chip('dispatcher-vm').getAttribute('title')).toContain('version: 0.2.0-4-gdeadbee');
    expect(chip('reviewer').getAttribute('title')).toContain('version: not reported');
    // only the one on another build than the board (0.3.0) shows it on the chip
    const other = await screen.findByText('0.2.0-4-gdeadbee');
    expect(other.closest('.af-sup')).toBe(chip('dispatcher-vm'));
    expect(other.getAttribute('title')).toContain('0.3.0');
    expect(screen.getAllByText(/^0\.\d+\.\d+/)).toHaveLength(1);
  });

  it('marks a running supervisor that reports no build, as every one started before builds had a version does', async () => {
    await mockSupervisors([
      sup({ name: 'dispatcher', version: '0.3.0' }),
      sup({ name: 'reviewer', kind: 'reviewer', version: null }),
      sup({ name: 'watcher', kind: 'watcher', version: null, healthy: false, staleSeconds: 900 }),
    ]);
    render(<SupervisorStrip />);
    const chip = (name: string) => screen.getByText(name).closest('.af-sup')!;
    const mark = await screen.findByText('build not reported');
    expect(mark.closest('.af-sup')).toBe(chip('reviewer'));
    expect(mark.getAttribute('title')).toContain('0.3.0');
    // one that is down runs no build now: it is marked down, and its tooltip still says what is known
    expect(screen.getAllByText('build not reported')).toHaveLength(1);
    expect(chip('watcher').getAttribute('title')).toContain('version: not reported');
  });

  it('marks nothing while the board has not said which build it runs', async () => {
    const mod = await import('../../client/src/api.js');
    (mod.api.getBuild as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('older board: 404'));
    await mockSupervisors([sup({ name: 'reviewer', kind: 'reviewer', version: null }), sup({ name: 'dispatcher-vm', version: '0.2.0' })]);
    render(<SupervisorStrip />);
    expect(await screen.findByText('dispatcher-vm')).toBeInTheDocument();
    expect(screen.queryByText('build not reported')).not.toBeInTheDocument();
    expect(screen.queryByText('0.2.0')).not.toBeInTheDocument();
  });

  it('shows a down marker for an unhealthy supervisor', async () => {
    await mockSupervisors([sup({ name: 'reviewer', kind: 'reviewer', healthy: false, staleSeconds: 120 })]);
    render(<SupervisorStrip />);
    expect(await screen.findByText('reviewer')).toBeInTheDocument();
    expect(screen.getByText(/down · 120s/)).toBeInTheDocument();
  });

  it('hints to start the dispatcher when none have reported', async () => {
    await mockSupervisors([]);
    render(<SupervisorStrip />);
    expect(await screen.findByText(/No supervisor has reported/)).toBeInTheDocument();
  });
});
