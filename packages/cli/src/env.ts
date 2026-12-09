import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Parse a .env file into key-value pairs.
 * Supports:
 * - blank lines and `#` comments
 * - optional `export ` prefix
 * - single-quoted values (literal) and double-quoted values (with \n, \r, \t, \", \\ escapes)
 * - unquoted values with trailing `# comment` stripped when preceded by whitespace
 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      const commentIdx = value.search(/\s+#/);
      if (commentIdx >= 0) value = value.slice(0, commentIdx).trim();
    }

    result[key] = value;
  }

  return result;
}

export interface LoadedEnv {
  path: string;
  exists: boolean;
  values: Record<string, string>;
  merged: NodeJS.ProcessEnv;
}

/**
 * Load `.env` from `rootDir` and merge with `baseEnv` (existing shell env vars always win).
 */
export function loadDotEnv(rootDir: string, baseEnv: NodeJS.ProcessEnv = process.env): LoadedEnv {
  const envPath = join(rootDir, '.env');
  if (!existsSync(envPath)) {
    return { path: envPath, exists: false, values: {}, merged: { ...baseEnv } };
  }
  const raw = readFileSync(envPath, 'utf8');
  const values = parseDotEnv(raw);
  const merged: NodeJS.ProcessEnv = { ...values };
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) merged[k] = v;
  }
  return { path: envPath, exists: true, values, merged };
}

export function renderEnvTemplate(opts: {
  port: number;
  db: string;
  authMode: 'none' | 'token';
}): string {
  return [
    '# AgentFactory local environment (auto-loaded by `npm run af` / `npm start`)',
    '# Shell environment variables always override values in this file.',
    '',
    `PORT=${opts.port}`,
    `AUTH_MODE=${opts.authMode}`,
    `AGENTFACTORY_DB=${opts.db}`,
    '',
    '# Optional: Git host credentials for the watcher supervisor (PR creation/merging & ADO sync)',
    '# GITHUB_TOKEN=ghp_...',
    '# AZDO_PAT=...',
    '',
    '# Optional: Webhook notifications (Slack-compatible incoming webhook URLs, comma-separated)',
    '# AF_NOTIFY_WEBHOOKS=https://hooks.slack.com/services/...',
    '',
    '# Optional: Intake supervisor API key (when using provider.name = "jev")',
    '# TYPESAFE_API_KEY=...',
    '',
  ].join('\n');
}
