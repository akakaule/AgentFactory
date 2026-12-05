import { existsSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';

// Everything here handles Windows paths (`.cmd` shims), so it uses Windows path rules on any host.
const { basename, dirname, isAbsolute, join, relative, resolve } = win32;

export interface ResolvedCommand {
  command: string;
  args: string[];
}

/** Well-known npm global shim JS entry points (relative to the `.cmd` directory). */
const KNOWN_SHIM_ENTRIES: Record<string, readonly string[]> = {
  'codex.cmd': [join('node_modules', '@openai', 'codex', 'bin', 'codex.js')],
  'claude.cmd': [join('node_modules', '@anthropic-ai', 'claude-code', 'cli.js')],
};

/**
 * Resolve a Windows npm `.cmd`/`.bat` shim to its underlying Node.js script so it can be
 * spawned directly with `process.execPath` — completely avoiding `cmd.exe` argument parsing
 * and injection hazards. Returns `null` if `cmdPath` is not a `.cmd`/`.bat` shim or no
 * underlying `.js` entry can be safely resolved.
 */
export function resolveNpmCmdShim(
  cmdPath: string,
  opts: {
    fileExists?: (path: string) => boolean;
    readFile?: (path: string) => string;
    nodePath?: string;
    knownRelativePaths?: readonly string[];
  } = {},
): ResolvedCommand | null {
  if (!/\.(cmd|bat)$/i.test(cmdPath)) return null;
  const fileExists = opts.fileExists ?? existsSync;
  const readFile = opts.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const nodePath = opts.nodePath ?? process.execPath;
  const dir = dirname(cmdPath);
  const name = basename(cmdPath).toLowerCase();

  const candidates = [...(opts.knownRelativePaths ?? []), ...(KNOWN_SHIM_ENTRIES[name] ?? [])];
  for (const rel of candidates) {
    const target = join(dir, rel);
    if (fileExists(target)) return { command: nodePath, args: [target] };
  }

  // Generic npm shim fallback: parse `"%dp0%\<path>.js"` or `"%~dp0\<path>.js"` from the `.cmd`.
  try {
    const content = readFile(cmdPath);
    const match = content.match(/["']%(?:~?dp0)%[\\/]([^"'\r\n]+\.(?:c|m)?js)["']/i);
    if (match?.[1]) {
      const normalizedRel = match[1].replace(/[\\/]+/g, '/');
      const target = resolve(dir, normalizedRel);
      const relCheck = relative(resolve(dir), target);
      if (relCheck && !relCheck.startsWith('..') && !isAbsolute(relCheck) && fileExists(target)) {
        return { command: nodePath, args: [target] };
      }
    }
  } catch {
    /* unreadable shim (e.g., bare name not yet resolved to a path) — fall back */
  }
  return null;
}

const CMD_META = /([()%!^"<>&|])/g;

function assertSafeForCmdExe(value: string, label: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Windows cmd.exe ${label} cannot contain CR, LF, or NUL characters`);
  }
}

/**
 * Quote the `.cmd`/`.bat` command path itself for `cmd.exe /d /s /c "<cmd> <args>"`.
 * Double quotes are illegal in Windows paths; wrapping in `"..."` protects spaces and
 * `&|<>()^`, while `%` and `!` are broken out and caret-escaped so env vars are never expanded.
 */
export function winQuoteCommand(cmd: string): string {
  assertSafeForCmdExe(cmd, 'command');
  if (cmd.includes('"')) {
    throw new Error('Windows cmd.exe command path cannot contain double quotes');
  }
  return `"${cmd}"`.replace(/([%!])/g, '"^$1"');
}

/**
 * Quote one argument for a `.cmd`/`.bat` invocation via `cmd.exe /d /s /c "<cmd> <args>"`
 * (cross-spawn double-escaping for CVE-2024-27980 / BatBadBut).
 *
 * 1. Reject CR, LF, and NUL — `cmd.exe` unconditionally splits commands on newlines.
 * 2. Apply Windows C-runtime (`CommandLineToArgvW`) quoting (double backslashes before `"` and
 *    at the end, then wrap in `"..."`).
 * 3. Caret-escape all `cmd.exe` metacharacters `()%!^"<>&|` TWICE: once for `cmd.exe /d /s /c`
 *    and once for the `.cmd` batch file's `%*` expansion.
 */
export function winQuote(arg: string): string {
  assertSafeForCmdExe(arg, 'argument');
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  escaped = `"${escaped}"`;
  escaped = escaped.replace(CMD_META, '^$1');
  escaped = escaped.replace(CMD_META, '^$1');
  return escaped;
}

/**
 * Build argv for `spawn(ComSpec, buildCmdExeArgs(command, args), { windowsVerbatimArguments: true })`.
 * Wraps the entire command line in outer double quotes so `cmd.exe /s /c` strips ONLY the outer
 * wrapper and preserves the quoted command and arguments verbatim.
 */
export function buildCmdExeArgs(command: string, args: readonly string[]): string[] {
  const line = [winQuoteCommand(command), ...args.map(winQuote)].join(' ');
  return ['/d', '/s', '/c', `"${line}"`];
}
