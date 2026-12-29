import { codexOtelOverride, resolveAgyCommand, resolveNpmCmdShim, type AgyRunnerConfig, type OtelConfig, type OtelSession, type ResolvedCommand } from '@agentfactory/core';
import type { ReviewEngine, ReasoningEffort } from './config.js';

/**
 * Pick the best CLI path from the raw output of `where`/`which`. On Windows prefer a real
 * executable (`.exe`/`.com`) over a `.cmd`/`.bat` shim: an `.exe` spawns directly with
 * correct argument quoting, whereas a `.cmd` must be driven through `cmd.exe`. Elsewhere
 * take the first line. (Mirrors the dispatcher's resolver — a sibling, not yet a shared util.)
 */
export function pickFromWhich(platform: NodeJS.Platform, output: string): string | null {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  if (platform === 'win32') {
    for (const ext of ['.exe', '.com', '.cmd', '.bat']) {
      const hit = lines.find((l) => l.toLowerCase().endsWith(ext));
      if (hit) return hit;
    }
  }
  return lines[0] ?? null;
}

/** Per-engine override env var: set it to an absolute CLI path to bypass the PATH lookup. */
const OVERRIDE_ENV: Record<ReviewEngine, string> = {
  codex: 'AGENTFACTORY_CODEX_BIN',
  claude: 'AGENTFACTORY_CLAUDE_BIN',
  antigravity: 'AGENTFACTORY_AGY_BIN',
};

export interface ResolveEngineOpts {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Returns the first resolved path for a command, or null if unresolved. */
  lookup: (name: string) => string | null;
  /** Checked when resolving Antigravity's default Windows install or Windows `.cmd` npm shims. */
  fileExists?: ((path: string) => boolean) | undefined;
  readFile?: ((path: string) => string) | undefined;
}

/**
 * Resolve a review engine's command. `AGENTFACTORY_{CODEX,CLAUDE}_BIN` overrides everything;
 * else use the PATH lookup; else fall back to the platform's default shim name. On Windows,
 * `.cmd` npm shims (`claude.cmd`, `codex.cmd`) are resolved directly to `node <entry.js>` so
 * `cmd.exe` is avoided whenever possible.
 */
export function resolveEngineCommand(engine: ReviewEngine, { platform, env, lookup, fileExists, readFile }: ResolveEngineOpts): ResolvedCommand {
  // agy: AGENTFACTORY_AGY_BIN, else PATH `agy`, else %LOCALAPPDATA%/agy/bin/agy.exe (throws when absent)
  if (engine === 'antigravity') return { command: resolveAgyCommand({ platform, env, lookup, fileExists: fileExists ?? (() => false) }), args: [] };
  const override = env[OVERRIDE_ENV[engine]]?.trim();
  const found = override || lookup(engine) || (platform === 'win32' ? `${engine}.cmd` : engine);
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(found)) {
    const direct = resolveNpmCmdShim(found, {
      ...(fileExists ? { fileExists } : {}),
      ...(readFile ? { readFile } : {}),
    });
    if (direct) return direct;
  }
  return { command: found, args: [] };
}

export interface EngineArgsOpts {
  engine: ReviewEngine;
  reasoningEffort?: ReasoningEffort | undefined;
  /** Optional model override (codex `-m`, claude `--model`). */
  model?: string | undefined;
  /** File codex captures its final message to (`--output-last-message`); ignored for claude. */
  outputFile: string;
  /** When set, codex gets a `-c otel.exporter=...` override binding its token export to the
   *  task; ignored for claude (which reads OTLP from the environment). */
  otel?: (OtelConfig & OtelSession) | undefined;
  existingArgs?: readonly string[] | undefined;
}
export function claudeOutputFormat(args: readonly string[]): string | null {
  for (let i = args.length - 1; i >= 0; i--) { const a = args[i]!; if (a === '--output-format') return args[i + 1] ?? null; if (a.startsWith('--output-format=')) return a.slice(16); }
  return null;
}

/** Escape a value as a TOML basic string (the `-c` override value is parsed as TOML). */
const tomlStr = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Build the engine argv. The review prompt rides on STDIN for both engines (diffs exceed
 * command-line limits), so neither carries a prompt argument.
 * - codex: `exec` read-only, no git-repo check, final message captured to a file, prompt via `-`.
 * - claude: headless read-only review; tool inspection can take multiple turns.
 *   The supervisor's reviewMinutes bounds runtime; the verdict is stdout.
 */
export function buildEngineArgs({ engine, model, reasoningEffort, outputFile, otel, existingArgs }: EngineArgsOpts): string[] {
  if (engine === 'codex') {
    const hasFmt = existingArgs?.some((a) => a === '--json' || a === '--output-format' || a.startsWith('--output-format=')) ?? false;
    const args = ['exec', ...(hasFmt ? [] : ['--json']), '--sandbox', 'read-only', '--skip-git-repo-check', '--color', 'never', '--output-last-message', outputFile];
    if (otel) args.push('-c', codexOtelOverride(otel, otel));
    if (model) args.push('-m', model);
    if (reasoningEffort) args.push('-c', `model_reasoning_effort=${tomlStr(reasoningEffort)}`);
    args.push('-'); // read the prompt from stdin
    return args;
  }
  const args = ['-p', ...(claudeOutputFormat(existingArgs ?? []) ? [] : ['--output-format', 'json']), '--permission-mode', 'plan', '--strict-mcp-config'];
  if (model) args.push('--model', model);
  if (reasoningEffort) args.push('--effort', reasoningEffort);
  return args;
}

/**
 * The ACP runner config for one Antigravity review/visualization session: read-only (every
 * permission request denied, no MCP servers), the final agent message captured to `outputFile`
 * like codex's `--output-last-message`.
 */
export function buildAgyReviewConfig(opts: {
  agy: string; cwd: string; outputFile: string; model?: string | undefined; reasoningEffort?: ReasoningEffort | undefined;
}): AgyRunnerConfig {
  return {
    command: opts.agy,
    cwd: opts.cwd,
    mode: 'default',
    readOnly: true,
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.reasoningEffort ? { effort: opts.reasoningEffort } : {}),
    mcpServers: [],
    outputFile: opts.outputFile,
  };
}
