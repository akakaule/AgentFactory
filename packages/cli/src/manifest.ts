import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  SERVICE_NAMES,
  SUPERVISOR_NAMES,
  type AgentFactoryManifest,
  type AuthMode,
  type ServiceName,
  type ServiceSelectionOptions,
  type SupervisorName,
} from './types.js';

export const MANIFEST_FILENAME = 'agentfactory.json';

export const DEFAULT_CONFIG_FILES: Record<SupervisorName, string> = {
  dispatcher: 'dispatcher.config.json',
  reviewer: 'reviewer.config.json',
  watcher: 'watcher.config.json',
  intake: 'intake.config.json',
};

/**
 * Said first wherever the watcher's config file is the one that is missing. It was a tracked file
 * once, so a pull past that point or a switch to an older commit takes it out of the checkout, and
 * setup does not bring it back: the starter config it writes serves every workspace.
 */
export const WATCHER_CONFIG_WAY_BACK =
  'If a pull or a switch to an older commit took away the watcher config this machine ran on, bring its settings back first: ' +
  'docs/versioning.md ("Local config files") says how. A starter config from "npm run init" or from the example is not that file: it serves every workspace.';

const serviceEntrySchema = z
  .object({
    enabled: z.boolean(),
    config: z.string().min(1).optional(),
  })
  .strict();

export const manifestSchema = z
  .object({
    version: z.literal(1).default(1),
    db: z.string().min(1).default('./agentfactory.db'),
    port: z.number().int().min(1).max(65535).default(8787),
    authMode: z.enum(['none', 'token']).default('none'),
    dev: z.boolean().default(false),
    services: z
      .object({
        web: z.object({ enabled: z.boolean().default(true) }).strict().default({ enabled: true }),
        dispatcher: serviceEntrySchema.optional(),
        reviewer: serviceEntrySchema.optional(),
        watcher: serviceEntrySchema.optional(),
        intake: serviceEntrySchema.optional(),
      })
      .strict()
      .default({ web: { enabled: true } }),
  })
  .strict();

/**
 * Find the AgentFactory monorepo root by walking up from `startDir`.
 * Falls back to `startDir` if no monorepo marker is found.
 */
export function findRepoRoot(startDir: string = process.cwd()): string {
  let current = resolve(startDir);
  while (true) {
    const pkgPath = join(current, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          name?: unknown;
          workspaces?: unknown;
        };
        if (pkg.name === 'agentfactory' && Array.isArray(pkg.workspaces)) {
          return current;
        }
      } catch {
        // ignore malformed package.json while searching
      }
    }
    const parent = dirname(current);
    if (parent === current) return resolve(startDir);
    current = parent;
  }
}

export interface LoadedManifest {
  path: string;
  exists: boolean;
  manifest: AgentFactoryManifest;
  /**
   * Supervisors `agentfactory.json` does not name: all four when there is no such file. Each of them
   * runs when its default config file is found, so nothing but that file says whether it runs.
   */
  discovered: SupervisorName[];
}

/**
 * Load `agentfactory.json` if present, or synthesize sensible defaults by auto-discovering
 * existing supervisor config files in `rootDir`.
 */
export function loadManifest(rootDir: string, env: NodeJS.ProcessEnv = process.env): LoadedManifest {
  const manifestPath = join(rootDir, MANIFEST_FILENAME);
  const envPort = parsePort(env['PORT']);
  const envAuth = parseAuthMode(env['AUTH_MODE']);
  const envDb = env['AGENTFACTORY_DB']?.trim() || undefined;

  if (!existsSync(manifestPath)) {
    const manifest: AgentFactoryManifest = {
      version: 1,
      db: envDb ?? './agentfactory.db',
      port: envPort ?? 8787,
      authMode: envAuth ?? 'none',
      dev: false,
      services: {
        web: { enabled: true },
        dispatcher: {
          enabled: existsSync(join(rootDir, DEFAULT_CONFIG_FILES.dispatcher)),
          config: DEFAULT_CONFIG_FILES.dispatcher,
        },
        reviewer: {
          enabled: existsSync(join(rootDir, DEFAULT_CONFIG_FILES.reviewer)),
          config: DEFAULT_CONFIG_FILES.reviewer,
        },
        watcher: {
          enabled: existsSync(join(rootDir, DEFAULT_CONFIG_FILES.watcher)),
          config: DEFAULT_CONFIG_FILES.watcher,
        },
        intake: {
          enabled: existsSync(join(rootDir, DEFAULT_CONFIG_FILES.intake)),
          config: DEFAULT_CONFIG_FILES.intake,
        },
      },
    };
    return { path: manifestPath, exists: false, manifest, discovered: [...SUPERVISOR_NAMES] };
  }

  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
  const parsed = manifestSchema.parse(raw);

  const resolveSupervisorEntry = (name: SupervisorName) => {
    const entry = parsed.services[name];
    const defaultCfg = DEFAULT_CONFIG_FILES[name];
    if (entry) {
      return {
        enabled: entry.enabled,
        config: entry.config ?? defaultCfg,
      };
    }
    return {
      enabled: existsSync(join(rootDir, defaultCfg)),
      config: defaultCfg,
    };
  };

  const manifest: AgentFactoryManifest = {
    version: 1,
    db: envDb ?? parsed.db,
    port: envPort ?? parsed.port,
    authMode: envAuth ?? parsed.authMode,
    dev: parsed.dev,
    services: {
      web: { enabled: parsed.services.web.enabled },
      dispatcher: resolveSupervisorEntry('dispatcher'),
      reviewer: resolveSupervisorEntry('reviewer'),
      watcher: resolveSupervisorEntry('watcher'),
      intake: resolveSupervisorEntry('intake'),
    },
  };

  return { path: manifestPath, exists: true, manifest, discovered: SUPERVISOR_NAMES.filter((name) => !parsed.services[name]) };
}

/**
 * Supervisors that are left out because their config file is not there and `agentfactory.json` does
 * not name them, or does not exist. Such a supervisor runs for as long as its file is found, so one
 * whose file went missing drops out without a word unless the start says so. A supervisor that
 * `agentfactory.json` turned off is not named, nor is one the caller left out itself.
 */
export function unconfiguredSupervisors(loaded: LoadedManifest, opts: ServiceSelectionOptions = {}): SupervisorName[] {
  if (opts.only && opts.only.length > 0) return [];
  const skipped = new Set<string>(opts.skip ?? []);
  return loaded.discovered.filter((name) => !loaded.manifest.services[name].enabled && !skipped.has(name));
}

/**
 * What follows "Run" in the note on supervisors that are left out. On a stack that is set up, setup
 * turns on none of them by itself except the watcher, so the note says what setup does, not that it
 * sets them up.
 */
export const LEFT_OUT_SETUP =
  '"npm run init" in a terminal and turn on there the ones that should run: it writes a starter config for each of those and names the others as off.';

/**
 * Whether the watcher of this stack has no config file: it is on, or `agentfactory.json` does not
 * name it, or this command selected it, and the file is not there. At the default file name that
 * is where "npm run init" writes a watcher starter, and setup goes by the stack, not by what one
 * command selects: `--only` and `--skip` change nothing here. Every message that names setup asks
 * this first and gives `WATCHER_CONFIG_WAY_BACK` before it.
 */
export function watcherConfigLost(loaded: LoadedManifest, plan: ResolvedRunPlan): boolean {
  if (existsSync(plan.configPaths.watcher)) return false;
  return loaded.manifest.services.watcher.enabled || loaded.discovered.includes('watcher') || plan.services.includes('watcher');
}

export function saveManifest(rootDir: string, manifest: AgentFactoryManifest): string {
  const manifestPath = join(rootDir, MANIFEST_FILENAME);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifestPath;
}

export interface ResolvedRunPlan {
  rootDir: string;
  dbPath: string;
  port: number;
  authMode: AuthMode;
  dev: boolean;
  services: ServiceName[];
  configPaths: Record<SupervisorName, string>;
}

export function resolveRunPlan(
  rootDir: string,
  manifest: AgentFactoryManifest,
  opts: ServiceSelectionOptions = {},
): ResolvedRunPlan {
  const port = opts.port ?? manifest.port;
  const dbPath = resolve(rootDir, opts.db ?? manifest.db);
  const authMode = opts.authMode ?? manifest.authMode;
  const dev = opts.dev ?? manifest.dev;

  const configPaths: Record<SupervisorName, string> = {
    dispatcher: resolve(rootDir, manifest.services.dispatcher.config ?? DEFAULT_CONFIG_FILES.dispatcher),
    reviewer: resolve(rootDir, manifest.services.reviewer.config ?? DEFAULT_CONFIG_FILES.reviewer),
    watcher: resolve(rootDir, manifest.services.watcher.config ?? DEFAULT_CONFIG_FILES.watcher),
    intake: resolve(rootDir, manifest.services.intake.config ?? DEFAULT_CONFIG_FILES.intake),
  };

  let services: ServiceName[];
  if (opts.only && opts.only.length > 0) {
    services = [...new Set(opts.only)];
  } else {
    services = SERVICE_NAMES.filter((name) => {
      if (name === 'web') return manifest.services.web.enabled;
      return manifest.services[name].enabled;
    });
  }

  if (opts.skip && opts.skip.length > 0) {
    const skipSet = new Set(opts.skip);
    services = services.filter((s) => !skipSet.has(s));
  }

  // Always order `web` first so supervisors see a ready board.
  services.sort((a, b) => SERVICE_NAMES.indexOf(a) - SERVICE_NAMES.indexOf(b));

  return {
    rootDir,
    dbPath,
    port,
    authMode,
    dev,
    services,
    configPaths,
  };
}

export function parsePort(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const n = Number(value.trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}

export function parseAuthMode(value: string | undefined): AuthMode | undefined {
  const v = value?.trim();
  if (v === 'none' || v === 'token') return v;
  return undefined;
}

export function supervisorConfigPath(rootDir: string, manifest: AgentFactoryManifest, name: SupervisorName): string {
  return resolve(rootDir, manifest.services[name].config ?? DEFAULT_CONFIG_FILES[name]);
}

export function isSupervisorEnabled(manifest: AgentFactoryManifest, name: SupervisorName): boolean {
  return manifest.services[name].enabled;
}

export function allSupervisors(): readonly SupervisorName[] {
  return SUPERVISOR_NAMES;
}
