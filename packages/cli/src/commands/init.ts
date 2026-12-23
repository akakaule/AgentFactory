import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { openCore } from '@agentfactory/core';
import { loadDotEnv, renderEnvTemplate } from '../env.js';
import { paint } from '../format.js';
import { DEFAULT_CONFIG_FILES, loadManifest, resolveRunPlan, saveManifest } from '../manifest.js';
import { closeCore, detectTools, type DetectedTools } from '../runtime.js';
import type { AgentFactoryManifest, AuthMode, SupervisorName } from '../types.js';

export interface InitOptions {
  rootDir: string;
  yes?: boolean | undefined;
  force?: boolean | undefined;
  port?: number | undefined;
  db?: string | undefined;
  authMode?: AuthMode | undefined;
  dev?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  tools?: DetectedTools | undefined;
  prompter?: InitPrompter | undefined;
  log?: (line: string) => void;
}

export interface InitPrompter {
  ask(question: string, defaultValue: string): Promise<string>;
  confirm(question: string, defaultValue: boolean): Promise<boolean>;
  close(): void;
}

export interface InitResult {
  manifestPath: string;
  createdFiles: string[];
  skippedFiles: string[];
  mintedToken?: string | undefined;
}

function createReadlinePrompter(): InitPrompter {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return {
    async ask(question: string, defaultValue: string): Promise<string> {
      const suffix = defaultValue ? ` [${defaultValue}]` : '';
      const answer = (await rl.question(`${question}${suffix}: `)).trim();
      return answer || defaultValue;
    },
    async confirm(question: string, defaultValue: boolean): Promise<boolean> {
      const hint = defaultValue ? 'Y/n' : 'y/N';
      const answer = (await rl.question(`${question} [${hint}]: `)).trim().toLowerCase();
      if (!answer) return defaultValue;
      return answer === 'y' || answer === 'yes';
    },
    close(): void {
      rl.close();
    },
  };
}

export function buildDispatcherConfig(db: string, tools: DetectedTools): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    db,
    maxConcurrent: 1,
    pollSeconds: 15,
    permissionMode: 'acceptEdits',
    maxSessionMinutes: 60,
    sessionIdleMinutes: 15,
    maxAttempts: 2,
  };
  if (!tools.claude) {
    if (tools.codex) {
      cfg['stageEngines'] = { description: 'codex', implementation: 'codex' };
    } else if (tools.agy) {
      cfg['stageEngines'] = { description: 'antigravity', implementation: 'antigravity' };
    }
  }
  return cfg;
}

export function buildReviewerConfig(db: string, tools: DetectedTools): Record<string, unknown> {
  const engine = tools.codex ? 'codex' : tools.claude ? 'claude' : tools.agy ? 'antigravity' : 'codex';
  return {
    db,
    engine,
    pollSeconds: 60,
    maxConcurrent: 1,
    reviewMinutes: 20,
    maxDiffChars: 120000,
    maxAttempts: 2,
    visualization: { enabled: true },
  };
}

export function buildWatcherConfig(db: string): Record<string, unknown> {
  return {
    db,
    pollSeconds: 60,
    postMergeChecks: false,
  };
}

export function buildIntakeConfig(db: string): Record<string, unknown> {
  return {
    db,
    pollSeconds: 30,
    provider: {
      name: 'fixture',
    },
  };
}

function writeJsonIfNeeded(
  filePath: string,
  data: Record<string, unknown>,
  force: boolean,
  created: string[],
  skipped: string[],
): void {
  if (existsSync(filePath) && !force) {
    skipped.push(filePath);
    return;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  created.push(filePath);
}

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const log = opts.log ?? console.log;
  const env = opts.env ?? process.env;
  const tools = opts.tools ?? detectTools(env);
  const loaded = loadManifest(opts.rootDir, env);
  const existing = loaded.manifest;
  const nonInteractive = Boolean(opts.yes) || (!opts.prompter && !process.stdin.isTTY);
  const prompter = nonInteractive ? null : (opts.prompter ?? createReadlinePrompter());

  const createdFiles: string[] = [];
  const skippedFiles: string[] = [];

  try {
    log(paint('\nAgentFactory Setup\n', 'bold'));

    const detectedList = [
      tools.claude ? 'claude' : null,
      tools.codex ? 'codex' : null,
      tools.agy ? 'agy' : null,
    ].filter((x): x is string => x !== null);

    log(
      detectedList.length > 0
        ? `Detected agent CLIs: ${paint(detectedList.join(', '), 'green')}`
        : paint('No agent CLIs (claude, codex, agy) detected on PATH yet — you can still run the board and add CLIs later.', 'yellow'),
    );

    let db = opts.db ?? existing.db;
    let port = opts.port ?? existing.port;
    let authMode: AuthMode = opts.authMode ?? existing.authMode;
    let dev = opts.dev ?? existing.dev;

    const hasAnyAgentCli = detectedList.length > 0;
    // What a stack that is set up runs stands: setup turns on no worker or review sessions it did
    // not run. Only a first setup starts them because an agent CLI is found.
    const firstSetup = !loaded.exists;
    let enableDispatcher = existing.services.dispatcher.enabled || (firstSetup && hasAnyAgentCli);
    let enableReviewer = existing.services.reviewer.enabled || (firstSetup && hasAnyAgentCli);
    // A first setup runs the watcher: the default flow ends with it opening and merging the pull
    // request. So does a stack whose agentfactory.json does not name the watcher: it ran one for as
    // long as watcher.config.json was found. What agentfactory.json says about the watcher stands.
    let enableWatcher = existing.services.watcher.enabled || loaded.discovered.includes('watcher');
    let enableIntake = existing.services.intake.enabled;
    let createEnvFile = !existsSync(join(opts.rootDir, '.env'));
    let mintToken = false;
    let tokenEmail = '';
    let tokenName = '';

    if (prompter) {
      db = await prompter.ask('SQLite database path', db);
      while (true) {
        const rawPort = await prompter.ask('Web board port', String(port));
        const parsed = Number(rawPort);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
          port = parsed;
          break;
        }
        log(paint('Please enter a valid port between 1 and 65535.', 'yellow'));
      }

      const useTokenAuth = await prompter.confirm(
        'Enable token authentication on the web board (recommended for remote/phone access)?',
        authMode === 'token',
      );
      authMode = useTokenAuth ? 'token' : 'none';

      log('\nSelect which supervisors to run alongside the web board:');
      enableDispatcher = await prompter.confirm('  Enable dispatcher (headless worker sessions)?', enableDispatcher);
      enableReviewer = await prompter.confirm('  Enable reviewer (automated AI first-pass review)?', enableReviewer);
      enableWatcher = await prompter.confirm('  Enable watcher (PR open/merge, CI tracking, ADO import)?', enableWatcher);
      enableIntake = await prompter.confirm('  Enable intake (Task Intelligence scoring)?', enableIntake);

      if (!existsSync(join(opts.rootDir, '.env')) || opts.force) {
        createEnvFile = await prompter.confirm('Write starter .env file for local environment variables?', true);
      }

      if (authMode === 'token') {
        mintToken = await prompter.confirm('Mint a human board login token now?', true);
        if (mintToken) {
          tokenEmail = await prompter.ask('Your email for token attribution (optional)', '');
          if (tokenEmail) {
            tokenName = await prompter.ask('Display name', tokenEmail.split('@')[0] ?? tokenEmail);
          }
        }
      }
    }

    const manifest: AgentFactoryManifest = {
      version: 1,
      db,
      port,
      authMode,
      dev,
      // The board stays as the stack has it, and so does each config path: a machine may keep a
      // config outside the checkout, and a starter written at the default path would take its place.
      services: {
        web: { enabled: existing.services.web.enabled },
        dispatcher: { enabled: enableDispatcher, config: existing.services.dispatcher.config ?? DEFAULT_CONFIG_FILES.dispatcher },
        reviewer: { enabled: enableReviewer, config: existing.services.reviewer.config ?? DEFAULT_CONFIG_FILES.reviewer },
        watcher: { enabled: enableWatcher, config: existing.services.watcher.config ?? DEFAULT_CONFIG_FILES.watcher },
        intake: { enabled: enableIntake, config: existing.services.intake.config ?? DEFAULT_CONFIG_FILES.intake },
      },
    };

    const manifestPath = saveManifest(opts.rootDir, manifest);
    createdFiles.push(manifestPath);

    const force = Boolean(opts.force);
    const configGenerators: Record<SupervisorName, (configDb: string) => Record<string, unknown>> = {
      dispatcher: (configDb) => buildDispatcherConfig(configDb, tools),
      reviewer: (configDb) => buildReviewerConfig(configDb, tools),
      watcher: (configDb) => buildWatcherConfig(configDb),
      intake: (configDb) => buildIntakeConfig(configDb),
    };
    // Setup writes a supervisor's default file name in the checkout, for the one supervisor that
    // uses it, and no other file. A config that the stack keeps at a path of its own is the
    // machine's, and so is a file that two supervisors that are on both read: a starter fits one
    // supervisor only. No starter goes to either, with --force or without.
    const enabledSups = (['dispatcher', 'reviewer', 'watcher', 'intake'] as const).filter((sup) => manifest.services[sup].enabled);
    const configFileOf = (sup: SupervisorName): string => resolve(opts.rootDir, manifest.services[sup].config ?? DEFAULT_CONFIG_FILES[sup]);
    const starters: SupervisorName[] = [];
    const leftAlone: Array<{ sup: SupervisorName; path: string; found: boolean; sharedWith: SupervisorName[] }> = [];
    for (const sup of enabledSups) {
      const cfgFile = configFileOf(sup);
      // compared without case: taking two names for one file leaves a starter unwritten, never the other way
      const sharedWith = enabledSups.filter((other) => other !== sup && configFileOf(other).toLowerCase() === cfgFile.toLowerCase());
      if (cfgFile !== resolve(opts.rootDir, DEFAULT_CONFIG_FILES[sup]) || sharedWith.length > 0) {
        leftAlone.push({ sup, path: cfgFile, found: existsSync(cfgFile), sharedWith });
        continue;
      }
      const writtenBefore = createdFiles.length;
      writeJsonIfNeeded(cfgFile, configGenerators[sup](db), force, createdFiles, skippedFiles);
      if (createdFiles.length > writtenBefore) starters.push(sup);
    }
    const wroteStarter = starters.length > 0;

    // Said as soon as the starter is on disk, not at the end: if a later step fails, the next run
    // keeps the file and has no reason to say it. A machine that lost its watcher config is sent
    // here, and the starter is not what it ran on.
    if (starters.includes('watcher')) {
      log('');
      log(paint('The watcher config is a starter: it serves every workspace. Narrow it with "workspaces" or "excludeWorkspaces".', 'yellow'));
      log(
        paint(
          'If a pull or a switch to an older commit took away the watcher config this machine ran on, docs/versioning.md ("Local config files") says how to bring its settings back.',
          'yellow',
        ),
      );
    }

    if (createEnvFile) {
      const envPath = join(opts.rootDir, '.env');
      if (!existsSync(envPath) || force) {
        writeFileSync(envPath, renderEnvTemplate({ port, db, authMode }), { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') {
          try {
            chmodSync(envPath, 0o600);
          } catch {
            // best-effort
          }
        }
        createdFiles.push(envPath);
      } else {
        skippedFiles.push(envPath);
      }
    }

    let mintedToken: string | undefined;
    if (mintToken) {
      const absDb = resolve(opts.rootDir, db);
      mkdirSync(dirname(absDb), { recursive: true });
      const core = openCore(absDb);
      try {
        let userId: number | null = null;
        if (tokenEmail) {
          const user = core.createUser({ email: tokenEmail, displayName: tokenName || tokenEmail });
          userId = user.id;
        }
        const minted = core.createApiToken({ label: 'initial human token', userId, isService: false, isSupervisor: false });
        mintedToken = minted.token;
      } finally {
        closeCore(core);
      }
    }

    log('');
    if (createdFiles.length > 0) {
      log(paint('Written:', 'green'));
      for (const f of createdFiles) log(`  + ${f}`);
    }
    if (skippedFiles.length > 0) {
      log(paint('Kept existing (pass --force to overwrite):', 'dim'));
      for (const f of skippedFiles) log(`  · ${f}`);
    }

    if (leftAlone.length > 0) {
      log(paint('Left alone (a config path of this machine\'s own, or a file two supervisors use; setup writes neither):', 'dim'));
      for (const own of leftAlone) {
        log(`  · ${own.sup}: ${own.path}${own.sharedWith.length > 0 ? ` (shared with ${own.sharedWith.join(', ')})` : ''}`);
        // The example has a relative "db", and a supervisor reads that from the folder its config
        // is in: copied as it is to another folder it would open a database of its own there. No
        // path is named for it: the board's database is the one a start opens.
        if (!own.found) {
          log(
            paint(
              `      not there: bring the file back, or copy packages/${own.sup}/${own.sup}.config.example.json to it and give "db" as the full path of the board's database`,
              'yellow',
            ),
          );
        }
      }
      if (leftAlone.some((own) => own.sup === 'watcher' && !own.found)) {
        log(paint('      docs/versioning.md ("Local config files") says how to bring the watcher\'s settings back.', 'yellow'));
      }
    }

    // Setup reads no .env, a start does, before agentfactory.json. Where the two name different
    // databases, a starter config or a login token from this run is not on the database the board
    // opens, and a supervisor on another database finds no work. Said only where this run wrote one
    // of them and the board runs here. Asked of the start's own reading, so the two cannot disagree.
    if (manifest.services.web.enabled && (wroteStarter || mintedToken !== undefined)) {
      let startDb: string | undefined;
      try {
        startDb = resolveRunPlan(opts.rootDir, loadManifest(opts.rootDir, loadDotEnv(opts.rootDir, env).merged).manifest).dbPath;
      } catch {
        // Advice only: a .env that cannot be read must not end setup before the login token is shown.
      }
      const setupDb = resolve(opts.rootDir, db);
      if (startDb !== undefined && startDb !== setupDb) {
        log('');
        log(
          paint(
            `A start opens ${startDb}, which .env or the shell names. What was set up here uses ${setupDb}. ` +
              'Make the two agree, then run "npm run doctor": it shows which config points where.',
            'yellow',
          ),
        );
      }
    }

    if (mintedToken) {
      log('');
      log(paint('Board login token (shown once — save it now):', 'yellow'));
      log(`  ${mintedToken}`);
    }

    log('');
    log(paint('Next steps:', 'bold'));
    log('  1. Check your setup:            npm run doctor');
    log('  2. Run in foreground (1 tab):   npm start');
    log('  3. Or run in the background:    npm run af -- start');
    log('  4. View status / logs / stop:   npm run status  |  npm run logs -- -f  |  npm run stop');
    log('');

    return { manifestPath, createdFiles, skippedFiles, mintedToken };
  } finally {
    prompter?.close();
  }
}
