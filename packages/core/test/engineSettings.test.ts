import { describe, it, expect } from 'vitest';
import { openCore } from '../src/index.js';
import { resolveEngine, normalizeEngineSettings } from '../src/engineSettings.js';

const ON = { enabled: true };
const OFF = { enabled: false };

describe('engine settings (board-wide engine availability)', () => {
  it('defaults to Claude and Codex enabled, Antigravity off, and merges partial updates', () => {
    const core = openCore(':memory:');
    expect(core.getEngineSettings()).toEqual({ claude: ON, codex: ON, antigravity: OFF });

    expect(core.setEngineSettings({ codex: OFF })).toEqual({ claude: ON, codex: OFF, antigravity: OFF });
    // a later partial update leaves the untouched engines as they were
    expect(core.setEngineSettings({ claude: OFF, antigravity: ON })).toEqual({ claude: OFF, codex: OFF, antigravity: ON });
    expect(core.getEngineSettings()).toEqual({ claude: OFF, codex: OFF, antigravity: ON });
  });

  it('keeps Antigravity off for a board stored before the engine existed', () => {
    const core = openCore(':memory:');
    core.setKv('engine_settings', JSON.stringify({ claude: ON, codex: OFF }));
    expect(core.getEngineSettings()).toEqual({ claude: ON, codex: OFF, antigravity: OFF });
  });

  it('ignores unknown engines and non-boolean values; malformed stored JSON reads as the defaults', () => {
    const core = openCore(':memory:');
    expect(core.setEngineSettings({ gemini: OFF, codex: { enabled: 'no' } })).toEqual({ claude: ON, codex: ON, antigravity: OFF });
    core.setKv('engine_settings', '{not json');
    expect(core.getEngineSettings()).toEqual({ claude: ON, codex: ON, antigravity: OFF });
    expect(normalizeEngineSettings(null)).toEqual({ claude: ON, codex: ON, antigravity: OFF });
  });

  it('resolveEngine: configured when enabled, else the first other enabled engine, else null', () => {
    expect(resolveEngine('codex', { claude: ON, codex: ON, antigravity: OFF })).toBe('codex');
    expect(resolveEngine('codex', { claude: ON, codex: OFF, antigravity: OFF })).toBe('claude');
    expect(resolveEngine('claude', { claude: OFF, codex: ON, antigravity: OFF })).toBe('codex');
    expect(resolveEngine('claude', { claude: OFF, codex: OFF, antigravity: OFF })).toBeNull();
    expect(resolveEngine('antigravity', { claude: ON, codex: ON, antigravity: ON })).toBe('antigravity');
    expect(resolveEngine('antigravity', { claude: OFF, codex: ON, antigravity: OFF })).toBe('codex');
    expect(resolveEngine('claude', { claude: OFF, codex: OFF, antigravity: ON })).toBe('antigravity');
  });

  it('resolveEngine tolerates a settings object missing an engine (an older board): missing reads as off', () => {
    const old = { claude: ON, codex: OFF } as unknown as Parameters<typeof resolveEngine>[1];
    expect(resolveEngine('antigravity', old)).toBe('claude');
    expect(resolveEngine('codex', old)).toBe('claude');
  });

  it('never bumps the board version (app_kv sits outside the change signal)', () => {
    const core = openCore(':memory:');
    const before = core.getVersion();
    core.setEngineSettings({ codex: OFF });
    expect(core.getVersion()).toBe(before);
  });
});
