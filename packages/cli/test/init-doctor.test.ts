import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { openCore } from '@agentfactory/core';
import { runDoctor } from '../src/commands/doctor.js';
import { buildWatcherConfig, runInit, type InitPrompter } from '../src/commands/init.js';
import { DEFAULT_CONFIG_FILES } from '../src/manifest.js';
import { SUPERVISOR_NAMES } from '../src/types.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** True when git sees REPO_ROOT as a checkout of its own. CI builds from a tree without `.git`. */
function isOwnCheckout(): boolean {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return realpathSync.native(top) === realpathSync.native(REPO_ROOT);
  } catch {
    return false;
  }
}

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

  it('a first setup runs the watcher and writes its starter config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-init-watcher-'));
    temps.push(dir);

    await runInit({
      rootDir: dir,
      yes: true,
      db: './af.db',
      authMode: 'none',
      tools: { git: '/usr/bin/git', claude: null, codex: null, agy: null },
      env: {},
      log: () => {},
    });

    const manifest = JSON.parse(readFileSync(join(dir, 'agentfactory.json'), 'utf8')) as {
      services: { watcher: { enabled: boolean; config: string } };
    };
    expect(manifest.services.watcher).toEqual({ enabled: true, config: 'watcher.config.json' });
    expect(JSON.parse(readFileSync(join(dir, 'watcher.config.json'), 'utf8'))).toEqual({
      db: './af.db',
      pollSeconds: 60,
      postMergeChecks: false,
    });
  });

  it('setup leaves the watcher off where the stack config turned it off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-init-watcher-off-'));
    temps.push(dir);
    writeFileSync(
      join(dir, 'agentfactory.json'),
      JSON.stringify({ version: 1, services: { web: { enabled: true }, watcher: { enabled: false } } }),
      'utf8',
    );

    await runInit({
      rootDir: dir,
      yes: true,
      tools: { git: '/usr/bin/git', claude: null, codex: null, agy: null },
      env: {},
      log: () => {},
    });

    const manifest = JSON.parse(readFileSync(join(dir, 'agentfactory.json'), 'utf8')) as {
      services: { watcher: { enabled: boolean } };
    };
    expect(manifest.services.watcher.enabled).toBe(false);
    expect(existsSync(join(dir, 'watcher.config.json'))).toBe(false);
  });

  it('setup keeps the watcher config a machine already has', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cli-init-watcher-keep-'));
    temps.push(dir);
    const own = '{ "db": "./af.db", "excludeWorkspaces": ["sandbox"], "pollSeconds": 45 }\n';
    writeFileSync(join(dir, 'watcher.config.json'), own, 'utf8');

    const res = await runInit({
      rootDir: dir,
      yes: true,
      db: './af.db',
      tools: { git: '/usr/bin/git', claude: null, codex: null, agy: null },
      env: {},
      log: () => {},
    });

    expect(readFileSync(join(dir, 'watcher.config.json'), 'utf8')).toBe(own);
    expect(res.skippedFiles).toContain(join(dir, 'watcher.config.json'));
  });
});

describe('the supervisor configs are a machine\'s own files', () => {
  it('every supervisor has the example config the doctor points at', () => {
    for (const sup of SUPERVISOR_NAMES) {
      expect(existsSync(join(REPO_ROOT, `packages/${sup}/${sup}.config.example.json`)), `${sup} example`).toBe(true);
    }
  });

  it('the watcher example holds the settings setup writes', () => {
    const example = JSON.parse(readFileSync(join(REPO_ROOT, 'packages/watcher/watcher.config.example.json'), 'utf8')) as unknown;
    expect(example).toMatchObject(buildWatcherConfig('./agentfactory.db'));
  });

  // `git check-ignore` passes only for a path that an ignore rule matches and that is not tracked.
  it.skipIf(!isOwnCheckout())('git ignores every one of them, so a machine that edits one still builds clean', () => {
    for (const file of Object.values(DEFAULT_CONFIG_FILES)) {
      const ignored = (): unknown => execFileSync('git', ['check-ignore', '-q', file], { cwd: REPO_ROOT, stdio: 'ignore' });
      expect(ignored, `${file} is tracked or not ignored`).not.toThrow();
    }
  });
});
