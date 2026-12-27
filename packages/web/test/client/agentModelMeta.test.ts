// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { commandPreview, engineOffNote, planStageNote, reviewerOffNote, describeProfile, nextEngine } from '../../client/src/agentModelMeta.js';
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

  it('reviewerOffNote hedges only for a single config-file reviewer when another engine is on', () => {
    const codexOff: EngineSettings = { claude: ON, codex: OFF, antigravity: OFF };
    const allOff: EngineSettings = { claude: OFF, codex: OFF, antigravity: OFF };
    expect(reviewerOffNote([{ engine: 'codex' }], 0, codexOff, [], true))
      .toBe('Codex is switched off: the config file decides whether another engine takes over or reviews wait.');
    expect(reviewerOffNote([{ engine: 'codex' }], 0, codexOff, [], false))
      .toBe('Codex is switched off: no reviewer can run, so reviews wait.');
    expect(reviewerOffNote([{ engine: 'codex' }], 0, allOff, [], true))
      .toBe('Codex is switched off: no reviewer can run, so reviews wait.');
    expect(reviewerOffNote([{ engine: 'codex' }, { engine: 'claude' }], 0, { claude: OFF, codex: OFF, antigravity: ON }, [], true))
      .toBe('Codex is switched off: no reviewer can run, so reviews wait.');
  });

  it('planStageNote says "same as Spec" only when Plan really matches Spec', () => {
    const cat = [{ id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' }, { id: 'claude-opus-5-5', label: 'Opus 5.5' }];
    const d1 = { a: { kind: 'dispatcher' as const, at: 't', roles: { stages: { description: { engine: 'claude' as const }, plan: { engine: 'codex' as const } } } },
      b: { kind: 'dispatcher' as const, at: 't', roles: { stages: { description: { engine: 'claude' as const }, plan: { engine: 'claude' as const } } } } };
    expect(planStageNote({}, d1, cat)).toBe('Plan stage (legacy): from the config files · varies by supervisor.');
    expect(planStageNote({ stages: { plan: { engine: 'claude', model: 'claude-opus-5-5' }, description: { engine: 'claude', model: 'claude-opus-5-5' } } }, {}, cat))
      .toBe('Plan stage (legacy): same as Spec.');
    expect(planStageNote({}, { d: { kind: 'dispatcher', at: 't', roles: { stages: {
      description: { engine: 'claude' }, plan: { engine: 'claude', extraArgs: ['--verbose'] },
    } } } }, cat)).toBe('Plan stage (legacy): Claude · default model · --verbose (from dispatcher.config.json · d).');
    expect(planStageNote({ stages: { plan: { engine: 'claude' }, description: { engine: 'codex' } } }, {}, cat))
      .toBe('Plan stage (legacy): Claude · no model set on the board (set on board).');
    expect(planStageNote({ stages: { plan: { engine: 'claude', effort: 'high' }, description: { engine: 'codex' } } }, {}, cat))
      .toBe('Plan stage (legacy): Claude · no model set on the board · high (set on board).');
  });
});
