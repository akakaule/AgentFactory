import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The WMI form of a time, `20261223091803.047189+060`, as UTC with every digit it came with. */
export function wmiTimeToUtc(raw: string): string {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{6})([+-]\d{3})$/.exec(raw);
  if (!m) throw new Error(`unexpected process start time "${raw}"`);
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const utc = new Date(Date.UTC(year, month - 1, day, hour, minute - Number(m[8]), second));
  return `${utc.toISOString().slice(0, 19)}.${m[7]}Z`;
}

/**
 * The start of a process in `/proc/<pid>/stat`, in clock ticks after boot; undefined for a zombie,
 * which has ended. The name comes in brackets and may hold spaces and brackets itself, so the
 * fields are counted from the last one.
 */
export function linuxStartTicks(stat: string): string | undefined {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = fields[19];
  if (ticks === undefined || !/^\d+$/.test(ticks)) throw new Error('unexpected content of /proc/<pid>/stat');
  return fields[0] === 'Z' ? undefined : ticks;
}

function readWindows(pids: readonly number[]): Map<number, string> {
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
  const lines = out.split(/\r?\n/).filter(Boolean).map((line) => line.split(' ') as [string, string]);
  return new Map(lines.map(([pid, time]) => [Number(pid), wmiTimeToUtc(time)]));
}

function readLinux(pids: readonly number[]): Map<number, string> {
  // ticks start again at every boot, so they name a process only together with the boot
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const starts = new Map<number, string>();
  for (const pid of pids) {
    try {
      const ticks = linuxStartTicks(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (ticks !== undefined) starts.set(pid, `${ticks} ticks after boot ${boot}`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ESRCH') throw err;
    }
  }
  return starts;
}

/** Fixed language and time zone: `ps` writes the same start differently under others. */
export function readWithPs(pids: readonly number[]): Map<number, string> {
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
  const starts = new Map<number, string>();
  for (const line of out.split('\n')) {
    const [pid, state, ...start] = line.trim().split(/\s+/);
    if (pid && state && !state.startsWith('Z')) starts.set(Number(pid), `${start.join(' ')} UTC`);
  }
  return starts;
}

/**
 * When each of these processes started, as the operating system reports it. The same process always
 * reads the same, and a later process under its id reads differently. An id that is not in the
 * result is not in use. Throws when the system could not be asked.
 */
export function readStartTimes(pids: readonly number[]): Map<number, string> {
  if (process.platform === 'win32') return readWindows(pids);
  return process.platform === 'linux' ? readLinux(pids) : readWithPs(pids);
}
