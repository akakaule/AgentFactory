#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { openCore, createHttpCore, resolveOriginUrl, resolveBoardToken, assertAbsoluteOverrides, NotFoundError, assertBoardCapabilities, buildMismatchNote, buildVersion, versionLabel, installCrashGuard } from '@agentfactory/core';
import { loadConfig, MissingConfigError, type WatcherConfig } from './config.js';
import { sanitizeTokenCommandEnv } from './credentials.js';
import { Watcher } from './watcher.js';
import { makeFetchJson } from './http.js';
import type { WatcherDeps, WatcherCore } from './types.js';

// All diagnostics go to stderr/stdout via console; this is a long-running supervisor.
const configPath = resolve(process.argv[2] ?? 'watcher.config.json');
let config: WatcherConfig;
try {
  config = loadConfig(configPath, (p) => readFileSync(p, 'utf8'));
} catch (err) {
  if (!(err instanceof MissingConfigError)) throw err;
  // One line that says what to do, not a stack trace: the file is local to the machine.
  console.error(`[watcher] ${err.message}`);
  process.exit(1);
}
console.log(`[watcher] AgentFactory ${versionLabel(buildVersion())}`);

// Backend branch (#46): a board URL + supervisor token over HTTP — or the local SQLite file
// as always. The config schema guarantees exactly one of the two is set.
let core: WatcherCore;
if (config.board) {
  const token = resolveBoardToken(config.board, process.env, 'watcher board token');
  assertAbsoluteOverrides(config.repoPathOverrides, 'watcher');
  const http = createHttpCore(config.board.url, token);
  // Fail fast at startup — the delivery ops and workspace-PAT read are supervisor-gated.
  try {
    const id = await http.whoami();
    if (!id.supervisor) {
      console.error(`[watcher] board token '${id.label}' lacks the supervisor capability (delivery ops need it) — mint with: npm run token -- --supervisor`);
      process.exit(1);
    }
    try { assertBoardCapabilities(id); } catch (err) {
      console.error(`[watcher] ${(err as Error).message}`);
      process.exit(1);
    }
    console.log(`[watcher] board ${config.board.url} as '${id.label}' (supervisor)`);
    const drift = buildMismatchNote(id.buildVersion);
    if (drift) console.warn(`[watcher] ${drift}`);
  } catch (err) {
    if (err instanceof NotFoundError) {
      console.error(`[watcher] board ${config.board.url} does not expose /api/agent/whoami — deploy a board build with #46`);
      process.exit(1);
    }
    throw err; // unreachable board / bad credentials — the raw error says which
  }
  core = http;
} else {
  // Absolutise the DB path (relative to the config file) — same convention as the dispatcher.
  // openCore also runs migrations — board mode must never touch schema (db branch only).
  config.db = resolve(dirname(configPath), config.db!);
  core = openCore(config.db);
}

const fetchJson = makeFetchJson();

const deps: WatcherDeps = {
  core,
  fetchJson,
  resolveOrigin: resolveOriginUrl,
  env: process.env,
  // github.tokenCommands: argv run directly (no shell, so nothing in it is interpreted), 20 s cap
  runCommand: (argv) => new Promise((done, fail) => {
    execFile(
      argv[0]!,
      argv.slice(1),
      { timeout: 20_000, windowsHide: true, maxBuffer: 64 * 1024, env: sanitizeTokenCommandEnv(process.env, config) },
      (err, stdout) => (err ? fail(err) : done(stdout)),
    );
  }),
  now: () => Date.now(),
  console,
};

const watcher = new Watcher(config, deps);

const ghToken = process.env[config.github.tokenEnv] ? 'set' : 'NOT SET';
const azdoPat = process.env[config.azdo.patEnv] ? 'set' : 'NOT SET';
const wsDesc = config.workspaces
  ? `[${config.workspaces.join(', ')}]`
  : `all${config.excludeWorkspaces.length ? ` except [${config.excludeWorkspaces.join(', ')}]` : ''}`;
console.log(
  `[watcher] starting — ${config.board ? `board ${config.board.url}` : `db ${config.db}`}, workspaces ${wsDesc}, ` +
    `poll ${config.pollSeconds}s, postMergeChecks ${config.postMergeChecks}, ` +
    `${config.github.tokenEnv} ${ghToken} (shared), ${config.azdo.patEnv} ${azdoPat} (shared)`,
);
console.log(
  `[watcher] credential precedence: a PAT set on the workspace in the board UI wins; else the ` +
    `per-workspace env var ${config.github.tokenEnv}_<WORKSPACE> / ${config.azdo.patEnv}_<WORKSPACE> ` +
    `(slug uppercased, non-alphanumerics → _); else the shared base var`,
);
const commandWorkspaces = Object.keys(config.github.tokenCommands);
if (commandWorkspaces.length > 0) {
  console.log(`[watcher] GitHub token commands for [${commandWorkspaces.join(', ')}] (after a board PAT, before the env vars; cached ${config.github.tokenCommandTtlSeconds}s)`);
}

watcher.start();

let stopping = false;
const shutdown = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  console.log(`[watcher] ${signal} received; stopping`);
  watcher.stop();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
installCrashGuard('watcher', () => watcher.stop());
