import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDotEnv, parseDotEnv, renderEnvTemplate } from '../src/env.js';

describe('env', () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('parses comments, quotes, export prefix, and inline comments', () => {
    const parsed = parseDotEnv(`
      # comment
      PORT=9000
      export AUTH_MODE=token
      QUOTED_DOUBLE="hello\\nworld"
      QUOTED_SINGLE='keep # literal'
      WITH_COMMENT=abc123 # trailing note
      INVALID LINE
      =missing_key
    `);
    expect(parsed).toEqual({
      PORT: '9000',
      AUTH_MODE: 'token',
      QUOTED_DOUBLE: 'hello\nworld',
      QUOTED_SINGLE: 'keep # literal',
      WITH_COMMENT: 'abc123',
    });
  });

  it('loads .env without overriding already-set shell env vars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-env-'));
    temps.push(dir);
    writeFileSync(join(dir, '.env'), 'PORT=8888\nAUTH_MODE=token\nGITHUB_TOKEN=from-dotenv\n', 'utf8');

    const loaded = loadDotEnv(dir, { PORT: '9999', EXTRA: 'shell' });
    expect(loaded.exists).toBe(true);
    expect(loaded.merged['PORT']).toBe('9999');
    expect(loaded.merged['AUTH_MODE']).toBe('token');
    expect(loaded.merged['GITHUB_TOKEN']).toBe('from-dotenv');
    expect(loaded.merged['EXTRA']).toBe('shell');
  });

  it('renders a parseable .env template', () => {
    const content = renderEnvTemplate({ port: 8787, db: './agentfactory.db', authMode: 'token' });
    const parsed = parseDotEnv(content);
    expect(parsed).toEqual({
      PORT: '8787',
      AUTH_MODE: 'token',
      AGENTFACTORY_DB: './agentfactory.db',
    });
  });
});
