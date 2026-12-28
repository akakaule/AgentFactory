import { describe, it, expect } from 'vitest';
import { chooseModelForQuota, normalizeModelId, sameModel, type QuotaChoice, type QuotaChoiceInput } from '../src/quotaChoice.js';
import { profileFromArgs, stripModelArgs } from '../src/agentModels.js';
import type { AgentEngine, EngineSettings } from '../src/engineSettings.js';
import type { ModelProfile } from '../src/agentModels.js';
import type { QuotaEntry, QuotaWindow } from '../src/quota.js';

const NOW = Date.UTC(2026, 11, 28, 9, 0);
const iso = (offsetMin: number) => new Date(NOW + offsetMin * 60_000).toISOString();

const ALL_ON: EngineSettings = { claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: true } };
const ALL_AVAIL = new Set<AgentEngine>(['claude', 'codex', 'antigravity']);

const entry = (
  engine: AgentEngine,
  windows: QuotaWindow[],
  over: Partial<QuotaEntry> = {},
): QuotaEntry => ({
  host: 'pc1',
  engine,
  state: 'ok',
  error: null,
  readAt: iso(-5),
  freshUntil: iso(25),
  allowed: null,
  windows,
  ...over,
});

const win = (pool: string, usedPercent: number, resetsAt: string | null = iso(60), minutes = 10080): QuotaWindow => ({
  pool, minutes, usedPercent, resetsAt,
});

const GEMINI: ModelProfile = { engine: 'antigravity', model: 'gemini-4-neon', effort: 'high' };
const OPUS: ModelProfile = { engine: 'claude', model: 'claude-opus-5-6', effort: 'high' };
const SONNET: ModelProfile = { engine: 'claude', model: 'claude-sonnet-5-6' };
const FABLE: ModelProfile = { engine: 'claude', model: 'claude-fable-5-2' };
const AGY_OPUS: ModelProfile = { engine: 'antigravity', model: 'claude-opus-5-6-high' };
const CODEX: ModelProfile = { engine: 'codex', model: 'gpt-6.3-astra', effort: 'medium' };

const base = (over: Partial<QuotaChoiceInput> = {}): QuotaChoiceInput => ({
  role: 'worker',
  configured: [GEMINI],
  engines: ALL_ON,
  available: ALL_AVAIL,
  entries: [],
  host: 'pc1',
  fallbacks: [OPUS, CODEX],
  exclude: [],
  now: NOW,
  ...over,
});

describe('normalizeModelId and sameModel', () => {
  it.each([
    ['claude-opus-5-6', 'claude-opus-5-6'],
    ['claude-opus-5-6-high', 'claude-opus-5-6'],
    ['claude-opus-5-6[1m]', 'claude-opus-5-6'],
    ['anthropic/claude_opus_5.6-xhigh', 'claude-opus-5-6'],
    ['gemini-4-neon-max', 'gemini-4-neon'],
    ['gpt-6.3-astra-20261201', 'gpt-6-3-astra'],
  ])('normalizes %s to %s', (raw, expected) => {
    expect(normalizeModelId(raw)).toBe(expected);
  });

  it.each<[string, ModelProfile, ModelProfile, boolean]>([
    ['same model across programs ignoring effort', OPUS, AGY_OPUS, true],
    ['same model with context window tag', { engine: 'claude', model: 'claude-opus-5-6[1m]', effort: 'low' }, OPUS, true],
    ['different models on same engine', OPUS, SONNET, false],
    ['unset model equals any model on same engine', { engine: 'claude' }, OPUS, true],
    ['unset model equals unset model on same engine', { engine: 'claude' }, { engine: 'claude' }, true],
    ['unset model differs from another engine', { engine: 'claude' }, CODEX, false],
    ['bare family name opus matches versioned claude-opus-5-6', { engine: 'claude', model: 'opus' }, OPUS, true],
    ['bare family name sonnet matches across programs', { engine: 'claude', model: 'sonnet' }, { engine: 'antigravity', model: 'claude-sonnet-5-6-high' }, true],
    ['bare family name opus does not match sonnet', { engine: 'claude', model: 'opus' }, SONNET, false],
    ['unset claude matches Claude model on Antigravity', { engine: 'claude' }, AGY_OPUS, true],
    ['unset codex matches GPT model on Antigravity', { engine: 'codex' }, { engine: 'antigravity', model: 'gpt-6.3-astra' }, true],
    ['unset claude does not match Gemini on Antigravity', { engine: 'claude' }, GEMINI, false],
    ['unset antigravity matches Claude model (can be anything)', { engine: 'antigravity' }, OPUS, true],
    ['unset antigravity matches Codex model (can be anything)', { engine: 'antigravity' }, CODEX, true],
  ])('%s', (_name, a, b, expected) => {
    expect(sameModel(a, b)).toBe(expected);
  });

  it('parses and strips inline --config= and -c= Codex model and effort flags', () => {
    const args = ['--config=model="gpt-6.3-astra"', '--config=model_reasoning_effort=high', '-c=model=gpt-6-sol', '-c=model_reasoning_effort="low"', '--yolo'];
    expect(profileFromArgs('codex', ['--config=model="gpt-6.3-astra"', '--config=model_reasoning_effort=high'], [])).toEqual({
      engine: 'codex', model: 'gpt-6.3-astra', effort: 'high',
    });
    expect(stripModelArgs('codex', args)).toEqual(['--yolo']);
  });
});

describe('chooseModelForQuota table', () => {
  const rows: Array<[string, Partial<QuotaChoiceInput>, (res: QuotaChoice) => void]> = [
    [
      'model out before start, list has a usable model -> starts on first usable one',
      {
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(99))])],
        fallbacks: [OPUS, CODEX],
      },
      (res) => expect(res).toMatchObject({
        kind: 'run',
        profiles: [OPUS],
        switchedFrom: { profile: GEMINI, pool: 'Gemini Models', resetsAt: iso(99) },
      }),
    ],
    [
      'out, fallback list empty -> waits without burning an attempt',
      {
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(99))])],
        fallbacks: [],
      },
      (res) => expect(res).toMatchObject({
        kind: 'wait',
        engine: 'antigravity',
        pool: 'Gemini Models',
        resetsAt: iso(99),
      }),
    ],
    [
      'out, nothing usable in fallback list (all out or excluded) -> waits',
      {
        entries: [
          entry('antigravity', [win('Gemini Models', 100, iso(99))]),
          entry('claude', [win('all models', 100, iso(120))]),
        ],
        fallbacks: [OPUS, CODEX],
        exclude: [CODEX],
      },
      (res) => expect(res).toMatchObject({
        kind: 'wait',
        engine: 'antigravity',
        pool: 'Gemini Models',
        resetsAt: iso(99),
      }),
    ],
    [
      'reset passed -> normal model used again by itself',
      {
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(-1))], { freshUntil: iso(-1) })],
      },
      (res) => expect(res).toEqual({ kind: 'run', profiles: [GEMINI] }),
    ],
    [
      'new reading below 100% -> normal model used again by itself',
      {
        entries: [entry('antigravity', [win('Gemini Models', 42, iso(99))])],
      },
      (res) => expect(res).toEqual({ kind: 'run', profiles: [GEMINI] }),
    ],
    [
      'quota unknown (missing entry) -> starts as today',
      { entries: [] },
      (res) => expect(res).toEqual({ kind: 'run', profiles: [GEMINI] }),
    ],
    [
      'quota unknown (error / state unknown) -> starts as today',
      {
        entries: [entry('antigravity', [win('Gemini Models', 100)], { state: 'unknown', error: 'timeout' })],
      },
      (res) => expect(res).toEqual({ kind: 'run', profiles: [GEMINI] }),
    ],
    [
      'reading older than 30 minutes -> unknown, never blocks',
      {
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(99))], { readAt: iso(-31), freshUntil: iso(99) })],
      },
      (res) => expect(res).toEqual({ kind: 'run', profiles: [GEMINI] }),
    ],
    [
      'another computer is out, this computer is unknown -> never blocks',
      {
        host: 'pc1',
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(99))], { host: 'pc2' })],
      },
      (res) => expect(res).toEqual({ kind: 'run', profiles: [GEMINI] }),
    ],
    [
      'host comparison is case-insensitive',
      {
        host: 'PC1',
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(99))], { host: 'pc1' })],
      },
      (res) => expect(res).toMatchObject({ kind: 'run', profiles: [OPUS] }),
    ],
    [
      'Codex allowed === false blocks even below 100%',
      {
        configured: [CODEX],
        entries: [entry('codex', [win('codex', 20, iso(90))], { allowed: false })],
        fallbacks: [OPUS],
      },
      (res) => expect(res).toMatchObject({
        kind: 'run',
        profiles: [OPUS],
        switchedFrom: { profile: CODEX, resetsAt: iso(90) },
      }),
    ],
    [
      'Antigravity Gemini pool 100% does not block Claude model on Antigravity',
      {
        configured: [GEMINI],
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(99)), win('Claude / GPT', 10, iso(99))])],
        fallbacks: [AGY_OPUS, CODEX],
      },
      (res) => expect(res).toMatchObject({ kind: 'run', profiles: [AGY_OPUS] }),
    ],
    [
      'Claude sub-model pool (Fable 100%) blocks Fable but not Opus',
      {
        configured: [FABLE],
        entries: [entry('claude', [win('all models', 12, iso(99)), win('Fable', 100, iso(99))])],
        fallbacks: [OPUS],
      },
      (res) => expect(res).toMatchObject({
        kind: 'run',
        profiles: [OPUS],
        switchedFrom: { profile: FABLE, pool: 'Fable' },
      }),
    ],
    [
      'candidate is same model as the other side (across programs, ignoring effort) -> skipped for next in list',
      {
        role: 'worker',
        configured: [GEMINI],
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(99))])],
        fallbacks: [AGY_OPUS, CODEX],
        exclude: [OPUS],
      },
      (res) => expect(res).toMatchObject({ kind: 'run', profiles: [CODEX] }),
    ],
    [
      'configured equal pair is left alone when normal model is not out',
      {
        role: 'review',
        configured: [OPUS],
        entries: [entry('claude', [win('all models', 10)])],
        exclude: [OPUS],
      },
      (res) => expect(res).toEqual({ kind: 'run', profiles: [OPUS] }),
    ],
    [
      'one of several reviewers is out -> the others review',
      {
        role: 'review',
        configured: [GEMINI, CODEX],
        isReviewerList: true,
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(99))])],
        fallbacks: [OPUS],
      },
      (res) => expect(res).toMatchObject({
        kind: 'run',
        profiles: [CODEX],
        skipped: [{ profile: GEMINI, pool: 'Gemini Models', resetsAt: iso(99) }],
      }),
    ],
    [
      'only reviewer (or all configured reviewers) out -> first usable fallback not matching author',
      {
        role: 'review',
        configured: [GEMINI],
        isReviewerList: false,
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(99))])],
        fallbacks: [AGY_OPUS, CODEX],
        exclude: [OPUS],
      },
      (res) => expect(res).toMatchObject({
        kind: 'run',
        profiles: [CODEX],
        switchedFrom: { profile: GEMINI, pool: 'Gemini Models', resetsAt: iso(99) },
      }),
    ],
    [
      'solo reviewer out and only fallback matches author -> review waits',
      {
        role: 'review',
        configured: [GEMINI],
        isReviewerList: false,
        entries: [entry('antigravity', [win('Gemini Models', 100, iso(99))])],
        fallbacks: [AGY_OPUS],
        exclude: [OPUS],
      },
      (res) => expect(res).toMatchObject({ kind: 'wait', engine: 'antigravity', pool: 'Gemini Models', resetsAt: iso(99) }),
    ],
    [
      'engine switched off by person -> today rule first, then quota of the engine it picked',
      {
        configured: [OPUS],
        engines: { claude: { enabled: false }, codex: { enabled: true }, antigravity: { enabled: true } },
        entries: [entry('codex', [win('codex', 100, iso(80))])],
        fallbacks: [OPUS, GEMINI],
      },
      (res) => expect(res).toMatchObject({
        kind: 'run',
        profiles: [GEMINI],
        engineFallbackFrom: 'claude',
        switchedFrom: { profile: { engine: 'codex' }, pool: 'codex', resetsAt: iso(80) },
      }),
    ],
    [
      'fallback whose program is not available in supervisor is skipped',
      {
        configured: [CODEX],
        engines: ALL_ON,
        available: new Set<AgentEngine>(['claude', 'codex']),
        entries: [entry('codex', [win('codex', 100, iso(80))])],
        fallbacks: [GEMINI, OPUS],
      },
      (res) => expect(res).toMatchObject({ kind: 'run', profiles: [OPUS] }),
    ],
    [
      'all engines switched off -> disabled',
      {
        engines: { claude: { enabled: false }, codex: { enabled: false }, antigravity: { enabled: false } },
      },
      (res) => expect(res).toEqual({ kind: 'disabled' }),
    ],
    [
      'a reset 5h window does not make a still-full weekly window unknown',
      {
        configured: [GEMINI],
        entries: [entry('antigravity', [win('Gemini Models', 40, iso(-5), 300), win('Gemini Models', 100, iso(120), 10080)], { freshUntil: iso(-5) })],
        fallbacks: [OPUS],
      },
      (res) => expect(res).toMatchObject({ kind: 'run', profiles: [OPUS], switchedFrom: { profile: GEMINI, resetsAt: iso(120) } }),
    ],
  ];

  it.each(rows)('%s', (_name, input, check) => {
    check(chooseModelForQuota(base(input)));
  });
});
