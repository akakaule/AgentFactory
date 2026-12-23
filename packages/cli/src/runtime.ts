import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import {
  buildCmdExeArgs,
  killProcessTree,
  resolveAgyCommand,
  resolveNpmCmdShim,
} from '@agentfactory/core';
import { isPidAlive } from './state.js';
import type { AuthMode, ManagedProcessName, RunMode, ServiceName } from './types.js';

export interface CommandSpec {
  name: ManagedProcessName;
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface BuildArtifactStatus {
  service: ServiceName | 'mcp' | 'core';
  missing: string[];
  stale: boolean;
}

export interface BuildCheckResult {
  ready: boolean;
  missing: string[];
  stale: boolean;
  stalePackages: string[];
}

function newestMtime(dir: string, skipBuildInfo = false): number {
  if (!existsSync(dir)) return 0;
  let newest = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        stack.push(full);
      } else if (entry.isFile()) {
        if (skipBuildInfo && entry.name.endsWith('.tsbuildinfo')) continue;
        try {
          const m = statSync(full).mtimeMs;
          if (m > newest) newest = m;
        } catch {
          // ignore race
        }
      }
    }
  }
  return newest;
}

function newestDistMtime(distFile: string): number {
  const distDir = resolve(distFile, '..');
  let newest = fileMtime(distFile);
  if (!existsSync(distDir)) return newest;
  const stack = [distDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const m = statSync(full).mtimeMs;
          if (m > newest) newest = m;
        } catch {
          // ignore race
        }
      }
    }
  }
  return newest;
}

function fileMtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

export function requiredDistPaths(rootDir: string, services: readonly ServiceName[]): Array<{ pkg: string; srcDir: string; distFile: string }> {
  const items: Array<{ pkg: string; srcDir: string; distFile: string }> = [
    {
      pkg: 'core',
      srcDir: join(rootDir, 'packages/core/src'),
      distFile: join(rootDir, 'packages/core/dist/index.js'),
    },
  ];
  const serviceSet = new Set(services);
  if (serviceSet.has('web')) {
    items.push(
      {
        pkg: 'web-server',
        srcDir: join(rootDir, 'packages/web/server'),
        distFile: join(rootDir, 'packages/web/server/dist/index.js'),
      },
      {
        pkg: 'web-client',
        srcDir: join(rootDir, 'packages/web/client/src'),
        distFile: join(rootDir, 'packages/web/client/dist/index.html'),
      },
    );
  }
  if (serviceSet.has('dispatcher')) {
    items.push(
      {
        pkg: 'mcp',
        srcDir: join(rootDir, 'packages/mcp/src'),
        distFile: join(rootDir, 'packages/mcp/dist/index.js'),
      },
      {
        pkg: 'dispatcher',
        srcDir: join(rootDir, 'packages/dispatcher/src'),
        distFile: join(rootDir, 'packages/dispatcher/dist/index.js'),
      },
    );
  }
  if (serviceSet.has('reviewer')) {
    items.push({
      pkg: 'reviewer',
      srcDir: join(rootDir, 'packages/reviewer/src'),
      distFile: join(rootDir, 'packages/reviewer/dist/index.js'),
    });
  }
  if (serviceSet.has('watcher')) {
    items.push({
      pkg: 'watcher',
      srcDir: join(rootDir, 'packages/watcher/src'),
      distFile: join(rootDir, 'packages/watcher/dist/index.js'),
    });
  }
  if (serviceSet.has('intake')) {
    items.push({
      pkg: 'intake',
      srcDir: join(rootDir, 'packages/intake/src'),
      distFile: join(rootDir, 'packages/intake/dist/index.js'),
    });
  }
  return items;
}

export function checkBuildState(rootDir: string, services: readonly ServiceName[]): BuildCheckResult {
  const items = requiredDistPaths(rootDir, services);
  const missing: string[] = [];
  const stalePackages: string[] = [];

  for (const item of items) {
    if (!existsSync(item.distFile)) {
      missing.push(item.pkg);
      continue;
    }
    const distTime = newestDistMtime(item.distFile);
    const srcTime = newestMtime(item.srcDir, true);
    if (srcTime > distTime + 1000) {
      stalePackages.push(item.pkg);
    }
  }

  return {
    ready: missing.length === 0,
    missing,
    stale: stalePackages.length > 0,
    stalePackages,
  };
}

/**
 * Run `npm run build` in `rootDir`, streaming output directly to the user's terminal.
 */
export async function runBuild(rootDir: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  let child: ChildProcess;

  if (process.platform === 'win32') {
    const resolved = findExecutableOnPath('npm.cmd') ?? npmCmd;
    const direct = resolveNpmCmdShim(resolved);
    if (direct) {
      child = spawn(direct.command, [...direct.args, 'run', 'build'], {
        cwd: rootDir,
        env,
        stdio: 'inherit',
      });
    } else {
      child = spawn(process.env['ComSpec'] ?? 'cmd.exe', buildCmdExeArgs(resolved, ['run', 'build']), {
        cwd: rootDir,
        env,
        stdio: 'inherit',
        windowsVerbatimArguments: true,
      });
    }
  } else {
    child = spawn(npmCmd, ['run', 'build'], {
      cwd: rootDir,
      env,
      stdio: 'inherit',
    });
  }

  await new Promise<void>((resolvePromise, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`npm run build failed (${signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`})`));
    });
  });
}

function resolveTsxEntry(rootDir: string): string {
  const candidate = join(rootDir, 'node_modules/tsx/dist/cli.mjs');
  if (existsSync(candidate)) return candidate;
  throw new Error(`tsx not found at ${candidate}. Run "npm install" first.`);
}

function resolveViteEntry(rootDir: string): string {
  const candidates = [
    join(rootDir, 'node_modules/vite/bin/vite.js'),
    join(rootDir, 'packages/web/node_modules/vite/bin/vite.js'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('vite not found in node_modules. Run "npm install" first.');
}

export function buildServiceCommands(
  service: ServiceName,
  opts: {
    rootDir: string;
    mode: RunMode;
    port: number;
    dbPath: string;
    authMode: AuthMode;
    env: NodeJS.ProcessEnv;
    configPath?: string | undefined;
  },
): CommandSpec[] {
  const baseEnv: NodeJS.ProcessEnv = {
    ...opts.env,
    AGENTFACTORY_DB: opts.dbPath,
    PORT: String(opts.port),
    AUTH_MODE: opts.authMode,
  };

  if (service === 'web') {
    if (opts.mode === 'dev') {
      const tsx = resolveTsxEntry(opts.rootDir);
      const vite = resolveViteEntry(opts.rootDir);
      return [
        {
          name: 'web',
          command: process.execPath,
          args: [tsx, join(opts.rootDir, 'packages/web/server/index.ts')],
          cwd: opts.rootDir,
          env: baseEnv,
        },
        {
          name: 'web-client',
          command: process.execPath,
          args: [vite],
          cwd: join(opts.rootDir, 'packages/web'),
          env: baseEnv,
        },
      ];
    }
    return [
      {
        name: 'web',
        command: process.execPath,
        args: [join(opts.rootDir, 'packages/web/server/dist/index.js')],
        cwd: opts.rootDir,
        env: baseEnv,
      },
    ];
  }

  const cfgPath = opts.configPath ?? resolve(opts.rootDir, `${service}.config.json`);
  if (opts.mode === 'dev') {
    const tsx = resolveTsxEntry(opts.rootDir);
    return [
      {
        name: service,
        command: process.execPath,
        args: [tsx, join(opts.rootDir, `packages/${service}/src/index.ts`), cfgPath],
        cwd: opts.rootDir,
        env: baseEnv,
      },
    ];
  }
  return [
    {
      name: service,
      command: process.execPath,
      args: [join(opts.rootDir, `packages/${service}/dist/index.js`), cfgPath],
      cwd: opts.rootDir,
      env: baseEnv,
    },
  ];
}

export function findExecutableOnPath(name: string): string | null {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(finder, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return null;
    if (process.platform === 'win32') {
      return lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) ?? lines[0]!;
    }
    return lines[0]!;
  } catch {
    return null;
  }
}

export interface DetectedTools {
  git: string | null;
  claude: string | null;
  codex: string | null;
  agy: string | null;
}

export function detectTools(env: NodeJS.ProcessEnv = process.env): DetectedTools {
  const agy = resolveAgyCommand({
    platform: process.platform,
    env,
    lookup: findExecutableOnPath,
    fileExists: existsSync,
  });
  return {
    git: findExecutableOnPath('git'),
    claude: findExecutableOnPath('claude'),
    codex: findExecutableOnPath('codex'),
    agy,
  };
}

/**
 * Returns true if something is currently accepting TCP connections on 127.0.0.1:<port>.
 */
export function isPortInUse(port: number, host = '127.0.0.1', timeoutMs = 400): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ port, host });
    let settled = false;
    const finish = (inUse: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(inUse);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export interface HealthProbeResult {
  reachable: boolean;
  ok: boolean;
  /** The board's change signal (when its data last changed). */
  version?: string | undefined;
  /** The version of the build the board runs; absent on a board from before it reported one. */
  buildVersion?: string | undefined;
  error?: string | undefined;
}

export async function probeBoardHealth(port: number, timeoutMs = 1500): Promise<HealthProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
    const text = await res.text();
    try {
      const json = JSON.parse(text) as { ok?: unknown; version?: unknown; buildVersion?: unknown; error?: unknown };
      if (typeof json.ok === 'boolean') {
        return {
          reachable: true,
          ok: res.ok && json.ok,
          version: typeof json.version === 'string' ? json.version : undefined,
          buildVersion: typeof json.buildVersion === 'string' ? json.buildVersion : undefined,
          error: typeof json.error === 'string' ? json.error : undefined,
        };
      }
    } catch {
      // Non-JSON response (another service on this port)
    }
    return { reachable: true, ok: false, error: `HTTP ${res.status} (not an AgentFactory board)` };
  } catch (err) {
    return { reachable: false, ok: false, error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForBoardHealth(
  port: number,
  timeoutMs = 15_000,
  isStillRunning?: () => boolean,
): Promise<HealthProbeResult> {
  const deadline = Date.now() + timeoutMs;
  let last: HealthProbeResult = { reachable: false, ok: false, error: 'timed out waiting for /health' };
  while (Date.now() < deadline) {
    if (isStillRunning && !isStillRunning()) {
      return { reachable: false, ok: false, error: 'web process exited before becoming ready' };
    }
    const probe = await probeBoardHealth(port, 800);
    last = probe;
    if (probe.ok) return probe;
    await sleep(200);
  }
  return last;
}

export async function terminatePid(pid: number, graceMs = 4000): Promise<boolean> {
  if (!isPidAlive(pid)) return true;

  killProcessTree(
    {
      pid,
      kill: (sig) => {
        try {
          process.kill(pid, sig ?? 'SIGTERM');
          return true;
        } catch {
          return false;
        }
      },
    },
    'SIGTERM',
  );

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(100);
  }

  if (process.platform !== 'win32' && isPidAlive(pid)) {
    killProcessTree(
      {
        pid,
        kill: (sig) => {
          try {
            process.kill(pid, sig ?? 'SIGKILL');
            return true;
          } catch {
            return false;
          }
        },
      },
      'SIGKILL',
    );
    await sleep(200);
  }

  return !isPidAlive(pid);
}

/**
 * Close the database a command opened. The CLI runs from source against the compiled core, and after
 * a pull that core is the previous build until the next one: a core without a `close` is left as it is.
 */
export function closeCore(core: { close?: () => void }): void {
  core.close?.();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
