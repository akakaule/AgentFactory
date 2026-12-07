/**
 * Google Antigravity (`agy`) as an agent engine. `agy -p` cannot take an MCP server per session
 * (`--settings` rejects `mcpServers`; MCP config is global), so supervisors drive it over the Agent
 * Client Protocol instead: they spawn the ACP runner (`antigravityRunner.ts`, exported as
 * `@agentfactory/core/antigravity-runner`) like any CLI, with a JSON config file and the prompt on
 * stdin. The runner speaks ACP to `agy acp` and prints NDJSON events — this module holds the shared
 * config type and the readers of that output (metrics, failure, permission denials).
 */
import { win32 } from 'node:path';
import { z } from 'zod';

/** `task_metric.reported_by` prefix for usage the supervisors read from the runner's ACP result
 *  (agy exports no OTel); `tokenUsage` attributes these rows to the antigravity engine. */
export const ANTIGRAVITY_REPORTER_PREFIX = 'antigravity:';

/** ACP session modes `agy acp` offers. */
export const AGY_MODES = ['default', 'accept-edits', 'auto', 'plan'] as const;
export type AgyMode = (typeof AGY_MODES)[number];

/** Thought levels in ascending order; an effort agy does not offer falls back to the nearest lower one. */
export const AGY_EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

const mcpServerSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  /** Names of env vars the runner forwards from its own environment — values never sit in the file. */
  envKeys: z.array(z.string().min(1)).default([]),
}).strict();

export const agyRunnerConfigSchema = z.object({
  /** The agy executable (and any leading args); the runner appends `acp`. */
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().min(1),
  mode: z.enum(AGY_MODES).optional(),
  /** `agy acp --dangerously-skip-permissions`, and every permission request is allowed. */
  skipPermissions: z.boolean().optional(),
  /** Reject every permission request (reviews), MCP tools included. */
  readOnly: z.boolean().optional(),
  /** Either a model option value (`gemini-4-neon`) or a full agy model id (`gemini-4-neon-high`). */
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  mcpServers: z.array(mcpServerSchema).default([]),
  /** MCP servers whose tools (`mcp_<name>_*`) are pre-approved — the board's worker protocol. */
  allowMcpServers: z.array(z.string().min(1)).default([]),
  /** Where to write the final agent message (the reviewer's verdict file). */
  outputFile: z.string().min(1).optional(),
  /** How long a setup request (initialize, session/new, set_*) may stay unanswered; the prompt itself
   *  is bounded by the supervisor's session timeout instead. */
  setupTimeoutMs: z.number().int().positive().default(60_000),
}).strict();

export type AgyRunnerConfig = z.input<typeof agyRunnerConfigSchema>;
export type AgyMcpServer = z.input<typeof mcpServerSchema>;

/** A supervisor permission mode as the ACP mode agy runs in. */
export function agyModeFor(permissionMode: string): { mode: AgyMode; skipPermissions: boolean } {
  switch (permissionMode) {
    case 'bypassPermissions': return { mode: 'auto', skipPermissions: true };
    case 'acceptEdits': return { mode: 'accept-edits', skipPermissions: false };
    case 'auto': return { mode: 'auto', skipPermissions: false };
    case 'plan': return { mode: 'plan', skipPermissions: false };
    default: return { mode: 'default', skipPermissions: false };
  }
}

/**
 * The agy executable: `AGENTFACTORY_AGY_BIN`, else `agy` on PATH, else the default per-user Windows
 * install (`%LOCALAPPDATA%\agy\bin\agy.exe`), which its installer does not put on PATH.
 */
export function resolveAgyCommand(opts: {
  platform: NodeJS.Platform; env: NodeJS.ProcessEnv;
  lookup: (name: string) => string | null; fileExists: (path: string) => boolean;
}): string {
  const override = opts.env['AGENTFACTORY_AGY_BIN']?.trim();
  if (override) return override;
  const found = opts.lookup('agy');
  if (found) return found;
  const localAppData = opts.env['LOCALAPPDATA'];
  if (opts.platform === 'win32' && localAppData) {
    const installed = win32.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (opts.fileExists(installed)) return installed;
  }
  throw new Error('Antigravity CLI (agy) not found; install it or set AGENTFACTORY_AGY_BIN');
}

/** Profile flags the runner config understands (`modelProfileArgs` for the antigravity engine). */
export function agyProfileFromArgs(args: readonly string[]): { model?: string; effort?: string } {
  const out: { model?: string; effort?: string } = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    const value = flag !== a ? a.slice(eq + 1) : args[i + 1];
    if ((flag === '--model' || flag === '--effort') && value !== undefined) {
      if (flag === '--model') out.model = value; else out.effort = value;
      if (flag === a) i++;
    }
  }
  return out;
}

function events(raw: string): Record<string, unknown>[] {
  return raw.split('\n').flatMap((line) => {
    try {
      const e: unknown = JSON.parse(line);
      return e && typeof e === 'object' && !Array.isArray(e) ? [e as Record<string, unknown>] : [];
    } catch { return []; }
  });
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

export interface AgyMetrics { model?: string; tokensIn?: number; tokensOut?: number; tokensCached?: number }

/**
 * Token usage from the runner's `result` events. ACP's `inputTokens` excludes the cache, so the
 * cached reads/writes are added back: `tokensIn` follows the board's OpenAI-style convention (input
 * includes the cached part, which `tokensCached` names so `priceUsage` can bill it at the cache rate).
 */
export function parseAgyMetrics(raw: string): AgyMetrics {
  const out: AgyMetrics = {};
  for (const e of events(raw)) {
    if (e['type'] !== 'result') continue;
    if (typeof e['model'] === 'string' && e['model']) out.model = e['model'];
    const usage = e['usage'];
    if (!usage || typeof usage !== 'object') continue;
    const u = usage as Record<string, unknown>;
    const input = num(u['inputTokens']);
    const cachedRead = num(u['cachedReadTokens']) ?? 0;
    const cachedWrite = num(u['cachedWriteTokens']) ?? 0;
    const output = num(u['outputTokens']);
    if (input !== undefined) {
      out.tokensIn = (out.tokensIn ?? 0) + input + cachedRead + cachedWrite;
      out.tokensCached = (out.tokensCached ?? 0) + cachedRead;
    }
    if (output !== undefined) out.tokensOut = (out.tokensOut ?? 0) + output;
  }
  return out;
}

/** The runner reported an error, or the turn ended other than normally (refusal, cancelled, limits). */
export function agyFailed(raw: string): boolean {
  return events(raw).some((e) => e['type'] === 'error' || (e['type'] === 'result' && e['stopReason'] !== 'end_turn'));
}

/** The error message the runner reported, if any (for failure notes). */
export function agyError(raw: string): string | null {
  const err = events(raw).reverse().find((e) => e['type'] === 'error');
  return err && typeof err['message'] === 'string' ? err['message'] : null;
}

/** Tools the runner refused on agy's behalf, each once. */
export function agyPermissionDenials(raw: string): string[] {
  const denied = new Set<string>();
  for (const e of events(raw)) {
    if (e['type'] === 'permission' && e['decision'] === 'deny' && typeof e['tool'] === 'string') denied.add(e['tool']);
  }
  return [...denied];
}
