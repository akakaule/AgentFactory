// The `<BASE>_<WORKSPACE>` naming convention now lives in core (patEnv.ts) so the same resolution
// serves the worker's git auth and the submit-verify, not just the watcher's REST. Re-exported
// here so existing importers (and tests) keep their import path.
export { perWorkspaceEnvVar } from '@agentfactory/core';
import { perWorkspaceEnvVar } from '@agentfactory/core';

/**
 * Resolve a workspace's credential: the PAT stored on the workspace (set in the board UI) if any,
 * else its per-workspace env override, else the shared base var, else null (the provider then
 * sends no auth header). Returns the resolved token plus the two env var names consulted, so a
 * failed auth can still tell the operator exactly what to set.
 */
export function resolveCredential(
  env: Record<string, string | undefined>,
  base: string,
  workspace: string,
  stored?: string | null,
): { token: string | null; envVar: string; base: string } {
  const envVar = perWorkspaceEnvVar(base, workspace);
  return { token: stored ?? env[envVar] ?? env[base] ?? null, envVar, base };
}

const TOKEN_CMD_STRIP_ENV = /^(?:AGENTFACTORY_TOKEN|AGENTFACTORY_SUPERVISOR_TOKEN|AZDO_PAT(?:_.*)?|GITHUB_TOKEN(?:_.*)?|GH_TOKEN|AGENTFACTORY_GIT_PAT.*|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/i;

/**
 * Scrub board supervisor tokens and unrelated host PAT env vars from the environment passed to
 * `github.tokenCommands` child processes while preserving PATH, HOME, and custom user env vars.
 */
export function sanitizeTokenCommandEnv(
  baseEnv: NodeJS.ProcessEnv,
  config: { board?: { tokenEnv?: string | undefined } | undefined; github?: { tokenEnv?: string | undefined } | undefined; azdo?: { patEnv?: string | undefined } | undefined } = {},
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv };
  const exactStrip = new Set<string>();
  const prefixStrip: string[] = [];
  if (config.board?.tokenEnv) exactStrip.add(config.board.tokenEnv.toUpperCase());
  if (config.github?.tokenEnv) prefixStrip.push(config.github.tokenEnv.toUpperCase());
  if (config.azdo?.patEnv) prefixStrip.push(config.azdo.patEnv.toUpperCase());
  for (const key of Object.keys(out)) {
    const upper = key.toUpperCase();
    if (
      TOKEN_CMD_STRIP_ENV.test(key) ||
      exactStrip.has(upper) ||
      prefixStrip.some((p) => upper === p || upper.startsWith(`${p}_`))
    ) {
      delete out[key];
    }
  }
  return out;
}
