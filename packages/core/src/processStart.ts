import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** What the system says of each id: a start time, null for a process that has ended, or nothing. */
export type StartTimes = Map<number, string | null>;

/** The WMI form of a time, `20261223091803.047189+060`, as UTC with every digit it came with. */
export function wmiTimeToUtc(raw: string): string | undefined {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{6})([+-]\d{3})$/.exec(raw);
  if (!m) return undefined;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const utc = new Date(Date.UTC(year, month - 1, day, hour, minute - Number(m[8]), second));
  return `${utc.toISOString().slice(0, 19)}.${m[7]}Z`;
}

/**
 * The start of a process in `/proc/<pid>/stat`, in clock ticks after boot; null for a zombie, which
 * has ended. The name comes in brackets and may hold spaces and brackets itself, so the fields are
 * counted from the last one.
 */
export function linuxStartTicks(stat: string): string | null | undefined {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  if (fields[0] === 'Z') return null;
  return /^\d+$/.test(fields[19] ?? '') ? fields[19] : undefined;
}

function readWindows(pids: readonly number[]): StartTimes {
  // WMI and not Get-Process: that one gives no start time for a process of another account, and
  // after a reboot such a process can hold the id a part had.
  const query = `select ProcessId,CreationDate from Win32_Process where ${pids.map((pid) => `ProcessId=${pid}`).join(' or ')}`;
  const script = `$ErrorActionPreference='Stop'; foreach ($p in ([wmisearcher]'${query}').Get()) { '' + $p.ProcessId + ' ' + $p.CreationDate }`;
  const powershell = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const out = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
    windowsHide: true,
  });
  const starts: StartTimes = new Map();
  for (const line of out.split(/\r?\n/)) {
    const [pid, time] = line.split(' ');
    const start = wmiTimeToUtc(time ?? '');
    if (start) starts.set(Number(pid), start);
  }
  return starts;
}

function readLinux(pids: readonly number[]): StartTimes {
  // ticks start again at every boot, so they name a process only together with the boot
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const starts: StartTimes = new Map();
  for (const pid of pids) {
    try {
      const ticks = linuxStartTicks(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (ticks !== undefined) starts.set(pid, ticks && `${ticks} ticks after boot ${boot}`);
    } catch {
      // nothing is said of this id; the others are read all the same
    }
  }
  return starts;
}

/** Fixed language and time zone: `ps` writes the same start differently under others. */
export function readWithPs(pids: readonly number[]): StartTimes {
  let out: string;
  try {
    out = execFileSync('ps', ['-o', 'pid=,stat=,lstart=', '-p', pids.join(',')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
  } catch (err) {
    // ps ends with 1 and says nothing when none of the ids is in use
    const failed = err as { status?: number | null; stdout?: string; stderr?: string };
    if (failed.status !== 1 || failed.stderr) throw err;
    out = failed.stdout ?? '';
  }
  const starts: StartTimes = new Map();
  for (const line of out.split('\n')) {
    const [pid, state, ...start] = line.trim().split(/\s+/);
    if (state?.startsWith('Z')) starts.set(Number(pid), null);
    else if (start.length > 0) starts.set(Number(pid), `${start.join(' ')} UTC`);
  }
  return starts;
}

/**
 * When each of these processes started, as the operating system reports it. The same process always
 * reads the same, and a later process under its id reads differently. An id that is missing from the
 * result says nothing about whether it is in use. Throws when the system could not be asked at all.
 */
export function readStartTimes(pids: readonly number[]): StartTimes {
  if (process.platform === 'win32') return readWindows(pids);
  return process.platform === 'linux' ? readLinux(pids) : readWithPs(pids);
}

/** Minimal process identity recorded by a launcher or supervisor. */
export interface OsProcessRecord {
  pid: number;
  osStart?: string | undefined;
}

/**
 * Cross-platform PID liveness probe using `process.kill(pid, 0)`.
 * EPERM means the process exists (owned by another user); ESRCH means it does not exist.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * What became of a recorded process:
 * - `ours`: it runs, its id and its start time are the recorded ones;
 * - `gone`: no process has its id, or the one that had it has ended;
 * - `another`: its id belongs to a process with another start time;
 * - `unverified`: its id is in use and nothing says by whom, because the entry holds no start time
 *   or the system gave none. Such a process is neither ended nor replaced.
 */
export type Verdict = 'ours' | 'gone' | 'another' | 'unverified';

export interface Judged<E extends OsProcessRecord = OsProcessRecord> {
  entry: E;
  verdict: Verdict;
  /** The start time the system reports for the id now. */
  systemStart: string | undefined;
  /** Why the start time could not be read. */
  readError: string | undefined;
}

/** Asks the system once for all entries, and not at all when none of the ids is in use. */
export function judge<E extends OsProcessRecord>(
  entries: readonly E[],
  readStarts: (pids: readonly number[]) => StartTimes = readStartTimes,
): Judged<E>[] {
  const live = entries.filter((entry) => isPidAlive(entry.pid));
  let starts: StartTimes = new Map();
  let readError: string | undefined;
  try {
    if (live.length > 0) starts = readStarts(live.map((entry) => entry.pid));
  } catch (err) {
    readError = (err as Error).message.trim();
  }
  return entries.map((entry) => {
    const start = starts.get(entry.pid);
    const verdict = (): Verdict => {
      // asked again after the read: what ended meanwhile is gone, what lives without a start time is not
      if (!live.includes(entry) || start === null || !isPidAlive(entry.pid)) return 'gone';
      if (start === undefined || entry.osStart === undefined) return 'unverified';
      return entry.osStart === start ? 'ours' : 'another';
    };
    return { entry, verdict: verdict(), systemStart: start ?? undefined, readError };
  });
}
