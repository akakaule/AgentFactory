import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { boardSchema, xorDbBoard, resolveBoardToken, assertAbsoluteOverrides, sanitizeSessionEnv } from '../src/boardConfig.js';

describe('resolveBoardToken', () => {
  it('prefers the inline token', () => {
    expect(resolveBoardToken({ token: 'inline', tokenEnv: 'X' }, { X: 'from-env' })).toBe('inline');
  });

  it('falls back to the named env var, then the AGENTFACTORY_TOKEN default', () => {
    expect(resolveBoardToken({ tokenEnv: 'MY_TOKEN' }, { MY_TOKEN: 'named' })).toBe('named');
    expect(resolveBoardToken({}, { AGENTFACTORY_TOKEN: 'conventional' })).toBe('conventional');
  });

  it('trims and treats blank as missing', () => {
    expect(resolveBoardToken({ token: '  padded  ' }, {})).toBe('padded');
    expect(() => resolveBoardToken({ token: '  ' }, {})).toThrow(/AGENTFACTORY_TOKEN/);
  });

  it('throws naming the env var it looked for', () => {
    expect(() => resolveBoardToken({ tokenEnv: 'AF_DISPATCH' }, {})).toThrow(/AF_DISPATCH/);
    expect(() => resolveBoardToken({}, {}, 'dispatcher board token')).toThrow(/dispatcher board token/);
  });
});

describe('assertAbsoluteOverrides', () => {
  it('accepts absolute paths for the running platform', () => {
    const abs = process.platform === 'win32' ? 'C:\\clones\\shop' : '/clones/shop';
    expect(() => assertAbsoluteOverrides({ shop: abs }, 'dispatcher')).not.toThrow();
    expect(() => assertAbsoluteOverrides(undefined, 'dispatcher')).not.toThrow();
  });

  it('rejects relative paths, naming the workspace and supervisor', () => {
    expect(() => assertAbsoluteOverrides({ shop: './clone' }, 'watcher')).toThrow(/watcher.*shop.*\.\/clone/);
  });
});

describe('xorDbBoard', () => {
  const schema = z
    .object({ db: z.string().min(1).optional(), board: boardSchema.optional() })
    .superRefine(xorDbBoard);

  it('accepts exactly one of db / board', () => {
    expect(schema.safeParse({ db: './x.db' }).success).toBe(true);
    expect(schema.safeParse({ board: { url: 'http://b' } }).success).toBe(true);
  });

  it('rejects both and neither', () => {
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ db: './x.db', board: { url: 'http://b' } }).success).toBe(false);
  });

  it('boardSchema is strict — unknown keys rejected', () => {
    expect(schema.safeParse({ board: { url: 'http://b', tokn: 'typo' } }).success).toBe(false);
  });
});

describe('sanitizeSessionEnv', () => {
  it('strips AF_/AGENTFACTORY_ TOKEN vars, host PATs, extras, and optional GIT_CONFIG_* while keeping non-token names', () => {
    const base = {
      PATH: '/usr/bin',
      AF_DISPATCHER_TOKEN: 'd',
      AF_WORKER_TOKEN: 'w',
      AGENTFACTORY_INTAKE_TOKEN: 'i',
      AF_TOKEN: 't',
      af_token_v2: 'v2',
      AgentFactory_Foo_Token_Bar: 'fb',
      AF_TOKENS_PER_DAY: '10',
      AF_MYTOKEN: 'keep',
      AGENTFACTORY_GIT_PAT_WS: 'pat',
      CUSTOM_TOK: 'extra',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.x.extraheader',
      GIT_CONFIG_VALUE_0: 'v',
    };
    expect(resolveBoardToken({ tokenEnv: 'AF_DISPATCHER_TOKEN' }, base)).toBe('d');
    const worker = sanitizeSessionEnv(base, { extraStrip: ['CUSTOM_TOK', undefined] });
    for (const k of ['AF_DISPATCHER_TOKEN', 'AF_WORKER_TOKEN', 'AGENTFACTORY_INTAKE_TOKEN', 'AF_TOKEN', 'af_token_v2', 'AgentFactory_Foo_Token_Bar', 'AGENTFACTORY_GIT_PAT_WS', 'CUSTOM_TOK']) {
      expect(worker[k]).toBeUndefined();
    }
    expect(worker['PATH']).toBe('/usr/bin');
    expect(worker['AF_TOKENS_PER_DAY']).toBe('10');
    expect(worker['AF_MYTOKEN']).toBe('keep');
    expect(worker['GIT_CONFIG_COUNT']).toBe('1');

    const review = sanitizeSessionEnv(base, { extraStrip: ['custom_tok'], stripGitConfig: true });
    expect(review['GIT_CONFIG_COUNT']).toBeUndefined();
    expect(review['GIT_CONFIG_KEY_0']).toBeUndefined();
    expect(review['GIT_CONFIG_VALUE_0']).toBeUndefined();
    expect(review['AF_TOKENS_PER_DAY']).toBe('10');
  });

  it('keeps the board\'s notification settings from a session, so a board it starts sends nothing to the real address', () => {
    const env = sanitizeSessionEnv({ PATH: '/usr/bin', AF_NOTIFY_WEBHOOKS: 'http://127.0.0.1:1/hook', AF_NOTIFY_EVENTS: 'blocked', af_notify_board_url: 'http://board' });
    expect(env).toEqual({ PATH: '/usr/bin' });
  });
});
