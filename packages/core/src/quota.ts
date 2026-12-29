/**
 * How much of each provider's quota is used (app_kv, JSON; no migration, outside getVersion()).
 * A supervisor asks the providers' own programs on its computer (quotaReaders.ts), so a figure belongs
 * to that computer: the board may be signed in to another account. The board hands out the reads. That
 * keeps one read at a time per computer, however many supervisors run there, and only the answer to the
 * read under way is taken, so a late one never replaces a newer one. Only checked numbers, names and an error code
 * are stored, never a program's output. A figure nobody can vouch for reads `unknown`, never 0.
 */
import { z } from 'zod';
import type { DB } from './db.js';
import { getKv, setKv } from './repo/kv.js';
import { AGENT_ENGINES, getEngineSettings, type AgentEngine } from './engineSettings.js';
import { profileSchema, type ModelProfile } from './agentModels.js';
import { listWorkspaces } from './ops/listWorkspaces.js';
import { aiReviewFor } from './repo/tasks.js';
import { EXECUTION_LEASE_MS } from './repo/execution.js';
import { ValidationError } from './errors.js';
import { sanitizeHost } from './host.js';
import { poolApplies } from './quotaChoice.js';
import { nowIso } from './time.js';
import { transaction } from './transaction.js';
import { parse } from './validate.js';

/** `pool` = the group of models that shares the limit, as the provider names it. */
export interface QuotaWindow { pool: string; minutes: number; usedPercent: number; resetsAt: string | null }
/** `allowed` = the provider's own word on whether included use may go on; null when it says nothing. */
export interface QuotaReading { windows: QuotaWindow[]; allowed: boolean | null }
export const QUOTA_ERRORS = ['not_installed', 'timeout', 'failed', 'too_large', 'unrecognized'] as const;
export type QuotaError = (typeof QUOTA_ERRORS)[number];
export type QuotaResult = QuotaReading | { error: QuotaError };
export interface QuotaTicket { engine: AgentEngine; ticket: number }
export interface QuotaEntry {
  host: string; engine: AgentEngine; state: 'ok' | 'unknown'; error: QuotaError | null;
  /** When the figure was read; the last known one stays visible while the state is `unknown`. */
  readAt: string | null;
  /** The figure holds until then: it is old, or one of its windows is reset. */
  freshUntil: string | null; allowed: boolean | null; windows: QuotaWindow[];
  /** When this computer's sign-in ends, when the provider reports it; null when not known or stale while still ahead. */
  loginExpiresAt?: string | null; loginFreshUntil?: string | null;
}
export interface QuotaWait {
  host: string; taskKey: string; role: 'worker' | 'review'; engine: AgentEngine;
  pool: string | null; resetsAt: string | null; freshUntil: string;
}
export interface QuotaHold { host: string; engine: AgentEngine; model: string | null; pool: string | null; until: string; recordedAt: string }
export interface QuotaView {
  engines: AgentEngine[]; alertAt: [number, number]; entries: QuotaEntry[];
  fallbacks: Record<string, ModelProfile[]>; waits: QuotaWait[]; holds?: QuotaHold[];
}

const KV_KEY = 'provider_quota';
const SETTINGS_KEY = 'quota_settings';
const FALLBACKS_KEY = 'quota_fallbacks';
const WAITS_KEY = 'quota_waits';
const HOLDS_KEY = 'quota_holds';
export const MAX_QUOTA_FALLBACKS = 6;
export const QUOTA_READ_MINUTES = 10;
const MINUTE = 60_000;
const LEASE_MS = 90_000; // longer than a read may take, so a supervisor that died frees the computer
const STALE_MS = 30 * MINUTE;
const FORGET_MS = 7 * 24 * 60 * MINUTE;

const windowSchema = z.object({
  pool: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/),
  minutes: z.number().int().positive().max(100_000),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().datetime().nullable(),
}).strict();
export const quotaReadingSchema = z.object({
  windows: z.array(windowSchema).min(1).max(12)
    .refine((ws) => new Set(ws.map((w) => `${w.pool}|${w.minutes}`)).size === ws.length, 'a window is named twice'),
  allowed: z.boolean().nullable(),
}).strict();
const recordSchema = z.object({
  host: z.string(), engine: z.enum(AGENT_ENGINES), ticket: z.number().int().positive(),
  result: z.union([quotaReadingSchema, z.object({ error: z.enum(QUOTA_ERRORS) }).strict()]),
  loginExpiresAt: z.string().datetime().nullable().optional(),
}).strict();
const alertAtSchema = z.tuple([z.number().int().min(1).max(100), z.number().int().min(1).max(100)])
  .refine(([low, high]) => low < high, 'the first limit must be below the second');
const fallbackListSchema = z.array(profileSchema).max(MAX_QUOTA_FALLBACKS, `at most ${MAX_QUOTA_FALLBACKS} fallbacks`).refine(
  (ps) => new Set(ps.map((p) => JSON.stringify([p.engine, p.model ?? null]))).size === ps.length,
  'fallbacks must have distinct engine/model pairs',
);
const setFallbacksSchema = z.object({ workspace: z.string().min(1), fallbacks: fallbackListSchema }).strict();
const waitItemSchema = z.object({
  taskKey: z.string().min(1).max(40), engine: z.enum(AGENT_ENGINES),
  pool: z.string().max(60).nullable(), resetsAt: z.string().datetime().nullable(),
}).strict();
const setWaitsSchema = z.object({
  host: z.string(), role: z.enum(['worker', 'review']), workspace: z.string().min(1).max(100),
  waits: z.array(waitItemSchema).max(200),
}).strict();

interface StoredWaitBucket { host: string; role: 'worker' | 'review'; workspace: string; at: string; waits: z.output<typeof waitItemSchema>[] }
type WaitsDoc = Record<string, StoredWaitBucket>;
interface SettingsDoc { alertAt?: unknown; fallbacks?: unknown }

/** Both times are the start of the read: what the provider says may be as old as that. */
interface EngineRecord { checkedAt: string; error: QuotaError | null; readAt: string | null; reading: QuotaReading | null; loginExpiresAt?: string | null; loginReadAt?: string | null }
interface HostRecord { issued: number; pending: (QuotaTicket & { at: string }) | null; engines: Partial<Record<AgentEngine, EngineRecord>> }
type Doc = Record<string, HostRecord>;

function readJsonObject<T extends object>(db: DB, key: string): T {
  try {
    const doc = JSON.parse(getKv(db, key) ?? '{}') as unknown;
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc as T : {} as T;
  } catch { return {} as T; }
}
const readDoc = (db: DB): Doc => readJsonObject<Doc>(db, KV_KEY);
const readHolds = (db: DB): QuotaHold[] => {
  try { const v = JSON.parse(getKv(db, HOLDS_KEY) ?? '[]') as unknown; return Array.isArray(v) ? v as QuotaHold[] : []; } catch { return []; }
};
const holdSuperseded = (h: QuotaHold, rec: HostRecord | undefined, at: number): boolean => {
  const r = rec?.engines[h.engine];
  if (!r || r.error !== null || !r.reading || r.readAt === null || Date.parse(r.readAt) <= Date.parse(h.recordedAt) || at >= freshUntil(r, at)) return false;
  return r.reading.allowed !== false && !r.reading.windows.some((w) => w.usedPercent >= 100 && (w.resetsAt === null || Date.parse(w.resetsAt) > at)
    && (h.pool !== null ? w.pool.toLowerCase() === h.pool.toLowerCase() || poolApplies(h.engine, h.pool, w.pool) : poolApplies(h.engine, h.model ?? undefined, w.pool)));
};
export function recordQuotaHold(db: DB, input: { host: string | null; engine: AgentEngine; model?: string | null; pool?: string | null; until: string; recordedAt: string }): QuotaHold {
  const hold: QuotaHold = { host: hostKey(input.host), engine: input.engine, model: input.model ?? null, pool: input.pool ?? null, until: input.until, recordedAt: input.recordedAt };
  const kept = readHolds(db).filter((h) => Date.parse(h.until) > Date.parse(input.recordedAt) && !(h.host === hold.host && h.engine === hold.engine && h.model === hold.model && h.pool === hold.pool));
  setKv(db, HOLDS_KEY, JSON.stringify([...kept, hold]));
  return hold;
}

const hostKey = (host: string | null): string => sanitizeHost(host)?.toLowerCase() ?? 'unnamed';
/** A window that has been reset since it was read: its figure says nothing any more. */
const outdated = (r: EngineRecord, now: number): boolean => !!r.reading?.windows.some((w) => w.resetsAt !== null && Date.parse(w.resetsAt) <= now);

const freshUntil = (r: EngineRecord, at: number): number => {
  if (r.readAt === null || !r.reading) return 0;
  const readLimit = Date.parse(r.readAt) + STALE_MS;
  if (r.reading.allowed === false) return readLimit;
  const live = r.reading.windows.filter((w) => w.resetsAt === null || Date.parse(w.resetsAt) > at);
  if (live.length === 0) return 0;
  if (live.some((w) => w.resetsAt === null)) return readLimit;
  return Math.min(readLimit, Math.max(...live.map((w) => Date.parse(w.resetsAt!))));
};
const underWay = (rec: HostRecord, at: number): boolean => !!rec.pending && at < Date.parse(rec.pending.at) + LEASE_MS;

/** The next engine this computer should read, or null: nothing is due, or a read is under way there. */
export function beginQuotaRead(db: DB, host: string | null, now: () => string = nowIso): QuotaTicket | null {
  return transaction(db, () => {
    const at = Date.parse(now());
    const doc = readDoc(db);
    const rec = doc[hostKey(host)] ??= { issued: 0, pending: null, engines: {} };
    if (underWay(rec, at)) return null;
    const settings = getEngineSettings(db);
    const due = AGENT_ENGINES.find((e) => {
      const r = rec.engines[e];
      if (!settings[e].enabled) return false;
      if (!r || at - Date.parse(r.checkedAt) >= QUOTA_READ_MINUTES * MINUTE) return true;
      return r.error === null && outdated(r, at) && !outdated(r, Date.parse(r.checkedAt)); // reset since the read
    });
    if (!due) return null;
    rec.issued += 1;
    const ticket: QuotaTicket = { engine: due, ticket: rec.issued };
    rec.pending = { ...ticket, at: new Date(at).toISOString() };
    setKv(db, KV_KEY, JSON.stringify(doc));
    return ticket;
  });
}

/** Store a read's answer. False: it is not the read under way, or it took too long. */
export function recordQuotaRead(db: DB, input: unknown, now: () => string = nowIso): boolean {
  const { host, engine, ticket, result, loginExpiresAt } = parse(recordSchema, input);
  return transaction(db, () => {
    const doc = readDoc(db);
    const rec = doc[hostKey(host)];
    if (!rec?.pending || rec.pending.ticket !== ticket || rec.pending.engine !== engine || !underWay(rec, Date.parse(now()))) return false;
    const at = rec.pending.at;
    const prev = rec.engines[engine];
    // A dateless answer keeps the last known date with its old reading time; cleared by a later date or a quota read after the end.
    const cleared = !('error' in result) && !!prev?.loginExpiresAt && Date.parse(prev.loginExpiresAt) <= Date.parse(at);
    const nextLogin = loginExpiresAt ?? (cleared ? null : prev?.loginExpiresAt ?? null);
    const nextLoginReadAt = loginExpiresAt ? at : (nextLogin ? prev?.loginReadAt ?? null : null);
    rec.engines[engine] = {
      ...('error' in result
        ? { checkedAt: at, error: result.error, readAt: prev?.readAt ?? null, reading: prev?.reading ?? null }
        : { checkedAt: at, error: null, readAt: at, reading: result }),
      ...(nextLogin ? { loginExpiresAt: nextLogin, loginReadAt: nextLoginReadAt } : {}),
    };
    rec.pending = null;
    setKv(db, KV_KEY, JSON.stringify(doc));
    if (!('error' in result)) {
      const holds = readHolds(db), nextHolds = holds.filter((h) => Date.parse(h.until) > Date.parse(at) && (h.host !== hostKey(host) || h.engine !== engine || !holdSuperseded(h, rec, Date.parse(at))));
      if (nextHolds.length !== holds.length) setKv(db, HOLDS_KEY, JSON.stringify(nextHolds));
    }
    return true;
  });
}

function activeWaits(db: DB, doc: Doc, holds: readonly QuotaHold[], engines: readonly AgentEngine[], at: number): QuotaWait[] {
  const buckets = Object.values(readJsonObject<WaitsDoc>(db, WAITS_KEY));
  if (buckets.length === 0) return [];
  const taskMap = new Map<string, { id: number; status: string }>();
  const keys = [...new Set(buckets.flatMap((b) => b.waits.map((w) => w.taskKey)))];
  if (keys.length === 0) return [];
  for (const r of db.prepare('SELECT id, key, status FROM task WHERE archived_at IS NULL AND key IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(keys)) as Array<{ id: number; key: string; status: string }>) taskMap.set(r.key, { id: r.id, status: r.status });
  const livePhases = new Set<string>();
  const taskIds = [...taskMap.values()].map((t) => t.id);
  if (taskIds.length > 0) {
    const liveCutoff = new Date(at - EXECUTION_LEASE_MS).toISOString();
    for (const e of db.prepare(
      `SELECT task_id, operation FROM task_execution
        WHERE state IN ('reserved','running') AND COALESCE(heartbeat_at, reserved_at) > ?
          AND task_id IN (SELECT value FROM json_each(?))`,
    ).all(liveCutoff, JSON.stringify(taskIds)) as Array<{ task_id: number; operation: string }>) {
      if (e.operation.startsWith('dispatcher:') || e.operation.startsWith('worker:')) livePhases.add(`${e.task_id}:worker`);
      if (e.operation.startsWith('reviewer:') && e.operation !== 'reviewer:feedback-eval') livePhases.add(`${e.task_id}:review`);
    }
  }
  const out: QuotaWait[] = [];
  for (const b of buckets) {
    const bucketAt = Date.parse(b.at);
    if (!Number.isFinite(bucketAt) || at - bucketAt >= STALE_MS) continue;
    const rec = doc[hostKey(b.host)];
    for (const w of b.waits) {
      if (!engines.includes(w.engine)) continue;
      if (w.resetsAt !== null && Date.parse(w.resetsAt) <= at) continue;
      const sameModelWait = b.role === 'review' && w.pool === 'same_model';
      let reportUntil = bucketAt + STALE_MS;
      if (!sameModelWait) {
        const r = rec?.engines[w.engine];
        const holdHit = holds.find((h) => h.host === hostKey(b.host) && h.engine === w.engine && Date.parse(h.until) > at && (h.pool === null || w.pool === null || h.pool === w.pool));
        if (!r || r.error !== null || !r.reading || r.readAt === null || at >= Date.parse(r.readAt) + STALE_MS || !(r.reading.allowed === false || (w.pool !== null && r.reading.windows.some((win) => win.pool === w.pool && win.usedPercent >= 100 && (win.resetsAt === null || Date.parse(win.resetsAt) > at))))) {
          if (!holdHit) continue;
          reportUntil = Date.parse(holdHit.until);
        } else reportUntil = Date.parse(r.readAt) + STALE_MS;
      }
      const task = taskMap.get(w.taskKey);
      if (!task || livePhases.has(`${task.id}:${b.role}`)) continue;
      if (b.role === 'worker' && task.status !== 'queued') continue;
      if (b.role === 'review') {
        if (task.status !== 'in_review') continue;
        const rev = aiReviewFor(db, task.id);
        if (rev && (rev.verdict !== 'pending' || rev.binding === 'stale' || rev.binding === 'unverified')) continue;
      }
      const until = Math.min(reportUntil, bucketAt + STALE_MS, ...(w.resetsAt ? [Date.parse(w.resetsAt)] : []));
      out.push({ host: hostKey(b.host), taskKey: w.taskKey, role: b.role, engine: w.engine, pool: w.pool, resetsAt: w.resetsAt, freshUntil: new Date(until).toISOString() });
    }
  }
  return out;
}

/** Every computer's figures for the engines the board has switched on, plus fallback lists and active waits. */
export function getQuota(db: DB, now: () => string = nowIso): QuotaView {
  const at = Date.parse(now());
  const settings = getEngineSettings(db);
  const engines = AGENT_ENGINES.filter((e) => settings[e].enabled);
  const doc = readDoc(db);
  const entries = Object.entries(doc).sort(([a], [b]) => a.localeCompare(b)).flatMap(([host, rec]) =>
    engines.flatMap((engine): QuotaEntry[] => {
      const r = rec.engines[engine];
      if (!r || at - Date.parse(r.checkedAt) >= FORGET_MS) return [];
      const until = freshUntil(r, at);
      const ok = r.error === null && at < until;
      const windows = r.reading ? (ok ? r.reading.windows.filter((w) => w.resetsAt === null || Date.parse(w.resetsAt) > at) : r.reading.windows) : [];
      const exp = r.loginExpiresAt ?? null;
      const loginUntil = exp && r.loginReadAt ? Date.parse(r.loginReadAt) + STALE_MS : 0;
      const loginOk = exp !== null && (Date.parse(exp) <= at || at < loginUntil);
      return [{ host, engine, state: ok ? 'ok' : 'unknown', error: r.error, readAt: r.readAt,
        freshUntil: until ? new Date(until).toISOString() : null, allowed: r.reading?.allowed ?? null, windows,
        loginExpiresAt: loginOk ? exp : null, loginFreshUntil: loginOk && loginUntil ? new Date(loginUntil).toISOString() : null }];
    }));
  const holds = readHolds(db).filter((h) => engines.includes(h.engine) && Date.parse(h.until) > at && !holdSuperseded(h, doc[h.host], at));
  return { engines, alertAt: getQuotaAlertAt(db), entries, fallbacks: getQuotaFallbacks(db), waits: activeWaits(db, doc, holds, engines, at), holds };
}

export function getQuotaAlertAt(db: DB): [number, number] {
  const r = alertAtSchema.safeParse(readJsonObject<SettingsDoc>(db, SETTINGS_KEY).alertAt);
  return r.success ? r.data : [80, 95];
}

export function setQuotaAlertAt(db: DB, input: unknown): [number, number] {
  const { alertAt } = parse(z.object({ alertAt: alertAtSchema }).strict(), input);
  setKv(db, SETTINGS_KEY, JSON.stringify({ alertAt }));
  return alertAt;
}

export function getQuotaFallbacks(db: DB): Record<string, ModelProfile[]> {
  const raw = readJsonObject<Record<string, unknown>>(db, FALLBACKS_KEY);
  const names = new Set(listWorkspaces(db).map((w) => w.name));
  const out: Record<string, ModelProfile[]> = {};
  for (const [ws, list] of Object.entries(raw)) {
    if (!names.has(ws)) continue;
    const r = fallbackListSchema.safeParse(list);
    if (r.success && r.data.length > 0) out[ws] = r.data as ModelProfile[];
  }
  return out;
}

export function setQuotaFallbacks(db: DB, input: unknown): Record<string, ModelProfile[]> {
  const { workspace, fallbacks } = parse(setFallbacksSchema, input);
  const names = new Set(listWorkspaces(db).map((w) => w.name));
  if (!names.has(workspace)) throw new ValidationError(`unknown workspace: ${workspace}`);
  return transaction(db, () => {
    const next = getQuotaFallbacks(db);
    if (fallbacks.length > 0) next[workspace] = fallbacks as ModelProfile[];
    else delete next[workspace];
    setKv(db, FALLBACKS_KEY, JSON.stringify(next));
    return next;
  });
}

/** Record one supervisor's current quota waits for a workspace (never touches task.updated_at). */
export function setQuotaWaits(db: DB, input: unknown, now: () => string = nowIso): void {
  const { host, role, workspace, waits } = parse(setWaitsSchema, input);
  transaction(db, () => {
    const ts = now();
    const at = Date.parse(ts);
    const doc = readJsonObject<WaitsDoc>(db, WAITS_KEY);
    const prev = JSON.stringify(doc);
    for (const [k, b] of Object.entries(doc)) if (at - Date.parse(b.at) >= STALE_MS) delete doc[k];
    const key = `${hostKey(host)}|${role}|${workspace}`;
    if (waits.length > 0) doc[key] = { host: hostKey(host), role, workspace, at: ts, waits };
    else delete doc[key];
    const next = JSON.stringify(doc);
    if (next !== prev) setKv(db, WAITS_KEY, next);
  });
}
