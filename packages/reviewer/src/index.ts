#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { openCore, createHttpCore, branchDiff, fetchRemoteRef, revisionDiff, resolveBoardToken, assertAbsoluteOverrides, NotFoundError, assertBoardCapabilities } from '@agentfactory/core';
import { installCrashGuard } from './crashGuard.js';
import { loadConfig } from './config.js';
import { Reviewer } from './reviewer.js';
import { resolveEngineCommand, pickFromWhich } from './engine.js';
import { terminateProcessTree } from './processTree.js';
import type { ReviewerDeps, LogWriter, SpawnFn } from './types.js';

// All diagnostics go to stderr/stdout via console; this is a long-running supervisor.
const configPath = resolve(process.argv[2] ?? 'reviewer.config.json');
const config = loadConfig(configPath, (p) => readFileSync(p, 'utf8'));

// Backend branch (#46): a board URL + plain service token over HTTP — or the local SQLite
// file as always. The config schema guarantees exactly one of the two is set.
let core: import('./types.js').ReviewerCore;
if (config.board) {
  const token = resolveBoardToken(config.board, process.env, 'reviewer board token');
  assertAbsoluteOverrides(config.repoPathOverrides, 'reviewer');
  const http = createHttpCore(config.board.url, token);
  try {
    const id = await http.whoami();
    // A plain service token is all the reviewer needs; flag an over-privileged credential
    // (supervisor can release claims / drive delivery) but keep running.
    if (id.supervisor) console.warn(`[reviewer] board token '${id.label}' has the supervisor capability it does not need — prefer a plain service token`);
    try { assertBoardCapabilities(id); } catch (err) {
      console.error(`[reviewer] ${(err as Error).message}`);
      process.exit(1);
    }
    console.log(`[reviewer] board ${config.board.url} as '${id.label}'`);
  } catch (err) {
    if (err instanceof NotFoundError) {
      console.error(`[reviewer] board ${config.board.url} does not expose /api/agent/whoami — deploy a board build with #46`);
      process.exit(1);
    }
    throw err; // unreachable board / bad credentials — the raw error says which
  }
  core = http;
} else {
  // Absolutise the DB path (relative to the config file) so the reviewer's poller opens the
  // SAME DB the dispatcher and web server use. openCore also runs migrations — board mode
  // must never touch schema, which is why it lives on this branch only.
  config.db = resolve(dirname(configPath), config.db!);
  core = openCore(config.db);
}

const logDir = resolve(dirname(configPath), 'logs');
mkdirSync(logDir, { recursive: true });

/**
 * Quote one argv token for a `cmd.exe /c "<line>"` invocation (cross-spawn style). Only
 * tokens with whitespace or a quote need wrapping; backslashes preceding a quote (and at
 * the end) are doubled per the Windows CommandLineToArgvW rules.
 */
function winQuote(s: string): string {
  if (s === '') return '""';
  if (!/[ \t"]/.test(s)) return s;
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

const realSpawn: SpawnFn = ({ command, args, cwd, env, stdin }) => {
  const child =
    process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
      ? // Modern Node refuses to spawn a .cmd/.bat without a shell (CVE-2024-27980), and
        // shell:true does not quote args. Drive cmd.exe ourselves with a hand-quoted line.
        // The argv here is only flags + file paths (the prompt rides stdin), so it survives.
        spawn(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', [command, ...args].map(winQuote).join(' ')], {
          cwd,
          env,
          windowsVerbatimArguments: true,
        })
      : // POSIX, or a Windows .exe — spawn directly; Node applies correct argument quoting.
        spawn(command, args, { cwd, env });
  // The review prompt is fed on STDIN (diffs exceed command-line limits); end() sends EOF
  // so codex's `-` / claude's `-p` know the prompt is complete.
  if (stdin !== undefined) {
    // an engine that exits before reading its prompt raises EPIPE here; its exit is handled elsewhere,
    // and an unhandled stream error would crash the reviewer
    child.stdin?.on('error', () => { /* exit/error handles an engine closing stdin early */ });
    child.stdin?.write(stdin);
    child.stdin?.end();
  }
  return child;
};

const openLog = (path: string): LogWriter => {
  const stream = createWriteStream(path, { flags: 'a' });
  // a session log that can't be written (disk full, path removed) must not crash the supervisor
  stream.on('error', (err) => console.error(`[reviewer] log ${path}: ${err.message}`));
  return { write: (chunk) => void stream.write(chunk), end: () => stream.end() };
};

const readOutput = (path: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return ''; // codex never wrote the file (crash / empty review) — treated as no verdict
  }
};

const clearOutput = (path: string): void => rmSync(path, { force: true });

/** PATH lookup for an engine shim via `where` (Windows) / `which` (POSIX). */
function lookupEngine(name: string): string | null {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  try {
    return pickFromWhich(process.platform, execFileSync(finder, [name], { encoding: 'utf8' }));
  } catch {
    return null;
  }
}

const deps: ReviewerDeps = {
  core,
  spawn: realSpawn,
  resolveEngine: (engine) => resolveEngineCommand(engine, { platform: process.platform, env: process.env, lookup: lookupEngine, fileExists: existsSync }),
  // core's Antigravity ACP runner (exported subpath); agy reviews run under it
  agyRunner: { command: process.execPath, args: [createRequire(import.meta.url).resolve('@agentfactory/core/antigravity-runner')] },
  writeFile: (path, contents) => writeFileSync(path, contents),
  computeDiff: (repoPath, branch) => branchDiff(repoPath, branch),
  fetchRef: async (repoPath, ref, workspace) => {
    let auth = null;
    if (workspace && core.resolveGitAuth) {
      try { auth = await core.resolveGitAuth(workspace); } catch { /* fall back to ambient git credentials */ }
    }
    await fetchRemoteRef(repoPath, ref, { auth });
  },
  revisionDiff: (repoPath, baseSha, headSha) => revisionDiff(repoPath, baseSha, headSha),
  openLog,
  readOutput,
  clearOutput,
  terminateProcessTree,
  logDir,
  now: () => Date.now(),
  baseEnv: process.env,
  console,
};

const reviewer = new Reviewer(config, deps);

const wsDesc = config.workspaces
  ? `[${config.workspaces.join(', ')}]`
  : `all${config.excludeWorkspaces.length ? ` except [${config.excludeWorkspaces.join(', ')}]` : ''}`;
console.log(
  `[reviewer] starting — ${config.board ? `board ${config.board.url}` : `db ${config.db}`}, workspaces ${wsDesc}, ` +
    `reviews ${config.reviewers ? config.reviewers.map((p) => `${p.engine}/${p.model ?? 'default'}${p.reasoningEffort ? ` (${p.reasoningEffort})` : ''}`).join(' + ') : `${config.engine}${config.model ? ` (${config.model})` : ''}`}, ` +
    `viz ${config.visualization.enabled ? (config.visualization.engine ?? config.engine) : 'off'}, ` +
    `consensus ${config.consensus?.enabled ? `on (${config.consensus.totalMinutes}m total)` : 'off'}, ` +
    `maxConcurrent ${config.maxConcurrent}, poll ${config.pollSeconds}s`,
);
console.log(`[reviewer] logs ${logDir}`);

reviewer.start();

let stopping = false;
const shutdown = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  console.log(`[reviewer] ${signal} received; stopping (in-flight reviews are killed)`);
  reviewer.stop();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
installCrashGuard('reviewer', () => reviewer.stop());
