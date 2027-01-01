#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync, statSync, existsSync, readdirSync, openSync, readSync, closeSync, type Dirent } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { openCore, createHttpCore, resolveBoardToken, assertAbsoluteOverrides, NotFoundError, assertBoardCapabilities, buildMismatchNote, buildVersion, versionLabel, resolveAgyCommand, installCrashGuard, killProcessTree, resolveNpmCmdShim, buildCmdExeArgs, resolveHost, QuotaReader } from '@agentfactory/core';
import { loadConfig, workerTokenProblem } from './config.js';
import { Dispatcher, sanitizeWorkerBaseEnv, HOST_SHORTAGE_CODES, errorCode } from './dispatcher.js';
import { resolveClaudeCommand, pickFromWhich } from './claude.js';
import { resolveCodexCommand } from './codex.js';
import { encodeProjectDir } from './transcript.js';
import type { DispatcherDeps, LogWriter, McpServerSpec, SpawnFn } from './types.js';

// All diagnostics go to stderr/stdout via console; this is a long-running supervisor.
const configPath = resolve(process.argv[2] ?? 'dispatcher.config.json');
const config = loadConfig(configPath, (p) => readFileSync(p, 'utf8'));
console.log(`[dispatcher] AgentFactory ${versionLabel(buildVersion())}`);

// Backend branch (#46): a board URL + supervisor token (remote-capable, HTTP) — or the local
// SQLite file as always. The config schema guarantees exactly one of the two is set.
let core: import('./types.js').DispatcherCore;
if (config.board) {
  const token = resolveBoardToken(config.board, process.env, 'dispatcher board token');
  // Workers get a PLAIN service token (least privilege — a worker must never release
  // another worker's claim, nor pass for a supervisor); without one the dispatcher does not start.
  const workerToken =
    config.board.workerToken?.trim() ||
    (config.board.workerTokenEnv ? process.env[config.board.workerTokenEnv]?.trim() : undefined);
  if (!workerToken) {
    console.error(`[dispatcher] ${workerTokenProblem(null)}`);
    process.exit(1);
  }
  assertAbsoluteOverrides(config.repoPathOverrides, 'dispatcher');
  const http = createHttpCore(config.board.url, token);
  // Fail fast at startup — not as a 403 mid-tick on releaseClaim — when the token can't do the job.
  try {
    const id = await http.whoami();
    if (!id.supervisor) {
      console.error(`[dispatcher] board token '${id.label}' lacks the supervisor capability (releaseClaim needs it) — mint with: npm run token -- --supervisor`);
      process.exit(1);
    }
    try { assertBoardCapabilities(id); } catch (err) {
      console.error(`[dispatcher] ${(err as Error).message}`);
      process.exit(1);
    }
    const problem = workerTokenProblem(await createHttpCore(config.board.url, workerToken).whoami());
    if (problem) {
      console.error(`[dispatcher] ${problem}`);
      process.exit(1);
    }
    console.log(`[dispatcher] board ${config.board.url} as '${id.label}' (supervisor)`);
    const drift = buildMismatchNote(id.buildVersion);
    if (drift) console.warn(`[dispatcher] ${drift}`);
  } catch (err) {
    if (err instanceof NotFoundError) {
      console.error(`[dispatcher] board ${config.board.url} does not expose /api/agent/whoami — deploy a board build with #46`);
      process.exit(1);
    }
    throw err; // unreachable board / bad credentials — the raw error says which
  }
  // Resolved-in-place (same pattern as the db absolutization below) so the session
  // spawner reads the effective values without re-deriving them.
  config.board.token = token;
  config.board.workerToken = workerToken;
  core = http as unknown as import('./types.js').DispatcherCore;
} else {
  // Absolutise the DB path (relative to the config file) so the dispatcher's poller AND
  // each worker's MCP server — whose cwd is the workspace repo, not here — open the SAME DB.
  // openCore also runs migrations — a board-mode process must never touch schema, which is
  // why this call lives on the db-only branch.
  config.db = resolve(dirname(configPath), config.db!);
  core = openCore(config.db) as unknown as import('./types.js').DispatcherCore;
}

// Resolve the agentfactory MCP server entry from the installed @agentfactory/mcp package
// (no "exports" map → subpath resolution of dist/index.js is allowed). Launched per
// session with node, so a fresh build's tool descriptions and protocol always apply.
const requireFrom = createRequire(import.meta.url);
const mcpEntry = requireFrom.resolve('@agentfactory/mcp/dist/index.js');
const mcp: McpServerSpec = { command: process.execPath, args: [mcpEntry] };
// The Antigravity ACP runner ships in core's dist (exported subpath); agy workers run under it.
const agyRunner: McpServerSpec = { command: process.execPath, args: [requireFrom.resolve('@agentfactory/core/antigravity-runner')] };

const logDir = resolve(dirname(configPath), 'logs');
mkdirSync(logDir, { recursive: true });

function feedStdin(child: ReturnType<typeof spawn>, stdin: string | undefined): ReturnType<typeof spawn> {
  const noop = (): void => {};
  child.on('error', noop);
  if (stdin !== undefined && child.stdin) { child.stdin.on('error', noop); child.stdin.end(stdin); }
  child.off('error', noop);
  return child;
}

const realSpawn: SpawnFn = ({ command, args, cwd, env, stdin }) => {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    // Prefer resolving an npm `.cmd` shim directly to `node <entry.js>` so `cmd.exe` is never
    // invoked. For any non-npm `.cmd`/`.bat` fallback, drive `cmd.exe /d /s /c` with outer
    // quoting and double-escaped metacharacters (CVE-2024-27980 / BatBadBut).
    const direct = resolveNpmCmdShim(command);
    if (direct) return feedStdin(spawn(direct.command, [...direct.args, ...args], { cwd, env }), stdin);
    // cmd.exe passes its stdin through, so the prompt reaches the CLI on this path too
    return feedStdin(spawn(process.env['ComSpec'] ?? 'cmd.exe', buildCmdExeArgs(command, args), {
      cwd, env, windowsVerbatimArguments: true,
    }), stdin);
  }
  // POSIX, or a Windows .exe — spawn directly; Node applies correct argument quoting.
  return feedStdin(spawn(command, args, { cwd, env }), stdin);
};

const openLog = (path: string): LogWriter => {
  const stream = createWriteStream(path, { flags: 'a' });
  // a session log that can't be written (disk full, path removed) must not crash the supervisor
  stream.on('error', (err) => console.error(`[dispatcher] log ${path}: ${err.message}`));
  return { write: (chunk) => void stream.write(chunk), end: () => stream.end() };
};

const writeMcp = (path: string, contents: string): void => {
  writeFileSync(path, contents, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { chmodSync(path, 0o600); } catch { /* best-effort */ }
  }
};
const removeFile = (path: string): void => rmSync(path, { force: true });

// -- transcript capture ------------------------------------------------------
// Claude writes each session's transcript to <config>/projects/<encoded-cwd>/<session-id>.jsonl.
const claudeConfigDir = process.env['CLAUDE_CONFIG_DIR']?.trim() || join(homedir(), '.claude');
const projectsDir = join(claudeConfigDir, 'projects');

/** Find the file `name` under `dir` (bounded depth) — the unique-uuid fallback when the
 *  encoded-cwd guess misses (drive-letter case, trailing dot, CLAUDE_CONFIG_DIR drift). */
function findFileRec(dir: string, name: string, depth: number): string | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) if (e.isFile() && e.name === name) return join(dir, e.name);
  if (depth <= 0) return null;
  for (const e of entries) {
    if (e.isDirectory()) {
      const hit = findFileRec(join(dir, e.name), name, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** Resolve a session's transcript path: the deterministic encoded-cwd guess, else a uuid glob. */
function findTranscript(cwd: string, sessionId: string): string | null {
  const guess = join(projectsDir, encodeProjectDir(resolve(cwd)), `${sessionId}.jsonl`);
  if (existsSync(guess)) return guess;
  return findFileRec(projectsDir, `${sessionId}.jsonl`, 5);
}

/** Read new transcript bytes from `offset` up to the last COMPLETE line (so a chunk never splits
 *  a JSONL line or a multibyte char — the next tail picks up the partial tail line). */
function tailFile(path: string, offset: number): { chunk: string; offset: number } | null {
  try {
    const size = statSync(path).size;
    if (size <= offset) return { chunk: '', offset };
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(size - offset);
      readSync(fd, buf, 0, size - offset, offset);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl === -1) return { chunk: '', offset }; // no complete line yet
      const slice = buf.subarray(0, lastNl + 1);
      return { chunk: slice.toString('utf8'), offset: offset + slice.length };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function readTranscript(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** PATH lookup for the claude shim via `where` (Windows) / `which` (POSIX). */
function lookupClaude(name: string): string | null {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(finder, [name], { encoding: 'utf8' });
    return pickFromWhich(process.platform, out);
  } catch (err) {
    if (HOST_SHORTAGE_CODES.has(errorCode(err) ?? '')) throw err;
    return null;
  }
}

const deps: DispatcherDeps = {
  core,
  spawn: realSpawn,
  resolveClaude: () => resolveClaudeCommand({ platform: process.platform, env: process.env, lookup: lookupClaude, fileExists: existsSync, readFile: (p) => readFileSync(p, 'utf8') }),
  resolveCodex: () => resolveCodexCommand({ platform: process.platform, env: process.env, lookup: lookupClaude, fileExists: existsSync }),
  resolveAgy: () => resolveAgyCommand({ platform: process.platform, env: process.env, lookup: lookupClaude, fileExists: existsSync }),
  agyRunner,
  mcp,
  openLog,
  writeMcp,
  removeFile,
  logDir,
  now: () => Date.now(),
  baseEnv: process.env,
  terminateProcessTree: killProcessTree,
  console,
  uuid: () => randomUUID(),
  findTranscript,
  tailFile,
  readFile: readTranscript,
};

deps.quota = new QuotaReader({
  core, host: resolveHost(), env: sanitizeWorkerBaseEnv(process.env, config.board),
  resolve: (engine) => {
    if (engine === 'codex') return deps.resolveCodex();
    const found = engine === 'antigravity' ? deps.resolveAgy!() : deps.resolveClaude();
    return typeof found === 'string' ? { command: found, args: [] } : found;
  },
  warn: (m) => console.warn(`[dispatcher] ${m}`),
});
const dispatcher = new Dispatcher(config, deps);

const wsDesc = config.workspaces
  ? `[${config.workspaces.join(', ')}]`
  : `all${config.excludeWorkspaces.length ? ` except [${config.excludeWorkspaces.join(', ')}]` : ''}`;
console.log(
  `[dispatcher] starting — ${config.board ? `board ${config.board.url}` : `db ${config.db}`}, workspaces ${wsDesc}, ` +
    `maxConcurrent ${config.maxConcurrent}, poll ${config.pollSeconds}s, permission ${config.permissionMode}${config.codexPermissionMode ? ` (codex ${config.codexPermissionMode})` : ''}` +
    `${config.antigravityPermissionMode ? ` (antigravity ${config.antigravityPermissionMode})` : ''}`,
);
console.log(`[dispatcher] mcp entry ${mcpEntry}; logs ${logDir}`);

dispatcher.start();

let stopping = false;
const shutdown = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  console.log(`[dispatcher] ${signal} received; stopping (in-flight sessions are killed)`);
  dispatcher.stop();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
installCrashGuard('dispatcher', () => dispatcher.stop());
