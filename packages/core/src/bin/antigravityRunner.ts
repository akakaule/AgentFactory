#!/usr/bin/env node
/**
 * Process entry for the Antigravity ACP runner: `node antigravityRunner.js --config <file>`, prompt
 * on stdin, NDJSON on stdout (see ../antigravityRunner.ts). Supervisors resolve it as
 * `@agentfactory/core/antigravity-runner`. Every outcome, startup errors included, ends in NDJSON on
 * stdout and a flushed exit.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { runAgy } from '../antigravityRunner.js';

/** Exit once stdout drains: a lingering agy helper process must not keep the runner alive. */
function exit(code: number): void {
  process.stdout.write('', () => process.exit(code));
}

function fail(message: string, code: number): void {
  process.stdout.write(JSON.stringify({ type: 'error', message }) + '\n');
  exit(code);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const at = process.argv.indexOf('--config');
  const configPath = at >= 0 ? process.argv[at + 1] : undefined;
  if (!configPath) return fail('usage: antigravityRunner --config <file>', 2);
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    return fail(`cannot read runner config ${configPath}: ${(err as Error).message}`, 2);
  }
  // a supervisor's timeout/shutdown signal ends agy's whole process tree before the runner goes
  let stopAgy: (() => void) | null = null;
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGBREAK'] as const) {
    process.on(signal, () => {
      stopAgy?.();
      fail(`runner stopped by ${signal}`, 1);
    });
  }
  const code = await runAgy(config as Parameters<typeof runAgy>[0], await readStdin(), {
    env: process.env,
    write: (line) => process.stdout.write(line + '\n'),
    stderr: (text) => process.stderr.write(text),
    writeFile: (path, text) => writeFileSync(path, text),
    onStop: (stop) => { stopAgy = stop; },
  });
  exit(code);
}

main().catch((err: unknown) => fail(`runner crashed: ${(err as Error).message}`, 1));
