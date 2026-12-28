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
import { sanitizeHost } from './host.js';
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
}
export interface QuotaView { engines: AgentEngine[]; alertAt: [number, number]; entries: QuotaEntry[] }

const KV_KEY = 'provider_quota';
const SETTINGS_KEY = 'quota_settings';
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
}).strict();
const alertAtSchema = z.tuple([z.number().int().min(1).max(100), z.number().int().min(1).max(100)])
  .refine(([low, high]) => low < high, 'the first limit must be below the second');

/** Both times are the start of the read: what the provider says may be as old as that. */
interface EngineRecord { checkedAt: string; error: QuotaError | null; readAt: string | null; reading: QuotaReading | null }
interface HostRecord { issued: number; pending: (QuotaTicket & { at: string }) | null; engines: Partial<Record<AgentEngine, EngineRecord>> }
type Doc = Record<string, HostRecord>;

function readDoc(db: DB): Doc {
  try {
    const doc = JSON.parse(getKv(db, KV_KEY) ?? '{}') as unknown;
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc as Doc : {};
  } catch { return {}; }
}

const hostKey = (host: string | null): string => sanitizeHost(host)?.toLowerCase() ?? 'unnamed';
/** A window that has been reset since it was read: its figure says nothing any more. */
const outdated = (r: EngineRecord, now: number): boolean => !!r.reading?.windows.some((w) => w.resetsAt !== null && Date.parse(w.resetsAt) <= now);

const freshUntil = (r: EngineRecord): number => (r.readAt === null || !r.reading ? 0
  : Math.min(Date.parse(r.readAt) + STALE_MS, ...r.reading.windows.flatMap((w) => (w.resetsAt === null ? [] : [Date.parse(w.resetsAt)]))));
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
  const { host, engine, ticket, result } = parse(recordSchema, input);
  return transaction(db, () => {
    const doc = readDoc(db);
    const rec = doc[hostKey(host)];
    if (!rec?.pending || rec.pending.ticket !== ticket || rec.pending.engine !== engine || !underWay(rec, Date.parse(now()))) return false;
    const at = rec.pending.at;
    const prev = rec.engines[engine];
    rec.engines[engine] = 'error' in result
      ? { checkedAt: at, error: result.error, readAt: prev?.readAt ?? null, reading: prev?.reading ?? null }
      : { checkedAt: at, error: null, readAt: at, reading: result };
    rec.pending = null;
    setKv(db, KV_KEY, JSON.stringify(doc));
    return true;
  });
}

/** Every computer's figures for the engines the board has switched on. */
export function getQuota(db: DB, now: () => string = nowIso): QuotaView {
  const at = Date.parse(now());
  const settings = getEngineSettings(db);
  const engines = AGENT_ENGINES.filter((e) => settings[e].enabled);
  const entries = Object.entries(readDoc(db)).sort(([a], [b]) => a.localeCompare(b)).flatMap(([host, rec]) =>
    engines.flatMap((engine): QuotaEntry[] => {
      const r = rec.engines[engine];
      if (!r || at - Date.parse(r.checkedAt) > FORGET_MS) return [];
      const until = freshUntil(r);
      return [{ host, engine, state: r.error === null && at < until ? 'ok' : 'unknown', error: r.error, readAt: r.readAt,
        freshUntil: until ? new Date(until).toISOString() : null, allowed: r.reading?.allowed ?? null, windows: r.reading?.windows ?? [] }];
    }));
  return { engines, alertAt: getQuotaAlertAt(db), entries };
}

export function getQuotaAlertAt(db: DB): [number, number] {
  try {
    const r = alertAtSchema.safeParse((JSON.parse(getKv(db, SETTINGS_KEY) ?? '{}') as { alertAt?: unknown }).alertAt);
    return r.success ? r.data : [80, 95];
  } catch { return [80, 95]; }
}

export function setQuotaAlertAt(db: DB, input: unknown): [number, number] {
  const { alertAt } = parse(z.object({ alertAt: alertAtSchema }).strict(), input);
  setKv(db, SETTINGS_KEY, JSON.stringify({ alertAt }));
  return alertAt;
}
