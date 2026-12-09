import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openCore } from '@agentfactory/core';
import { runDoctor } from '../src/commands/doctor.js';
import { runInit, type InitPrompter } from '../src/commands/init.js';

describe('init and doctor', () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('scaffolds manifest, supervisor configs, and .env in --yes mode without clobbering existing files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-init-'));
    temps.push(dir);
    writeFileSync(join(dir, 'dispatcher.config.json'), '{"db":"./keep-me.db"}\n', 'utf8');

    const logs: string[] = [];
    const res = await runInit({
      rootDir: dir,
      yes: true,
      port: 8801,
      db: './af.db',
      authMode: 'none',
      tools: { git: '/usr/bin/git', claude: null, codex: '/usr/bin/codex', agy: null },
      env: {},
      log: (l) => logs.push(l),
    });

    expect(existsSync(join(dir, 'agentfactory.json'))).toBe(true);
    expect(existsSync(join(dir, '.env'))).toBe(true);
    expect(existsSync(join(dir, 'reviewer.config.json'))).toBe(true);
    // Existing dispatcher config was preserved
    expect(JSON.parse(readFileSync(join(dir, 'dispatcher.config.json'), 'utf8'))).toEqual({
      db: './keep-me.db',
    });
    expect(res.skippedFiles).toContain(join(dir, 'dispatcher.config.json'));
    // Reviewer config adapted to detected codex CLI
    const revCfg = JSON.parse(readFileSync(join(dir, 'reviewer.config.json'), 'utf8')) as {
      engine: string;
      db: string;
    };
    expect(revCfg.engine).toBe('codex');
    expect(revCfg.db).toBe('./af.db');
  });

  it('mints a human board login token during interactive init when token auth is chosen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-init-token-'));
    temps.push(dir);

    const askAnswers = ['./token-test.db', '8787', 'dev@example.com', 'Dev'];
    const confirmAnswers = [
      true,  // token auth
      false, // dispatcher
      false, // reviewer
      false, // watcher
      false, // intake
      true,  // write .env
      true,  // mint token now
    ];
    let askIdx = 0;
    let confirmIdx = 0;
    const prompter: InitPrompter = {
      async ask(_q, def) {
        return askAnswers[askIdx++] ?? def;
      },
      async confirm(_q, def) {
        return confirmAnswers[confirmIdx++] ?? def;
      },
      close() {},
    };

    const res = await runInit({
      rootDir: dir,
      prompter,
      tools: { git: '/usr/bin/git', claude: '/usr/bin/claude', codex: null, agy: null },
      env: {},
      log: () => {},
    });

    expect(res.mintedToken).toBeTruthy();
    const core = openCore(join(dir, 'token-test.db'));
    const authed = core.authenticateToken(res.mintedToken!);
    expect(authed).not.toBeNull();
    expect(authed?.isService).toBe(false);
    expect(authed?.email).toBe('dev@example.com');
    expect(authed?.displayName).toBe('Dev');
  });

  it('doctor detects old Node, missing intake API key, and DB mismatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-doctor-'));
    temps.push(dir);
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    writeFileSync(
      join(dir, 'agentfactory.json'),
      JSON.stringify({
        version: 1,
        db: './board.db',
        port: 8787,
        authMode: 'none',
        dev: true,
        services: {
          web: { enabled: true },
          dispatcher: { enabled: true, config: 'dispatcher.config.json' },
          reviewer: { enabled: false },
          watcher: { enabled: false },
          intake: { enabled: true, config: 'intake.config.json' },
        },
      }),
      'utf8',
    );
    writeFileSync(join(dir, 'dispatcher.config.json'), JSON.stringify({ db: './other.db' }), 'utf8');
    writeFileSync(
      join(dir, 'intake.config.json'),
      JSON.stringify({ db: './board.db', provider: { name: 'jev', apiKeyEnv: 'TYPESAFE_API_KEY' } }),
      'utf8',
    );

    const report = await runDoctor({
      rootDir: dir,
      nodeVersion: 'v22.0.0',
      probePort: false,
      env: {},
      tools: { git: '/usr/bin/git', claude: '/usr/bin/claude', codex: null, agy: null },
      log: () => {},
    });

    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.id === 'node')?.status).toBe('fail');
    expect(report.checks.find((c) => c.id === 'config:dispatcher')?.status).toBe('warn');
    expect(report.checks.find((c) => c.id === 'creds:intake')?.status).toBe('fail');
  });

  it('doctor passes cleanly when prerequisites and configs are valid', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-doctor-ok-'));
    temps.push(dir);
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    writeFileSync(
      join(dir, 'agentfactory.json'),
      JSON.stringify({
        version: 1,
        db: './agentfactory.db',
        port: 8787,
        authMode: 'none',
        dev: true,
        services: {
          web: { enabled: true },
          dispatcher: { enabled: true, config: 'dispatcher.config.json' },
          reviewer: { enabled: false },
          watcher: { enabled: false },
          intake: { enabled: false },
        },
      }),
      'utf8',
    );
    writeFileSync(join(dir, 'dispatcher.config.json'), JSON.stringify({ db: './agentfactory.db' }), 'utf8');

    const lines: string[] = [];
    const report = await runDoctor({
      rootDir: dir,
      nodeVersion: 'v26.13.1',
      probePort: false,
      json: true,
      env: {},
      tools: { git: '/usr/bin/git', claude: '/usr/bin/claude', codex: null, agy: null },
      log: (l) => lines.push(l),
    });

    expect(report.ok).toBe(true);
    const parsedJson = JSON.parse(lines.join('\n')) as { ok: boolean; checks: unknown[] };
    expect(parsedJson.ok).toBe(true);
    expect(parsedJson.checks.length).toBeGreaterThan(0);
  });
});
