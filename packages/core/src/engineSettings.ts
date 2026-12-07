/**
 * Board-wide agent engine availability (app_kv, JSON). An operator disables an engine on the
 * board when it cannot run — Codex out of credits, a CLI broken by an update — and supervisors
 * read the setting every tick, so a disabled engine's stages fall back to another enabled engine
 * without a config edit or restart. Absent/malformed state reads as the defaults: Claude and Codex
 * enabled, Antigravity (opt-in, often not installed on a supervisor host) disabled.
 */
import type { DB } from './db.js';
import { getKv, setKv } from './repo/kv.js';

export const AGENT_ENGINES = ['claude', 'codex', 'antigravity'] as const;
export type AgentEngine = (typeof AGENT_ENGINES)[number];
export type EngineSettings = Record<AgentEngine, { enabled: boolean }>;

const KV_KEY = 'engine_settings';

export function isAgentEngine(e: string): e is AgentEngine {
  return (AGENT_ENGINES as readonly string[]).includes(e);
}

export const defaultEngineSettings = (): EngineSettings => ({ claude: { enabled: true }, codex: { enabled: true }, antigravity: { enabled: false } });

/** Normalize untrusted JSON into a complete settings object; unknown engines are dropped, missing ones take their default. */
export function normalizeEngineSettings(obj: unknown): EngineSettings {
  const out = defaultEngineSettings();
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (!isAgentEngine(k) || !v || typeof v !== 'object') continue;
    const enabled = (v as { enabled?: unknown }).enabled;
    if (typeof enabled === 'boolean') out[k] = { enabled };
  }
  return out;
}

export function getEngineSettings(db: DB): EngineSettings {
  const raw = getKv(db, KV_KEY);
  if (!raw) return defaultEngineSettings();
  try { return normalizeEngineSettings(JSON.parse(raw)); } catch { return defaultEngineSettings(); }
}

/** Merge a partial update ({ codex: { enabled: false } }) into the stored settings; returns the new set. */
export function setEngineSettings(db: DB, partial: unknown): EngineSettings {
  const current = getEngineSettings(db);
  if (partial && typeof partial === 'object') {
    for (const [k, v] of Object.entries(partial as Record<string, unknown>)) {
      if (!isAgentEngine(k) || !v || typeof v !== 'object') continue;
      const enabled = (v as { enabled?: unknown }).enabled;
      if (typeof enabled === 'boolean') current[k] = { enabled };
    }
  }
  setKv(db, KV_KEY, JSON.stringify(current));
  return current;
}

/**
 * The engine a stage actually runs on: the configured one when enabled, otherwise the first other
 * enabled engine (in `AGENT_ENGINES` order), otherwise null (nothing can run — the caller leaves the
 * task queued rather than burning an attempt). An engine missing from `settings` (a board older than
 * the engine) reads as disabled.
 */
export function resolveEngine(configured: AgentEngine, settings: EngineSettings): AgentEngine | null {
  const enabled = (e: AgentEngine): boolean => settings[e]?.enabled === true;
  if (enabled(configured)) return configured;
  const fallback = AGENT_ENGINES.find((e) => e !== configured && enabled(e));
  return fallback ?? null;
}
