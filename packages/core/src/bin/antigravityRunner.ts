#!/usr/bin/env node
/**
 * Process entry for the Antigravity ACP runner: `node antigravityRunner.js --config <file>`, prompt
 * on stdin, NDJSON on stdout (see ../antigravityRunner.ts). Supervisors resolve it as
 * `@agentfactory/core/antigravity-runner`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { runAgy } from '../antigravityRunner.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const at = process.argv.indexOf('--config');
const configPath = at >= 0 ? process.argv[at + 1] : undefined;
if (!configPath) {
  process.stdout.write(JSON.stringify({ type: 'error', message: 'usage: antigravityRunner --config <file>' }) + '\n');
  process.exit(2);
}

const config: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
const code = await runAgy(config as Parameters<typeof runAgy>[0], await readStdin(), {
  env: process.env,
  write: (line) => process.stdout.write(line + '\n'),
  stderr: (text) => process.stderr.write(text),
  writeFile: (path, text) => writeFileSync(path, text),
});
// Exit explicitly once stdout drains: a lingering agy helper process must not keep the runner alive.
process.stdout.write('', () => process.exit(code));
