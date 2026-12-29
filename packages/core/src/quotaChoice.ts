import { resolveEngine, type AgentEngine, type EngineSettings } from './engineSettings.js';
import type { ModelProfile } from './agentModels.js';
import { sanitizeHost } from './host.js';
import type { QuotaEntry, QuotaHold, QuotaWindow } from './quota.js';
import type { ExecutionProfile } from './types.js';

const STALE_MS = 30 * 60_000;

export interface QuotaChoiceInput {
  role: 'worker' | 'review';
  configured: readonly ModelProfile[];
  isReviewerList?: boolean | undefined;
  engines: EngineSettings;
  available?: ReadonlySet<AgentEngine> | undefined;
  entries: readonly QuotaEntry[];
  holds?: readonly QuotaHold[] | undefined;
  host: string | null;
  fallbacks: readonly ModelProfile[];
  exclude: readonly ModelProfile[];
  /** Models the other side switched INTO (not configured equal) — active profiles matching these are skipped/switched. */
  switchedExclude?: readonly ModelProfile[] | undefined;
  /** Effective default profile for an engine (e.g. from global CLI args) when engine-off selects it. */
  engineDefault?: ((engine: AgentEngine) => ModelProfile) | undefined;
  now: number;
}

export interface QuotaSkip { profile: ModelProfile; pool: string | null; resetsAt: string | null; reason: string }

export type QuotaChoice =
  | { kind: 'run'; profiles: ModelProfile[]; switchedFrom?: QuotaSkip | undefined; skipped?: QuotaSkip[] | undefined; engineFallbackFrom?: AgentEngine | undefined }
  | { kind: 'wait'; engine: AgentEngine; pool: string | null; resetsAt: string | null; reason: string; skipped: QuotaSkip[] }
  | { kind: 'disabled' };

export const formatModelProfile = (p: ModelProfile): string => (p.model ? `${p.engine}/${p.model}` : `${p.engine} (default)`);

export const toExecutionProfile = (p: ModelProfile, switchedFrom?: QuotaSkip): ExecutionProfile => ({
  engine: p.engine, ...(p.model ? { model: p.model } : {}),
  ...(switchedFrom ? { switchedFrom: { engine: switchedFrom.profile.engine, ...(switchedFrom.profile.model ? { model: switchedFrom.profile.model } : {}) }, resetsAt: switchedFrom.resetsAt } : {}),
});

export const quotaSwitchNote = (role: 'worker' | 'review', to: ModelProfile, skip: QuotaSkip): string =>
  `Quota switch (${role}): ${formatModelProfile(to)} instead of ${formatModelProfile(skip.profile)} — ${skip.reason}${skip.resetsAt ? ` (resets ${skip.resetsAt})` : ''}`;

/** Canonical model name across providers, ignoring effort, context tags and release dates. */
export function normalizeModelId(model: string): string {
  let s = model.trim().toLowerCase().replace(/^[a-z0-9._-]+\//, '').replace(/\[\d+[km]\]$/i, '').replace(/[_.]+/g, '-').replace(/-\d{8}$/, '');
  while (/-(?:minimal|low|medium|high|xhigh|max|thinking)$/.test(s)) s = s.replace(/-(?:minimal|low|medium|high|xhigh|max|thinking)$/, '');
  return s;
}

const ENGINE_FAMILY: Record<AgentEngine, string> = { claude: 'claude', codex: 'gpt', antigravity: 'gemini' };
const bareFamily = (norm: string): string | null => (/\d/.test(norm) ? null : norm.replace(/^(?:claude|openai|google)-/, ''));
function familyOf(p: ModelProfile): string {
  if (!p.model) return ENGINE_FAMILY[p.engine];
  const n = normalizeModelId(p.model);
  if (/(?:^|-)(?:claude|opus|sonnet|haiku|fable)(?:-|$)/.test(n)) return 'claude';
  if (/(?:^|-)(?:gpt|o1|o3|o4|codex)(?:-|$)/.test(n)) return 'gpt';
  if (/(?:^|-)gemini(?:-|$)/.test(n)) return 'gemini';
  return ENGINE_FAMILY[p.engine];
}

/** True when a command resolution actually found an executable rather than falling back to a bare shim name. */
export const isResolvedExecutable = (command: string): boolean => !/^(?:claude|codex|agy)(?:\.(?:cmd|bat))?$/i.test(command.trim());

/** Whether two profiles refer to the same model (effort ignored; unset Antigravity matches any model; unset claude/codex matches its family across programs; a bare family matches every version). */
export function sameModel(a: ModelProfile, b: ModelProfile): boolean {
  if ((a.engine === 'antigravity' && !a.model) || (b.engine === 'antigravity' && !b.model)) return true;
  if (!a.model || !b.model) return a.engine === b.engine || familyOf(a) === familyOf(b);
  const na = normalizeModelId(a.model);
  const nb = normalizeModelId(b.model);
  if (na === nb) return true;
  const fa = bareFamily(na);
  const fb = bareFamily(nb);
  return (fa !== null && nb.split('-').includes(fa)) || (fb !== null && na.split('-').includes(fb));
}

export function poolApplies(engine: AgentEngine, model: string | undefined, pool: string): boolean {
  const p = pool.trim().toLowerCase();
  const m = model ? normalizeModelId(model) : null;
  if (engine === 'claude') {
    if (p === 'all models' || p === 'all') return true;
    const family = p.replace(/\s+only$/, '');
    return m !== null && m.includes(family);
  }
  if (engine === 'antigravity') {
    const isGemini = m === null || m.includes('gemini');
    if (p.includes('gemini')) return isGemini;
    if (/(?:^|[\s/.-])(?:3p|claude|gpt|third|partner|other)(?:$|[\s/.-])/.test(p)) return !isGemini;
    return true;
  }
  if (p === 'codex' || p === 'all' || p === 'all models') return true;
  return m === null || m.includes(p);
}

function latestReset(windows: readonly QuotaWindow[], now: number): string | null {
  let best: number | null = null;
  for (const w of windows) {
    if (w.resetsAt === null) continue;
    const t = Date.parse(w.resetsAt);
    if (t > now && (best === null || t > best)) best = t;
  }
  return best === null ? null : new Date(best).toISOString();
}

/** True iff a fresh reading newer than `h` proves nothing `h` covers (named pool or launched profile) is still out. */
export function holdClearedByReading(
  h: QuotaHold, reading: { allowed: boolean | null; windows: readonly QuotaWindow[] },
  readAt: string | null, freshUntilMs: number, now: number,
): boolean {
  if (readAt === null || Date.parse(readAt) <= Date.parse(h.recordedAt) || now >= freshUntilMs || reading.allowed === false) return false;
  return !reading.windows.some((w) => w.usedPercent >= 100 && (w.resetsAt === null || Date.parse(w.resetsAt) > now)
    && ((h.pool !== null && (w.pool.toLowerCase() === h.pool.toLowerCase() || poolApplies(h.engine, h.pool, w.pool)))
      || (h.model !== null ? poolApplies(h.engine, h.model, w.pool) : (h.pool === null || poolApplies(h.engine, undefined, w.pool)))));
}

/** Whether `profile` is out of quota on `host` at `now`; null when usable or unknown (unknown never blocks). */
export function quotaOutFor(profile: ModelProfile, entries: readonly QuotaEntry[], host: string | null, now: number, holds?: readonly QuotaHold[]): QuotaSkip | null {
  const key = sanitizeHost(host)?.toLowerCase() ?? 'unnamed';
  const entry = entries.find((e) => e.engine === profile.engine && e.host.toLowerCase() === key);
  const fresh = Boolean(entry && entry.state === 'ok' && entry.readAt !== null && now - Date.parse(entry.readAt) < STALE_MS);
  if (fresh && entry) {
    if (entry.allowed === false && (entry.freshUntil === null || now < Date.parse(entry.freshUntil)))
      return { profile, pool: null, resetsAt: latestReset(entry.windows, now), reason: 'refused included use' };
    const hits = entry.windows.filter((w) => w.usedPercent >= 100 && (w.resetsAt === null || Date.parse(w.resetsAt) > now) && poolApplies(profile.engine, profile.model, w.pool));
    if (hits.length > 0) return { profile, pool: hits[0]!.pool, resetsAt: latestReset(hits, now), reason: `${hits[0]!.pool} 100% used` };
  }
  const entryUntil = fresh && entry?.readAt ? Math.min(Date.parse(entry.readAt) + STALE_MS, entry.freshUntil ? Date.parse(entry.freshUntil) : Infinity) : 0;
  const h = holds?.find((x) => {
    const newer = Boolean(fresh && entry?.readAt && Date.parse(entry.readAt) > Date.parse(x.recordedAt) && now < entryUntil);
    return x.host.toLowerCase() === key && x.engine === profile.engine && Date.parse(x.until) > now
      && !(newer && holdClearedByReading(x, entry!, entry!.readAt, entryUntil, now))
      && ((!newer && ((x.pool !== null && poolApplies(profile.engine, profile.model, x.pool)) || (x.model === null && x.pool === null)))
        || (x.model !== null ? sameModel(profile, { engine: x.engine, model: x.model }) : !profile.model));
  });
  return h ? { profile, pool: h.pool, resetsAt: h.until, reason: h.pool ? `${h.pool} quota hold` : 'quota stop hold' } : null;
}

/**
 * Decide which model profile(s) to launch before reserving an execution.
 * Applies today's engine-off rule first, then this computer's fresh quota, then the workspace fallback list
 * while avoiding the other side's model (configured equal pairs are left alone).
 */
export function chooseModelForQuota(input: QuotaChoiceInput): QuotaChoice {
  const { configured, isReviewerList, engines, available, entries, holds, host, fallbacks, exclude, now } = input;
  const engineOn = (e: AgentEngine): boolean => engines[e]?.enabled === true;
  const engineUsable = (e: AgentEngine): boolean => engineOn(e) && (!available || available.has(e));

  let active: ModelProfile[];
  let engineFallbackFrom: AgentEngine | undefined;
  if (isReviewerList) {
    active = configured.filter((p) => engineOn(p.engine));
    if (active.length === 0) return { kind: 'disabled' };
  } else {
    const primary = configured[0];
    if (!primary) return { kind: 'disabled' };
    const resolved = resolveEngine(primary.engine, engines);
    if (!resolved) return { kind: 'disabled' };
    if (resolved !== primary.engine) {
      active = [input.engineDefault?.(resolved) ?? { engine: resolved }];
      engineFallbackFrom = primary.engine;
    } else {
      active = [primary];
    }
  }

  const usable: ModelProfile[] = [];
  const out: QuotaSkip[] = [];
  const swEx = input.switchedExclude ?? [];
  for (const p of active) {
    const blocked = quotaOutFor(p, entries, host, now, holds)
      ?? (swEx.some((ex) => sameModel(p, ex)) ? { profile: p, pool: null, resetsAt: null, reason: 'same model as switched author' } : null);
    if (blocked) out.push(blocked);
    else usable.push(p);
  }
  if (usable.length > 0) return { kind: 'run', profiles: usable, ...(out.length > 0 ? { skipped: out } : {}), ...(engineFallbackFrom ? { engineFallbackFrom } : {}) };
  const trigger = out.find((s) => s.reason !== 'same model as switched author') ?? out[0]!;
  const chosen = fallbacks.find((cand) => engineUsable(cand.engine) && quotaOutFor(cand, entries, host, now, holds) === null && !exclude.some((ex) => sameModel(cand, ex)));
  if (chosen) return { kind: 'run', profiles: [chosen], switchedFrom: trigger, ...(engineFallbackFrom ? { engineFallbackFrom } : {}) };
  return { kind: 'wait', engine: trigger.profile.engine, pool: trigger.pool, resetsAt: trigger.resetsAt, reason: trigger.reason, skipped: out };
}
