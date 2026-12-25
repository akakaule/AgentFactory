// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { commandPreview, engineOffNote, reviewerOffNote, describeProfile, nextEngine } from '../../client/src/agentModelMeta.js';
import type { EngineSettings } from '../../client/src/types.js';

const ON = { enabled: true };
const OFF = { enabled: false };

describe('agent model meta: three engines', () => {
  it('previews the Antigravity runner flags and labels the engine', () => {
    expect(commandPreview({ engine: 'antigravity', model: 'gemini-4-neon', effort: 'high' })).toBe('agy acp --model gemini-4-neon --effort high');
    expect(describeProfile({ engine: 'antigravity', model: 'gemini-4-neon' }, [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }])).toBe('Antigravity · Gemini 4 Neon');
  });

  it('names the engine a switched-off step falls back to, in board order', () => {
    const engines: EngineSettings = { claude: OFF, codex: ON, antigravity: ON };
    expect(engineOffNote('claude', engines)).toContain('runs on Codex');
    expect(engineOffNote('antigravity', { claude: ON, codex: ON, antigravity: OFF })).toContain('runs on Claude');
    expect(engineOffNote('codex', { claude: OFF, codex: OFF, antigravity: OFF })).toContain('All engines are switched off');
    expect(engineOffNote('codex', engines)).toBeNull();
  });

  it('treats an engine missing from an older board as off', () => {
    const old = { claude: ON, codex: ON } as unknown as EngineSettings;
    expect(engineOffNote('antigravity', old)).toContain('runs on Claude');
    expect(reviewerOffNote([{ engine: 'antigravity' }, { engine: 'codex' }], 0, old)).toContain('Codex');
  });

  it('cycles through every engine when suggesting the next reviewer', () => {
    expect(nextEngine('claude')).toBe('codex');
    expect(nextEngine('codex')).toBe('antigravity');
    expect(nextEngine('antigravity')).toBe('claude');
  });
});
