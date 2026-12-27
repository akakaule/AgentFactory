#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { buildVersion, versionLabel } from '@agentfactory/core';
import { runDoctor } from './commands/doctor.js';
import { runInit } from './commands/init.js';
import { runLogs, runRestart, runStart, runStatus, runStop, runUp } from './commands/lifecycle.js';
import { runInstall, runUninstall } from './windowsLogon.js';
import { paint } from './format.js';
import { findRepoRoot, parseAuthMode, parsePort } from './manifest.js';
import {
  LOG_TARGETS,
  SERVICE_NAMES,
  isServiceName,
  type AuthMode,
  type LogTarget,
  type ServiceName,
} from './types.js';

const HELP_TEXT = `
${paint('AgentFactory CLI (af)', 'bold')} — unified setup, diagnostics, and service runner

${paint('Usage:', 'bold')}
  npm run af -- <command> [options]
  af <command> [options]

${paint('Commands:', 'bold')}
  init                Guided first-time setup (agentfactory.json, supervisor configs, .env, optional token)
  doctor              Check Node, git, agent CLIs, build output, DB, port, configs, and credentials
  up                  Run board + enabled supervisors in the foreground (colour-tagged, Ctrl+C stops all)
  start               Start board + enabled supervisors under a detached background af up (logs in .agentfactory/logs/)
  stop [services...]  Stop all (or named) managed services and any background launcher
  restart [svcs...]   Restart services (use --build to rebuild dist/ first)
  status              Show launcher state, running state, PID, uptime, board /health, and supervisor heartbeats
  logs [service]      Show recent logs for a service or "launcher" (pass -f to follow live)
  install             Register AgentFactory to start at Windows logon (HKCU Run key)
  uninstall           Remove AgentFactory from Windows logon startup

${paint('Common Options:', 'bold')}
  --only <a,b>        Run only the listed services (${SERVICE_NAMES.join(', ')})
  --skip <a,b>        Exclude listed services
  --dev               Run the services via tsx + Vite dev server (the CLI itself runs from dist/)
  --build             Rebuild dist/ before starting/restarting
  --no-build          Fail instead of auto-building missing dist/
  --port <num>        Override web board port (default: 8787)
  --db <path>         Override SQLite database path (default: ./agentfactory.db)
  --auth <mode>       Override web auth mode: none | token
  --json              Machine-readable JSON output (doctor, status)
  -y, --yes           Non-interactive defaults (init)
  --force             Overwrite existing config files (init)
  -f, --follow        Follow log output live (logs)
  -n, --lines <num>   Number of log lines to display (logs, default: 50)
  -h, --help          Show this help
  -v, --version       Show the version of this AgentFactory build

${paint('Quickstart:', 'bold')}
  npm run init                 # scaffold configs interactively
  npm run doctor               # verify everything is ready
  npm start                    # run in foreground (one terminal)
  npm run af -- start          # run in background
  npm run status               # check services
  npm run logs -- -f           # follow live logs
  npm run stop                 # stop background services
`.trim();

function parseServiceList(raw: string | undefined): ServiceName[] | undefined {
  if (!raw?.trim()) return undefined;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const result: ServiceName[] = [];
  for (const part of parts) {
    if (!isServiceName(part)) {
      throw new Error(`Unknown service "${part}". Valid services: ${SERVICE_NAMES.join(', ')}`);
    }
    result.push(part);
  }
  return result;
}

function parsePositionalServices(positionals: string[]): ServiceName[] | undefined {
  if (positionals.length === 0) return undefined;
  const result: ServiceName[] = [];
  for (const raw of positionals) {
    for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!isServiceName(part)) {
        throw new Error(`Unknown service "${part}". Valid services: ${SERVICE_NAMES.join(', ')}`);
      }
      result.push(part);
    }
  }
  return result;
}

function parseLogTarget(raw: string | undefined): LogTarget | undefined {
  if (!raw?.trim()) return undefined;
  if ((LOG_TARGETS as readonly string[]).includes(raw)) {
    return raw as LogTarget;
  }
  throw new Error(`Unknown service "${raw}". Valid log targets: ${LOG_TARGETS.join(', ')}`);
}

/**
 * How `scripts/af.mjs` calls this CLI: the exported `runCli(argv)`, whose result is the exit code. The
 * script refuses a build that names another number. Raise it in both files, and only when that call
 * changes: a build with the same number is run as it is, however old.
 */
export const CLI_CALL = 1;

export async function runCli(argv: string[], rootDir: string = findRepoRoot()): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      yes: { type: 'boolean', short: 'y' },
      force: { type: 'boolean' },
      dev: { type: 'boolean' },
      'no-dev': { type: 'boolean' },
      build: { type: 'boolean' },
      'no-build': { type: 'boolean' },
      background: { type: 'boolean' },
      logon: { type: 'boolean' },
      json: { type: 'boolean' },
      follow: { type: 'boolean', short: 'f' },
      lines: { type: 'string', short: 'n' },
      only: { type: 'string' },
      skip: { type: 'string' },
      port: { type: 'string' },
      db: { type: 'string' },
      auth: { type: 'string' },
    },
  });

  const command = positionals[0];
  const rest = positionals.slice(1);

  if (values.version) {
    console.log(`AgentFactory ${versionLabel(buildVersion())}`);
    return 0;
  }

  if (values.help || !command || command === 'help') {
    console.log(HELP_TEXT);
    return 0;
  }

  const portStr = typeof values.port === 'string' ? values.port : undefined;
  const port = portStr !== undefined ? parsePort(portStr) : undefined;
  if (portStr !== undefined && port === undefined) {
    console.error(`Invalid --port value: "${portStr}" (expected integer 1–65535)`);
    return 1;
  }

  const authStr = typeof values.auth === 'string' ? values.auth : undefined;
  const authMode: AuthMode | undefined = authStr !== undefined ? parseAuthMode(authStr) : undefined;
  if (authStr !== undefined && authMode === undefined) {
    console.error(`Invalid --auth value: "${authStr}" (expected "none" or "token")`);
    return 1;
  }

  const db = typeof values.db === 'string' ? values.db : undefined;
  const onlyFlag = typeof values.only === 'string' ? parseServiceList(values.only) : undefined;
  const skipFlag = typeof values.skip === 'string' ? parseServiceList(values.skip) : undefined;
  const dev = values.dev ? true : values['no-dev'] ? false : undefined;
  const build = typeof values.build === 'boolean' ? values.build : undefined;
  const noBuild = typeof values['no-build'] === 'boolean' ? values['no-build'] : undefined;

  switch (command) {
    case 'init': {
      await runInit({
        rootDir,
        yes: Boolean(values.yes),
        force: Boolean(values.force),
        port,
        db,
        authMode,
        dev,
      });
      return 0;
    }

    case 'doctor': {
      const report = await runDoctor({
        rootDir,
        json: Boolean(values.json),
        only: onlyFlag ?? parsePositionalServices(rest),
        skip: skipFlag,
        port,
        db,
        authMode,
        dev,
      });
      return report.ok ? 0 : 1;
    }

    case 'up': {
      return runUp({
        rootDir,
        only: onlyFlag ?? parsePositionalServices(rest),
        skip: skipFlag,
        port,
        db,
        authMode,
        dev,
        build,
        noBuild,
        background: Boolean(values.background) || undefined,
      });
    }

    case 'start': {
      return runStart({
        rootDir,
        only: onlyFlag ?? parsePositionalServices(rest),
        skip: skipFlag,
        port,
        db,
        authMode,
        dev,
        build,
        noBuild,
        logon: Boolean(values.logon) || undefined,
      });
    }

    case 'stop': {
      return runStop({
        rootDir,
        services: onlyFlag ?? parsePositionalServices(rest),
      });
    }

    case 'restart': {
      return runRestart({
        rootDir,
        only: onlyFlag ?? parsePositionalServices(rest),
        skip: skipFlag,
        port,
        db,
        authMode,
        dev,
        build,
        noBuild,
      });
    }

    case 'status': {
      await runStatus({
        rootDir,
        json: Boolean(values.json),
      });
      return 0;
    }

    case 'logs': {
      const service = parseLogTarget(rest[0]);
      const linesRaw = typeof values.lines === 'string' ? Number(values.lines) : 50;
      const lines = Number.isInteger(linesRaw) && linesRaw >= 0 ? linesRaw : 50;
      return runLogs({
        rootDir,
        service,
        lines,
        follow: Boolean(values.follow),
      });
    }

    case 'install':
      return runInstall({ rootDir });

    case 'uninstall':
      return runUninstall({ rootDir });

    default:
      console.error(`Unknown command "${command}". Run "npm run af -- --help" to see available commands.`);
      return 1;
  }
}

// Direct CLI execution guard (skip when imported in tests)
const isDirectEntry =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('index.ts') ||
    process.argv[1].endsWith('index.js') ||
    process.argv[1].endsWith('/af') ||
    process.argv[1].endsWith('\\af') ||
    process.argv[1].endsWith('agentfactory'));

if (isDirectEntry) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err) => {
      console.error(paint(`Error: ${(err as Error).message}`, 'red'));
      process.exit(1);
    });
}
