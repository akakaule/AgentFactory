#!/usr/bin/env node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { formatTerminalReport, generateUsageReport, type UsageReportOptions } from '@agentfactory/core/usage';

const HELP = [
  'Usage: npm run usage -- [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--prices <file.json>] [--out <folder>]',
  'Report local Claude Code, Codex, and Antigravity token usage and list price equivalent per repository.',
  'Default --out: ~/.agentfactory-usage (refused inside a git work tree).',
].join('\n');

export interface UsageCliDeps { claudeDir?: string; codexSessionsDir?: string; codexArchivedDir?: string; antigravityDir?: string; defaultOutDir?: string; }

export async function runUsageCli(argv: string[], deps: UsageCliDeps = {}): Promise<number> {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: { since: { type: 'string' }, until: { type: 'string' }, prices: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    }));
  } catch (err) { console.error(`Invalid arguments: ${(err as Error).message}`); return 1; }
  if (values.help) { console.log(HELP); return 0; }

  const opts: UsageReportOptions = {
    outDir: typeof values.out === 'string' ? values.out : (deps.defaultOutDir ?? join(homedir(), '.agentfactory-usage')),
  };
  if (typeof values.since === 'string') opts.since = values.since;
  if (typeof values.until === 'string') opts.until = values.until;
  if (typeof values.prices === 'string') opts.pricesPath = values.prices;
  if (deps.claudeDir !== undefined) opts.claudeDir = deps.claudeDir;
  if (deps.codexSessionsDir !== undefined) opts.codexSessionsDir = deps.codexSessionsDir;
  if (deps.codexArchivedDir !== undefined) opts.codexArchivedDir = deps.codexArchivedDir;
  if (deps.antigravityDir !== undefined) opts.antigravityDir = deps.antigravityDir;
  try {
    console.log(formatTerminalReport(await generateUsageReport(opts)));
    return 0;
  } catch (err) { console.error(`Error: ${(err as Error).message}`); return 1; }
}

if (process.argv[1] && (process.argv[1].endsWith('usage.ts') || process.argv[1].endsWith('usage.js'))) {
  runUsageCli(process.argv.slice(2)).then((code) => { if (code !== 0) process.exit(code); });
}
