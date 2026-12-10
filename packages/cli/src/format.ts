import type { CheckSeverity, ManagedProcessName } from './types.js';

const COLORS_ENABLED = (): boolean =>
  !process.env['NO_COLOR'] && (process.stdout.isTTY ?? false);

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
} as const;

export type ColorName = keyof typeof ANSI;

export function paint(text: string, color: ColorName, enabled = COLORS_ENABLED()): string {
  if (!enabled) return text;
  return `${ANSI[color]}${text}${ANSI.reset}`;
}

export const SERVICE_COLOR: Record<ManagedProcessName, ColorName> = {
  web: 'green',
  'web-client': 'cyan',
  dispatcher: 'blue',
  reviewer: 'magenta',
  watcher: 'yellow',
  intake: 'cyan',
};

export function servicePrefix(name: ManagedProcessName, enabled = COLORS_ENABLED()): string {
  const padded = name.padEnd(10, ' ');
  return paint(`[${padded}]`, SERVICE_COLOR[name], enabled);
}

export function statusBadge(severity: CheckSeverity, enabled = COLORS_ENABLED()): string {
  switch (severity) {
    case 'ok':
      return paint(' OK ', 'green', enabled);
    case 'warn':
      return paint('WARN', 'yellow', enabled);
    case 'fail':
      return paint('FAIL', 'red', enabled);
  }
}

export function formatDuration(ms: number): string {
  if (ms < 0) return '0s';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return `${min}m ${sec}s`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  if (hrs < 24) return `${hrs}h ${remMin}m`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return `${days}d ${remHrs}h`;
}

export function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => stripAnsi(r[i] ?? '').length)),
  );
  const padCell = (cell: string, width: number): string => {
    const visible = stripAnsi(cell).length;
    return cell + ' '.repeat(Math.max(0, width - visible));
  };
  const headerLine = headers.map((h, i) => padCell(h, widths[i]!)).join('  ');
  const sepLine = widths.map((w) => '─'.repeat(w)).join('  ');
  const bodyLines = rows.map((r) => r.map((c, i) => padCell(c, widths[i]!)).join('  '));
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}
