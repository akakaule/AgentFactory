#!/usr/bin/env node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { formatPrUsageReport, generatePrUsageReport, type GhRunner } from '@agentfactory/core/usage';

const HELP = 'Usage: npm run usage:prs -- --repos owner/name[,owner/name] [--in <folder>]\nDefault --in: ~/.agentfactory-usage (refused inside a git work tree).';

export async function runUsagePrsCli(argv: string[], deps: { defaultInDir?: string; runGh?: GhRunner } = {}): Promise<number> {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: { repos: { type: 'string' }, in: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    }));
  } catch (err) { console.error(`Invalid arguments: ${(err as Error).message}`); return 1; }
  if (values.help) { console.log(HELP); return 0; }
  if (typeof values.repos !== 'string' || !values.repos.trim()) { console.error('Missing required --repos owner/name[,owner/name].'); return 1; }
  const repos = values.repos.split(',').map((s) => s.trim()).filter(Boolean);
  const inDir = typeof values.in === 'string' ? values.in : (deps.defaultInDir ?? join(homedir(), '.agentfactory-usage'));
  try {
    console.log(formatPrUsageReport(await generatePrUsageReport({ repos, inDir, ...(deps.runGh ? { runGh: deps.runGh } : {}) })));
    return 0;
  } catch (err) { console.error(`Error: ${(err as Error).message}`); return 1; }
}

if (process.argv[1] && (process.argv[1].endsWith('usagePrs.ts') || process.argv[1].endsWith('usagePrs.js'))) {
  runUsagePrsCli(process.argv.slice(2)).then((code) => { if (code !== 0) process.exit(code); });
}
