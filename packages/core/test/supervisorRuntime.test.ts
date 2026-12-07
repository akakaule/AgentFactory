import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  installCrashGuard,
  killProcessTree,
  type ExecFileSyncFn,
  type KillableChild,
  type ProcessKillFn,
} from '../src/supervisorRuntime.js';

function fakeChild(pid: number | undefined = 4321) {
  return {
    pid,
    kill: vi.fn(() => true),
  } satisfies KillableChild;
}

function fakeProcess() {
  return Object.assign(new EventEmitter(), { exit: vi.fn() });
}

describe('killProcessTree', () => {
  it('uses taskkill with an argument array to terminate the full Windows tree', () => {
    const child = fakeChild();
    const execFile = vi.fn<ExecFileSyncFn>();

    killProcessTree(child, 'SIGKILL', {
      platform: 'win32',
      systemRoot: 'C:\\Windows',
      execFile,
    });

    expect(execFile).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\taskkill.exe',
      ['/PID', '4321', '/T', '/F'],
      { windowsHide: true, stdio: 'ignore', timeout: 10_000 },
    );
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('signals the negative PID process group on POSIX so detached descendants exit together', () => {
    const child = fakeChild();
    const execFile = vi.fn<ExecFileSyncFn>();
    const processKill = vi.fn<ProcessKillFn>();

    killProcessTree(child, 'SIGTERM', {
      platform: 'linux',
      execFile,
      processKill,
    });

    expect(execFile).not.toHaveBeenCalled();
    expect(processKill).toHaveBeenCalledWith(-4321, 'SIGTERM');
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('falls back to child.kill on POSIX when the process-group kill fails (e.g. ESRCH / non-detached child)', () => {
    const child = fakeChild();
    const processKill = vi.fn<ProcessKillFn>(() => {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    });

    killProcessTree(child, 'SIGKILL', {
      platform: 'darwin',
      processKill,
    });

    expect(processKill).toHaveBeenCalledWith(-4321, 'SIGKILL');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('falls back to child.kill when taskkill fails or the pid is invalid', () => {
    const taskkillFailure: ExecFileSyncFn = () => {
      throw new Error('taskkill failed');
    };
    const child = fakeChild();
    killProcessTree(child, 'SIGKILL', {
      platform: 'win32',
      systemRoot: 'C:\\Windows',
      execFile: taskkillFailure,
    });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    const noPid = fakeChild(0);
    const execFile = vi.fn<ExecFileSyncFn>();
    const processKill = vi.fn<ProcessKillFn>();
    killProcessTree(noPid, 'SIGKILL', {
      platform: 'linux',
      execFile,
      processKill,
    });
    expect(execFile).not.toHaveBeenCalled();
    expect(processKill).not.toHaveBeenCalled();
    expect(noPid.kill).toHaveBeenCalledWith('SIGKILL');
  });
});

describe('installCrashGuard', () => {
  it.each(['uncaughtException', 'unhandledRejection'] as const)(
    'on %s it stops the supervisor, then exits non-zero',
    (event) => {
      const proc = fakeProcess();
      const order: string[] = [];
      const stop = vi.fn(() => { order.push('stop'); });
      proc.exit.mockImplementation(() => { order.push('exit'); });
      const log = { error: vi.fn() };
      installCrashGuard('dispatcher', stop, proc, log);

      proc.emit(event, new Error('boom'));

      expect(order).toEqual(['stop', 'exit']);
      expect(proc.exit).toHaveBeenCalledWith(1);
      expect(log.error.mock.calls[0]![0]).toContain('boom');
    },
  );

  it('still exits when stopping throws, and handles a second fault only once', () => {
    const proc = fakeProcess();
    const stop = vi.fn(() => {
      throw new Error('stop failed');
    });
    installCrashGuard('intake', stop, proc, { error: vi.fn() });

    proc.emit('uncaughtException', new Error('first'));
    proc.emit('unhandledRejection', 'second');

    expect(stop).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
  });
});
