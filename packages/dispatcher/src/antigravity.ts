import { agyModeFor, agyProfileFromArgs, type AgyRunnerConfig } from '@agentfactory/core';
import type { PermissionMode } from './config.js';
import type { McpServerSpec } from './types.js';

/**
 * The ACP runner config for one Antigravity worker. The board MCP server's env reaches it by key
 * name only — the runner forwards the values from its own environment (the spawn env), so the
 * token never lands in the file. Its tools (`mcp_agentfactory_*`) are the authorized worker
 * protocol and pre-approved, the equivalent of Claude's `--allowedTools mcp__agentfactory`.
 */
export function buildAgyRunnerConfig(opts: {
  agy: string; cwd: string; mcp: McpServerSpec; mcpEnvKeys: string[];
  permissionMode: PermissionMode; profileArgs: string[];
}): AgyRunnerConfig {
  const { mode, skipPermissions } = agyModeFor(opts.permissionMode);
  const { model, effort } = agyProfileFromArgs(opts.profileArgs);
  return {
    command: opts.agy,
    cwd: opts.cwd,
    mode,
    ...(skipPermissions ? { skipPermissions } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    mcpServers: [{ name: 'agentfactory', command: opts.mcp.command, args: opts.mcp.args, envKeys: opts.mcpEnvKeys }],
    allowMcpServers: ['agentfactory'],
  };
}
