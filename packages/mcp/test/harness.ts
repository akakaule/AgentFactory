import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openCore, type Core } from '@agentfactory/core';
import { buildServer, type ServerOptions } from '../src/server.js';
import type { McpCore } from '../src/types.js';

/**
 * A folder that does not exist, for the default workspace. That is `.` on a new board: then every
 * claim runs git in the checkout the tests run from, and depends on its state. A test that needs a
 * repository makes its own and a workspace for it. The path lies in a new folder of this test
 * file's own, so nothing else can have put a repository there.
 */
const ownFolder = mkdtempSync(join(tmpdir(), 'af-no-repo-'));
export const NO_REPO = join(ownFolder, 'missing');
afterAll(() => rmSync(ownFolder, { recursive: true, force: true }));

/** `wrap` lets a test stub individual ops the server sees while it still seeds the real core. */
export async function makeClient(opts: ServerOptions = {}, wrap: (core: Core) => McpCore = (core) => core) {
  const core = openCore(':memory:');
  core.updateWorkspace('default', { repoPath: NO_REPO });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = buildServer(wrap(core), opts);
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { client, core };
}

/** helper to read a tool result's text payload */
export function textOf(res: any): string {
  return res.content?.[0]?.text ?? '';
}
