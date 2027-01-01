import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { openCore } from '@agentfactory/core';
import { loadDotEnv } from '../env.js';
import { paint, statusBadge } from '../format.js';
import {
  DEFAULT_CONFIG_FILES,
  LEFT_OUT_SETUP,
  WATCHER_CONFIG_WAY_BACK,
  loadManifest,
  resolveRunPlan,
  unconfiguredSupervisors,
  watcherConfigLost,
  type ResolvedRunPlan,
} from '../manifest.js';
import {
  checkBuildState,
  closeCore,
  detectTools,
  isPortInUse,
  probeBoardHealth,
  type DetectedTools,
} from '../runtime.js';
import {
  SUPERVISOR_NAMES,
  type DoctorCheck,
  type ServiceSelectionOptions,
  type SupervisorName,
} from '../types.js';
import { inspectLogon, type RegExec } from '../windowsLogon.js';

export interface DoctorOptions extends ServiceSelectionOptions {
  rootDir: string;
  json?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  tools?: DetectedTools | undefined;
  nodeVersion?: string | undefined;
  probePort?: boolean | undefined;
  platform?: NodeJS.Platform | undefined;
  execReg?: RegExec | undefined;
  log?: (line: string) => void;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

function parseNodeMajor(version: string): number {
  const cleaned = version.startsWith('v') ? version.slice(1) : version;
  const major = Number(cleaned.split('.')[0]);
  return Number.isFinite(major) ? major : 0;
}

/**
 * Words a hint that sends to setup. Every such hint of one report goes through the same one, so
 * that the first of them can give the way back to a lost watcher config before its word of setup.
 * `always` is for the hint on the watcher's own file, which gives it wherever it stands.
 */
type SetupHint = (rest: string, always?: boolean) => string;

function validateSupervisorConfigFile(
  sup: SupervisorName,
  configPath: string,
  expectedDbPath: string,
  env: NodeJS.ProcessEnv,
  setupHint: SetupHint,
): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  if (!existsSync(configPath)) {
    checks.push({
      id: `config:${sup}`,
      label: `${sup} config`,
      status: 'fail',
      detail: `Missing config file: ${configPath}`,
      // the watcher's file is the one a pull or an older commit can take away; setup writes a
      // starter at the default file names and at no other path
      hint: setupHint(`"npm run init" for a starter at the default file name, or copy packages/${sup}/${sup}.config.example.json to that path`, sup === 'watcher'),
    });
    return checks;
  }

  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('config root must be a JSON object');
    }
    raw = parsed as Record<string, unknown>;
  } catch (err) {
    checks.push({
      id: `config:${sup}`,
      label: `${sup} config`,
      status: 'fail',
      detail: `Invalid JSON in ${configPath}: ${(err as Error).message}`,
    });
    return checks;
  }

  const hasDb = typeof raw['db'] === 'string' && raw['db'].trim().length > 0;
  const hasBoard = raw['board'] !== undefined && typeof raw['board'] === 'object' && raw['board'] !== null;

  if (hasDb === hasBoard) {
    checks.push({
      id: `config:${sup}`,
      label: `${sup} config`,
      status: 'fail',
      detail: `${configPath} must set exactly one of "db" or "board"`,
    });
    return checks;
  }

  if (hasDb) {
    const resolvedDb = resolve(dirname(configPath), raw['db'] as string);
    if (resolvedDb !== expectedDbPath) {
      checks.push({
        id: `config:${sup}`,
        label: `${sup} config`,
        status: 'warn',
        detail: `${configPath} points to ${resolvedDb}, while web board uses ${expectedDbPath}`,
        hint: 'Point web and supervisors at the same DB file so they share state.',
      });
    } else {
      checks.push({
        id: `config:${sup}`,
        label: `${sup} config`,
        status: 'ok',
        detail: `Valid db-mode config (${configPath})`,
      });
    }
  } else {
    const board = raw['board'] as Record<string, unknown>;
    const tokenInline = typeof board['token'] === 'string' && board['token'].trim().length > 0;
    const tokenEnv = typeof board['tokenEnv'] === 'string' ? board['tokenEnv'] : 'AGENTFACTORY_TOKEN';
    const hasToken = tokenInline || Boolean(env[tokenEnv]?.trim());
    const workerEnv = typeof board['workerTokenEnv'] === 'string' ? board['workerTokenEnv'] : null;
    const lacksWorkerToken = sup === 'dispatcher' && !((typeof board['workerToken'] === 'string' && board['workerToken'].trim().length > 0) || Boolean(workerEnv && env[workerEnv]?.trim()));
    if (!hasToken) {
      checks.push({
        id: `config:${sup}`,
        label: `${sup} config`,
        status: 'fail',
        detail: `Board-mode config requires token env ${tokenEnv} (not set)`,
        hint: `Set ${tokenEnv} in .env or your shell, or mint one via "npm run token -- --service${sup === 'dispatcher' || sup === 'watcher' || sup === 'reviewer' ? ' --supervisor' : ''}".`,
      });
    } else if (!lacksWorkerToken) {
      checks.push({
        id: `config:${sup}`,
        label: `${sup} config`,
        status: 'ok',
        detail: `Valid board-mode config (${String(board['url'] ?? 'url unset')})`,
      });
    }
    if (lacksWorkerToken) {
      checks.push({
        id: 'config:dispatcher:worker-token',
        label: 'dispatcher worker token',
        status: 'fail',
        detail: workerEnv ? `Board-mode config requires worker token env ${workerEnv} (not set)` : 'Board-mode config requires board.workerToken or board.workerTokenEnv',
        hint: 'Mint a plain service token via "npm run token -- --label worker --service". The dispatcher does not start without one.',
      });
    }
  }

  // Supervisor-specific credential / provider checks
  if (sup === 'watcher') {
    const ghCfg = (raw['github'] as Record<string, unknown> | undefined) ?? {};
    const azCfg = (raw['azdo'] as Record<string, unknown> | undefined) ?? {};
    const ghEnv = typeof ghCfg['tokenEnv'] === 'string' ? ghCfg['tokenEnv'] : 'GITHUB_TOKEN';
    const azEnv = typeof azCfg['patEnv'] === 'string' ? azCfg['patEnv'] : 'AZDO_PAT';
    const hasGh = Boolean(env[ghEnv]?.trim());
    const hasAz = Boolean(env[azEnv]?.trim());
    if (!hasGh && !hasAz) {
      checks.push({
        id: 'creds:watcher',
        label: 'watcher credentials',
        status: 'warn',
        detail: `Neither ${ghEnv} nor ${azEnv} is set in env`,
        hint: 'Set them in .env if you are not using per-workspace PATs stored in the board UI.',
      });
    } else {
      const setList = [hasGh ? ghEnv : null, hasAz ? azEnv : null].filter(Boolean).join(', ');
      checks.push({
        id: 'creds:watcher',
        label: 'watcher credentials',
        status: 'ok',
        detail: `Configured via ${setList}`,
      });
    }
  }

  if (sup === 'intake') {
    const provider = raw['provider'] as Record<string, unknown> | undefined;
    if (!provider || typeof provider['name'] !== 'string') {
      checks.push({
        id: 'creds:intake',
        label: 'intake provider',
        status: 'fail',
        detail: `${configPath} is missing "provider.name" ("fixture" or "jev")`,
      });
    } else if (provider['name'] === 'jev') {
      const keyEnv = typeof provider['apiKeyEnv'] === 'string' ? provider['apiKeyEnv'] : 'TYPESAFE_API_KEY';
      if (!env[keyEnv]?.trim()) {
        checks.push({
          id: 'creds:intake',
          label: 'intake provider',
          status: 'fail',
          detail: `Intake provider "jev" requires env var ${keyEnv}`,
          hint: `Export ${keyEnv} or add it to .env, or switch provider.name to "fixture".`,
        });
      } else {
        checks.push({
          id: 'creds:intake',
          label: 'intake provider',
          status: 'ok',
          detail: `Provider "jev" (${keyEnv} set)`,
        });
      }
    } else {
      checks.push({
        id: 'creds:intake',
        label: 'intake provider',
        status: 'ok',
        detail: `Provider "${provider['name']}"`,
      });
    }
  }

  return checks;
}

export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const loadedEnv = loadDotEnv(opts.rootDir, opts.env ?? process.env);
  const env = loadedEnv.merged;

  // 1. Node.js version
  const nodeVersion = opts.nodeVersion ?? process.version;
  const nodeMajor = parseNodeMajor(nodeVersion);
  checks.push(
    nodeMajor >= 26
      ? { id: 'node', label: 'Node.js', status: 'ok', detail: `${nodeVersion} (>= 26 required)` }
      : {
          id: 'node',
          label: 'Node.js',
          status: 'fail',
          detail: `${nodeVersion} detected; Node >= 26 is required for built-in node:sqlite`,
          hint: 'Install Node 26+ (see .nvmrc).',
        },
  );

  // 2. Dependencies installed
  const hasNodeModules = existsSync(join(opts.rootDir, 'node_modules'));
  checks.push(
    hasNodeModules
      ? { id: 'deps', label: 'Dependencies', status: 'ok', detail: 'node_modules present' }
      : {
          id: 'deps',
          label: 'Dependencies',
          status: 'fail',
          detail: 'node_modules not found',
          hint: 'Run "npm install" at the repo root.',
        },
  );

  // 3. Manifest & .env
  let manifestLoaded;
  let plan: ResolvedRunPlan;
  // Where the watcher of this stack has no config file, the first hint of the report that sends to
  // setup gives the way back to its settings before it, whichever check that hint belongs to.
  let lostWatcher = false;
  let wayBackGiven = false;
  const setupHint: SetupHint = (rest, always = false) => {
    if (!lostWatcher || (wayBackGiven && !always)) return `Run ${rest}`;
    wayBackGiven = true;
    return `${WATCHER_CONFIG_WAY_BACK} Otherwise run ${rest}`;
  };
  try {
    manifestLoaded = loadManifest(opts.rootDir, env);
    plan = resolveRunPlan(opts.rootDir, manifestLoaded.manifest, opts);
    lostWatcher = watcherConfigLost(manifestLoaded, plan);
    // Supervisors a start leaves out for want of a config file. Listed ahead of the other checks
    // that send to setup.
    const leftOut = unconfiguredSupervisors(manifestLoaded, opts);
    if (leftOut.length > 0) {
      checks.push({
        id: 'left-out',
        label: 'Left out',
        status: 'warn',
        detail: `A start leaves out ${leftOut.join(', ')}: no config file, and agentfactory.json does not name ${leftOut.length === 1 ? 'it' : 'them'}`,
        hint: setupHint(LEFT_OUT_SETUP),
      });
    }
    checks.push(
      manifestLoaded.exists
        ? { id: 'manifest', label: 'Stack config', status: 'ok', detail: `Loaded ${manifestLoaded.path}` }
        : {
            id: 'manifest',
            label: 'Stack config',
            status: 'ok',
            detail: 'No agentfactory.json (auto-discovering services from *.config.json)',
            hint: setupHint('"npm run init" to create a persistent agentfactory.json and starter configs.'),
          },
    );
  } catch (err) {
    checks.push({
      id: 'manifest',
      label: 'Stack config',
      status: 'fail',
      detail: `Failed to parse agentfactory.json: ${(err as Error).message}`,
      // setup reads the same file first and stops on it the same way, so it is no way out here
      hint: 'Fix agentfactory.json by hand: setup cannot read it either.',
    });
    return emitReport(checks, opts);
  }

  checks.push(
    loadedEnv.exists
      ? {
          id: 'dotenv',
          label: 'Environment (.env)',
          status: 'ok',
          detail: `Loaded ${Object.keys(loadedEnv.values).length} variable(s) from .env`,
        }
      : {
          id: 'dotenv',
          label: 'Environment (.env)',
          status: 'ok',
          detail: 'No .env file (using shell environment and defaults)',
        },
  );

  // 4. Tools (git + agent CLIs)
  const tools = opts.tools ?? detectTools(env);
  checks.push(
    tools.git
      ? { id: 'git', label: 'Git CLI', status: 'ok', detail: tools.git }
      : {
          id: 'git',
          label: 'Git CLI',
          status: 'fail',
          detail: 'git not found on PATH',
          hint: 'Install Git and ensure it is on PATH.',
        },
  );

  const foundAgents = [
    tools.claude ? `claude (${tools.claude})` : null,
    tools.codex ? `codex (${tools.codex})` : null,
    tools.agy ? `agy (${tools.agy})` : null,
  ].filter((x): x is string => x !== null);

  const needsAgentCli = plan.services.includes('dispatcher') || plan.services.includes('reviewer');
  if (foundAgents.length > 0) {
    checks.push({
      id: 'agents',
      label: 'Agent CLIs',
      status: 'ok',
      detail: foundAgents.join(', '),
    });
  } else if (needsAgentCli) {
    checks.push({
      id: 'agents',
      label: 'Agent CLIs',
      status: 'warn',
      detail: 'No agent CLI (claude, codex, agy) found on PATH, but dispatcher/reviewer is enabled',
      hint: 'Install Claude Code, Codex, or Antigravity (agy), or disable dispatcher/reviewer.',
    });
  } else {
    checks.push({
      id: 'agents',
      label: 'Agent CLIs',
      status: 'ok',
      detail: 'None detected (not required for selected services)',
    });
  }

  // 5. Build artifacts check
  if (!plan.dev) {
    const build = checkBuildState(opts.rootDir, plan.services);
    if (!build.ready) {
      checks.push({
        id: 'build',
        label: 'Build output',
        status: 'warn',
        detail: `Missing dist/ for: ${build.missing.join(', ')}`,
        hint: 'Run "npm run build" (or "npm start", which builds automatically).',
      });
    } else if (build.stale) {
      checks.push({
        id: 'build',
        label: 'Build output',
        status: 'warn',
        detail: `Build output is older than source in: ${build.stalePackages.join(', ')}`,
        hint: 'Run "npm run build" or "npm run af -- restart --build".',
      });
    } else {
      checks.push({
        id: 'build',
        label: 'Build output',
        status: 'ok',
        detail: `Compiled dist/ ready for [${plan.services.join(', ')}]`,
      });
    }
  } else {
    checks.push({
      id: 'build',
      label: 'Build output',
      status: 'ok',
      detail: 'Dev mode enabled (running via tsx)',
    });
  }

  // 6. Database check
  const dbDir = dirname(plan.dbPath);
  if (!existsSync(dbDir)) {
    checks.push({
      id: 'database',
      label: 'Database',
      status: 'warn',
      detail: `Directory ${dbDir} does not exist yet (will be created on first start)`,
    });
  } else if (existsSync(plan.dbPath)) {
    try {
      accessSync(plan.dbPath, constants.R_OK | constants.W_OK);
      const core = openCore(plan.dbPath);
      let workspaces: number;
      try {
        workspaces = core.listWorkspaces().length;
      } finally {
        closeCore(core);
      }
      checks.push({
        id: 'database',
        label: 'Database',
        status: 'ok',
        detail: `${plan.dbPath} (${workspaces} workspace${workspaces === 1 ? '' : 's'})`,
      });
    } catch (err) {
      checks.push({
        id: 'database',
        label: 'Database',
        status: 'fail',
        detail: `Cannot open database ${plan.dbPath}: ${(err as Error).message}`,
      });
    }
  } else {
    try {
      accessSync(dbDir, constants.W_OK);
      checks.push({
        id: 'database',
        label: 'Database',
        status: 'ok',
        detail: `${plan.dbPath} (will be initialized on first start)`,
      });
    } catch (err) {
      checks.push({
        id: 'database',
        label: 'Database',
        status: 'fail',
        detail: `Database directory ${dbDir} is not writable: ${(err as Error).message}`,
      });
    }
  }

  // 7. Web port / health check
  if (plan.services.includes('web') && opts.probePort !== false) {
    const inUse = await isPortInUse(plan.port);
    if (!inUse) {
      checks.push({
        id: 'port',
        label: `Web port :${plan.port}`,
        status: 'ok',
        detail: `Port ${plan.port} is available (auth: ${plan.authMode})`,
      });
    } else {
      const health = await probeBoardHealth(plan.port);
      if (health.ok) {
        checks.push({
          id: 'port',
          label: `Web port :${plan.port}`,
          status: 'ok',
          detail: `AgentFactory board already running and healthy on http://localhost:${plan.port}`,
        });
      } else {
        checks.push({
          id: 'port',
          label: `Web port :${plan.port}`,
          status: 'fail',
          detail: `Port ${plan.port} is occupied by another process (${health.error ?? 'non-AgentFactory listener'})`,
          hint: `Stop the process on port ${plan.port} or pass "--port <other>" / set PORT in .env.`,
        });
      }
    }
  }

  // 8. Enabled supervisor config validation
  for (const sup of SUPERVISOR_NAMES) {
    if (!plan.services.includes(sup)) continue;
    const cfgPath = plan.configPaths[sup] ?? resolve(opts.rootDir, DEFAULT_CONFIG_FILES[sup]);
    checks.push(...validateSupervisorConfigFile(sup, cfgPath, plan.dbPath, env, setupHint));
  }

  if ((opts.platform ?? process.platform) === 'win32') checks.push(inspectLogon({ rootDir: opts.rootDir, execReg: opts.execReg }));

  return emitReport(checks, opts);
}

function emitReport(checks: DoctorCheck[], opts: DoctorOptions): DoctorReport {
  const ok = checks.every((c) => c.status !== 'fail');
  const log = opts.log ?? console.log;

  if (opts.json) {
    log(JSON.stringify({ ok, checks }, null, 2));
    return { ok, checks };
  }

  log(paint('\nAgentFactory Doctor\n', 'bold'));
  for (const check of checks) {
    log(`  [${statusBadge(check.status)}] ${paint(check.label.padEnd(20, ' '), 'bold')} ${check.detail}`);
    if (check.hint) {
      log(`         ${paint('→ ' + check.hint, 'dim')}`);
    }
  }

  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  log('');
  if (fails > 0) {
    log(paint(`${fails} check(s) failed, ${warns} warning(s).`, 'red'));
  } else if (warns > 0) {
    log(paint(`Ready with ${warns} warning(s).`, 'yellow'));
  } else {
    log(paint('All checks passed. Ready to run!', 'green'));
  }
  log('');

  return { ok, checks };
}
