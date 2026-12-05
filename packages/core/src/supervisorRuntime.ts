import { execFileSync } from 'node:child_process';
import { win32 as win32Path } from 'node:path';

/** Minimal child-process shape needed for process-tree termination. */
export interface KillableChild {
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type ExecFileSyncFn = (
  file: string,
  args: string[],
  options: { windowsHide: boolean; stdio: 'ignore'; timeout: number },
) => unknown;

export type ProcessKillFn = (pid: number, signal?: NodeJS.Signals | number) => boolean | void;

export interface ProcessTreeOptions {
  platform: NodeJS.Platform;
  systemRoot: string;
  execFile: ExecFileSyncFn;
  processKill: ProcessKillFn;
}

/**
 * Terminate a spawned process and its descendants.
 * - On Windows, engines may be launched through a cmd.exe shim, so killing only the tracked child
 *   orphans descendants; `taskkill.exe /PID <pid> /T /F` closes the full tree without shell parsing.
 * - On POSIX, a child spawned with `detached: true` leads its own process group (`-pid`), so
 *   signalling `-pid` terminates descendants (e.g. MCP servers) together; if the child is not a
 *   group leader (or already gone), we fall back cleanly to `child.kill(signal)`.
 */
export function killProcessTree(
  child: KillableChild,
  signal: NodeJS.Signals = 'SIGTERM',
  overrides: Partial<ProcessTreeOptions> = {},
): void {
  const platform = overrides.platform ?? process.platform;
  const systemRoot = overrides.systemRoot ?? process.env['SystemRoot'] ?? 'C:\\Windows';
  const execFile: ExecFileSyncFn = overrides.execFile ?? ((file, args, options) => execFileSync(file, args, options));
  const processKill: ProcessKillFn = overrides.processKill ?? ((pid, sig) => process.kill(pid, sig));
  const pid = child.pid;
  const hasValidPid = Number.isInteger(pid) && (pid ?? 0) > 0;

  if (platform === 'win32' && hasValidPid) {
    try {
      execFile(
        win32Path.join(systemRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore', timeout: 10_000 },
      );
      return;
    } catch {
      // The wrapper may already have exited, or taskkill may be unavailable. Fall back below.
    }
  } else if (platform !== 'win32' && hasValidPid) {
    try {
      processKill(-(pid as number), signal);
      return;
    } catch {
      // Child may not be a process-group leader (not detached) or already exited. Fall back below.
    }
  }

  try {
    child.kill(signal);
  } catch {
    // Best-effort cleanup: the child may already be gone.
  }
}

/** The slice of `process` the crash guard needs (a fake in tests). */
export interface CrashProcess {
  on(event: 'uncaughtException' | 'unhandledRejection', listener: (err: unknown) => void): unknown;
  exit(code: number): unknown;
}

/**
 * Windows does not kill a process's children when it dies, so a supervisor that crashes would
 * leave in-flight sessions (and their MCP servers) running unsupervised. On a fatal error, invoke
 * `stop` (which synchronously tears down timers / child trees), then exit non-zero as Node would.
 */
export function installCrashGuard(
  name: string,
  stop: () => void,
  proc: CrashProcess = process,
  log: Pick<Console, 'error'> = console,
): void {
  let crashed = false;
  const fatal = (kind: string) => (err: unknown): void => {
    if (crashed) return;
    crashed = true;
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    log.error(`[${name}] ${kind}: ${detail} — killing in-flight sessions and exiting`);
    try {
      stop();
    } catch (e) {
      log.error(`[${name}] stopping sessions failed: ${(e as Error).message}`);
    }
    proc.exit(1);
  };
  proc.on('uncaughtException', fatal('uncaught exception'));
  proc.on('unhandledRejection', fatal('unhandled rejection'));
}
