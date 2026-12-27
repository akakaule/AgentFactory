import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { parseConfig, loadConfig, MissingConfigError } from '../src/config.js';

describe('watcher config', () => {
  it('applies defaults', () => {
    const c = parseConfig({ db: './x.db', workspaces: ['default'] });
    expect(c).toMatchObject({
      name: 'watcher',
      pollSeconds: 60,
      postMergeChecks: false,
      createPullRequests: true,
      draftPullRequests: false,
      maxBackoffSeconds: 900,
      github: { tokenEnv: 'GITHUB_TOKEN', apiBase: 'https://api.github.com' },
      azdo: { patEnv: 'AZDO_PAT', apiVersion: '7.1' },
    });
    expect(parseConfig({ db: './x.db', draftPullRequests: true }).draftPullRequests).toBe(true);
  });
  it('github token commands: none by default, a 50-minute cache, argv must not be empty', () => {
    const c = parseConfig({ db: './x.db' });
    expect(c.github.tokenCommands).toEqual({});
    expect(c.github.tokenCommandTtlSeconds).toBe(3000);
    expect(parseConfig({ db: 'x', github: { tokenCommands: { nimbus: ['/home/u/bin/github-app-token.sh'] } } }).github.tokenCommands)
      .toEqual({ nimbus: ['/home/u/bin/github-app-token.sh'] });
    expect(() => parseConfig({ db: 'x', github: { tokenCommands: { nimbus: [] } } })).toThrow();
  });

  it('requires db, and at least one workspace WHEN the field is present', () => {
    expect(() => parseConfig({ workspaces: ['a'] })).toThrow(); // missing db
    expect(() => parseConfig({ db: 'x', workspaces: [] })).toThrow(); // present but empty
  });
  it('db/board XOR: accepts board-only, rejects both, rejects neither (#46)', () => {
    expect(parseConfig({ board: { url: 'http://board:8787', tokenEnv: 'AF_WATCHER' } }).board?.url).toBe('http://board:8787');
    expect(() => parseConfig({ db: 'x', board: { url: 'http://b' } })).toThrow(/exactly one/);
    expect(() => parseConfig({})).toThrow(/exactly one/);
  });
  it('accepts repoPathOverrides', () => {
    expect(parseConfig({ board: { url: 'http://b' }, repoPathOverrides: { default: '/clones/x' } }).repoPathOverrides).toEqual({ default: '/clones/x' });
  });
  it('allows omitting workspaces (opt-out: serve all) and defaults excludeWorkspaces to []', () => {
    const c = parseConfig({ db: 'x' });
    expect(c.workspaces).toBeUndefined();
    expect(c.excludeWorkspaces).toEqual([]);
  });
  it('accepts an excludeWorkspaces opt-out list', () => {
    expect(parseConfig({ db: 'x', excludeWorkspaces: ['agent-demo'] }).excludeWorkspaces).toEqual(['agent-demo']);
  });
  it('rejects unknown provider keys (strict blocks typos)', () => {
    expect(() => parseConfig({ db: 'x', workspaces: ['a'], github: { token: 'inline-secret' } })).toThrow();
  });
  it('loadConfig reads via the injected reader', () => {
    const c = loadConfig('watcher.config.json', () => JSON.stringify({ db: './db', workspaces: ['w'], pollSeconds: 30 }));
    expect(c.pollSeconds).toBe(30);
  });
});

describe('a watcher whose config file is not there', () => {
  const failingWith = (code: string) => (path: string): string => {
    throw Object.assign(new Error(`${code}: cannot read '${path}'`), { code });
  };

  it('names the file and says how to make one, instead of starting on settings nobody chose', () => {
    const load = (): unknown => loadConfig('/srv/af/watcher.config.json', failingWith('ENOENT'));
    expect(load).toThrow(MissingConfigError);
    expect(load).toThrow('/srv/af/watcher.config.json');
    expect(load).toThrow('npm run init');
    expect(load).toThrow('packages/watcher/watcher.config.example.json');
  });

  it('points a machine that lost its file in a pull at the way to bring it back', () => {
    expect(() => loadConfig('/srv/af/watcher.config.json', failingWith('ENOENT'))).toThrow('docs/versioning.md');
  });

  it('names that way back before setup, whose starter config serves every workspace', () => {
    let message = '';
    try {
      loadConfig('/srv/af/watcher.config.json', failingWith('ENOENT'));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message.indexOf('docs/versioning.md')).toBeGreaterThan(-1);
    expect(message.indexOf('docs/versioning.md')).toBeLessThan(message.indexOf('npm run init'));
    expect(message).toContain('every workspace');
  });

  it('passes any other read error on as it is', () => {
    const load = (): unknown => loadConfig('/srv/af/watcher.config.json', failingWith('EACCES'));
    expect(load).toThrow(/EACCES/);
    expect(load).not.toThrow(MissingConfigError);
  });
});

describe('the example watcher config in the repo', () => {
  const examplePath = fileURLToPath(new URL('../watcher.config.example.json', import.meta.url));

  it('is a valid config on the local database that serves every workspace', () => {
    const c = loadConfig(examplePath, (p) => readFileSync(p, 'utf8'));
    expect(c.db).toBe('./agentfactory.db');
    expect(c.board).toBeUndefined();
    expect(c.workspaces).toBeUndefined();
    expect(c.excludeWorkspaces).toEqual([]);
  });

  it('spells out defaults only, so a copy of it runs like a config with nothing but the database', () => {
    const raw = JSON.parse(readFileSync(examplePath, 'utf8')) as Record<string, unknown>;
    expect(raw.draftPullRequests).toBe(false);
    const c = loadConfig(examplePath, (p) => readFileSync(p, 'utf8'));
    expect(c).toEqual(parseConfig({ db: './agentfactory.db' }));
  });
});
