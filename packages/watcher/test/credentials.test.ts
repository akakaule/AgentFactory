import { describe, it, expect } from 'vitest';
import { perWorkspaceEnvVar, resolveCredential, sanitizeTokenCommandEnv } from '../src/credentials.js';

describe('perWorkspaceEnvVar', () => {
  it('appends the sanitized, uppercased workspace slug to the base var', () => {
    expect(perWorkspaceEnvVar('AZDO_PAT', 'kl-disconfiguration')).toBe('AZDO_PAT_KL_DISCONFIGURATION');
    expect(perWorkspaceEnvVar('GITHUB_TOKEN', 'agentfactory')).toBe('GITHUB_TOKEN_AGENTFACTORY');
  });

  it('collapses runs of non-alphanumerics to a single underscore, no leading/trailing', () => {
    expect(perWorkspaceEnvVar('AZDO_PAT', 'kl.ce-adapter')).toBe('AZDO_PAT_KL_CE_ADAPTER');
    expect(perWorkspaceEnvVar('AZDO_PAT', '-weird--slug-')).toBe('AZDO_PAT_WEIRD_SLUG');
  });
});

describe('resolveCredential', () => {
  it('prefers the per-workspace var over the shared base var', () => {
    const env = { AZDO_PAT: 'shared', AZDO_PAT_KL_DIS: 'per-ws' };
    expect(resolveCredential(env, 'AZDO_PAT', 'kl-dis').token).toBe('per-ws');
  });

  it('falls back to the shared base var when no per-workspace var is set', () => {
    const env = { AZDO_PAT: 'shared' };
    expect(resolveCredential(env, 'AZDO_PAT', 'kl-dis').token).toBe('shared');
  });

  it('returns null when neither is set (provider then sends no auth header)', () => {
    const r = resolveCredential({}, 'AZDO_PAT', 'kl-dis');
    expect(r.token).toBeNull();
    expect(r.envVar).toBe('AZDO_PAT_KL_DIS'); // still reports what to set
    expect(r.base).toBe('AZDO_PAT');
  });

  it('prefers the stored (UI-set) PAT over both env vars', () => {
    const env = { AZDO_PAT: 'shared', AZDO_PAT_KL_DIS: 'per-ws' };
    expect(resolveCredential(env, 'AZDO_PAT', 'kl-dis', 'stored-pat').token).toBe('stored-pat');
  });

  it('falls back to the env chain when no PAT is stored (null / undefined)', () => {
    const env = { AZDO_PAT_KL_DIS: 'per-ws' };
    expect(resolveCredential(env, 'AZDO_PAT', 'kl-dis', null).token).toBe('per-ws');
    expect(resolveCredential(env, 'AZDO_PAT', 'kl-dis', undefined).token).toBe('per-ws');
  });
});

describe('sanitizeTokenCommandEnv', () => {
  it('strips board supervisor tokens and unrelated PAT env vars while preserving custom user env', () => {
    const clean = sanitizeTokenCommandEnv(
      {
        PATH: '/usr/bin',
        HOME: '/home/me',
        GITHUB_APP_ID: '12345',
        CUSTOM_HELPER_VAR: 'keep-me',
        AGENTFACTORY_TOKEN: 'sup-tok',
        AGENTFACTORY_SUPERVISOR_TOKEN: 'sup-tok-2',
        MY_BOARD_TOKEN: 'custom-board-tok',
        GITHUB_TOKEN: 'gh-shared',
        GITHUB_TOKEN_SHOP: 'gh-shop',
        GH_TOKEN: 'gh-cli',
        AZDO_PAT: 'ado-shared',
        AZDO_PAT_SHOP: 'ado-shop',
        CUSTOM_GH_TOK_WS: 'custom-gh',
        CUSTOM_AZDO_PAT_WS: 'custom-ado',
        AGENTFACTORY_GIT_PAT_X: 'git-pat',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.x.extraheader',
        GIT_CONFIG_VALUE_0: 'Authorization: Basic abc',
      },
      {
        board: { tokenEnv: 'MY_BOARD_TOKEN' },
        github: { tokenEnv: 'CUSTOM_GH_TOK' },
        azdo: { patEnv: 'CUSTOM_AZDO_PAT' },
      },
    );
    expect(clean).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/me',
      GITHUB_APP_ID: '12345',
      CUSTOM_HELPER_VAR: 'keep-me',
    });
  });
});
