import { DELIVERY_WAIT_MS, REVIEW_WAIT_MS, isAgentEngine, isRestartMarker, isReviewReady, needsSetup, parseFailureComment } from '@agentfactory/core';
import type { ActivityFeedRow, AttentionReason, CaptureNotificationsInput, NotificationOutboxEntry, NotificationEventType, NotificationSnapshot, QuotaView, SupervisorView, Task, Status } from '@agentfactory/core';

/**
 * The unattended-loop notifier. A poll loop in the always-on web process that derives "you're
 * needed" events from the activity feed (a task entered review, a failure note was posted) and
 * from supervisor/queue state, and POSTs a Slack-incoming-webhook-compatible `{ text }` payload to
 * each configured URL. Polling the activity log (not hooking a single op) makes it process-agnostic:
 * it catches agent-driven transitions from the MCP process too, not just web-server actions —
 * consistent with the codebase's derive-from-activity philosophy.
 *
 * Dedup is structural, not time-based: the core captures activity and state occurrences plus one
 * outbox row per destination in the same transaction that advances the source cursor. Delivery is
 * at-least-once: a timeout after a receiver accepted a POST can duplicate an alert on retry.
 */

export type NotifyEvent = NotificationEventType;
/** How long a finished task stays in the notifier's scan (see durableTick). */
const DONE_SETTLE_MS = 24 * 60 * 60_000;

export const ALL_NOTIFY_EVENTS: readonly NotifyEvent[] = ['in_review', 'failed', 'skip_listed', 'supervisor_down', 'queue_empty', 'blocked', 'setup_needed', 'delivery_wait', 'delivery_stalled', 'quota'];
/** Sensible default: the "needs a human" events, without the noisier transient-failure / queue-empty ones. */
export const DEFAULT_NOTIFY_EVENTS: readonly NotifyEvent[] = ['in_review', 'skip_listed', 'supervisor_down', 'blocked', 'setup_needed', 'delivery_stalled', 'quota'];

const CURSOR_KEY = 'notify_cursor';
/** The quota alerts that are on, each with the reset time of its window. */
const QUOTA_ALERTS_KEY = 'notify_quota_alerts';
const DEFAULT_MAX_ATTEMPTS = 12;
const SUPERVISOR_KINDS = new Set<string>(['dispatcher', 'reviewer', 'watcher', 'intake']);
type QuotaAlerts = Record<string, string | null>;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const utcStamp = (iso: string): string => {
  const d = new Date(iso), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
};
const validUtcStamp = (iso: string | null | undefined): string | null =>
  iso && Number.isFinite(Date.parse(iso)) ? utcStamp(iso) : null;
const ACTIVITY_PAGE = 200;
const MAX_NOTIFICATION_TEXT = 16384;

type TaskNotifyEvent = Exclude<NotifyEvent, 'supervisor_down' | 'queue_empty' | 'quota'>;
const TASK_MESSAGES: Record<TaskNotifyEvent, (key: string) => string> = {
  in_review: (k) => `${k} is ready for review.`,
  blocked: (k) => `${k} waits for an answer.`,
  setup_needed: (k) => `${k} needs a repair of the set-up.`,
  skip_listed: (k) => `${k} has no attempts left.`,
  delivery_wait: (k) => `${k} waits for its delivery.`,
  delivery_stalled: (k) => `${k}: delivery is stuck.`,
  failed: (k) => `${k}: an attempt failed.`,
};

type MessageSpec =
  | { event: TaskNotifyEvent; taskKey: string }
  | { event: 'queue_empty' }
  | { event: 'supervisor_down'; kind: string; recovered?: boolean }
  | { event: 'quota'; kind: 'limit'; engine: string; pct: number; span: string; resetsAt: string | null }
  | { event: 'quota'; kind: 'refused'; engine: string }
  | { event: 'quota'; kind: 'login'; engine: string; ended: boolean; at: string };

function formatNotification(spec: MessageSpec): string {
  if (spec.event === 'queue_empty') return 'The queue is empty.';
  if (spec.event === 'supervisor_down') {
    const kind = SUPERVISOR_KINDS.has(spec.kind) ? `: ${spec.kind}` : '';
    return spec.recovered ? `A service recovered${kind}.` : `A service is down${kind}.`;
  }
  if (spec.event === 'quota') {
    const engine = isAgentEngine(spec.engine) ? `${spec.engine[0]!.toUpperCase()}${spec.engine.slice(1)}` : null;
    if (spec.kind === 'refused') return `${engine ?? 'An engine'} refuses included use.`;
    if (spec.kind === 'login') {
      const when = utcStamp(spec.at);
      const head = engine ? `${engine}: the sign-in` : 'The sign-in';
      return spec.ended ? `${head} has ended (${when}).` : `${head} ends on ${when}.`;
    }
    const reset = validUtcStamp(spec.resetsAt);
    return `${engine ? `${engine} quota` : 'Quota'}: ${spec.pct}% of the ${spec.span} limit used${reset ? `, resets ${reset}` : ''}.`;
  }
  return TASK_MESSAGES[spec.event](spec.taskKey);
}

/** Task-state attention whose episodes begin when the task enters a status (see durableTick). */
const STATUS_EPISODES: Partial<Record<Status, readonly NotifyEvent[]>> = {
  in_review: ['in_review'], blocked: ['blocked'], delivering: ['delivery_wait', 'delivery_stalled'],
};

/** The slice of Core the notifier reads. */
export interface NotifierCore {
  activitySince(sinceId: number, limit?: number): ActivityFeedRow[];
  latestActivityId(): number;
  getKv(key: string): string | null;
  setKv(key: string, value: string): void;
  listSupervisors(): SupervisorView[];
  getQuota?(): QuotaView;
  listTasks(opts?: { status?: Status | undefined; doneSince?: string | undefined }): Task[];
  /** Reads tasks and the activity high-water mark together in one read transaction. */
  notificationSnapshot?(opts?: { doneSince?: string | undefined }): NotificationSnapshot;
  /** Resolves a task an activity row names that the scoped listing left out (a long-done one). */
  getTask?(key: string): Task;
  captureNotifications?: (input: CaptureNotificationsInput) => void | Promise<void>;
  listNotificationOutbox?: (now?: string, limit?: number, destinations?: readonly string[]) => NotificationOutboxEntry[] | Promise<NotificationOutboxEntry[]>;
  closeDisabledAttention?: (enabledTypes: readonly NotificationEventType[]) => number | Promise<number>;
  settleNotificationOutbox?: (id: number, input: { ok: boolean; now?: string; retryAt?: string; error?: string }) => boolean | Promise<boolean>;
}

/** Minimal fetch surface (global `fetch` satisfies it); injectable so tests don't hit the network. */
export type NotifyFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; redirect: 'manual'; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; body?: { cancel?: () => Promise<unknown> | unknown } | null }>;

export interface NotifierConfig {
  webhooks: string[];
  events: Set<NotifyEvent>;
  pollMs: number;
  appUrl?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  reviewWaitMs?: number;
  deliveryWaitMs?: number;
  /** Board base URL for task links in activity messages. */
  boardUrl?: string;
}

export interface NotifierDeps {
  core: NotifierCore;
  fetch: NotifyFetch;
  console?: Pick<Console, 'log' | 'warn' | 'error'> | undefined;
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch { return false; }
}

/** A webhook's non-secret identity for logs and stored errors. */
function webhookHost(value: string): string {
  try { return new URL(value).host; } catch { return 'invalid webhook URL'; }
}

/** Build a NotifierConfig from env, or null when no valid webhooks are configured (notifier disabled).
 *  Malformed entries are dropped here with a warning: core rejects a capture whose destination list
 *  holds one, so a single bad entry must not reach it and silence every other destination. The
 *  warning names the entry's position only — webhook URLs usually embed a secret token. */
export function notifierConfigFromEnv(env: Record<string, string | undefined>, log: Pick<Console, 'warn'> = console): NotifierConfig | null {
  const entries = (env['AF_NOTIFY_WEBHOOKS'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const webhooks = entries.filter((url, i) => {
    if (isHttpUrl(url)) return true;
    log.warn(`[notifier] ignoring AF_NOTIFY_WEBHOOKS entry #${i + 1}: not an absolute http(s) URL`);
    return false;
  });
  if (webhooks.length === 0) return null;
  const requested = (env['AF_NOTIFY_EVENTS'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const chosen = (requested.length ? requested : DEFAULT_NOTIFY_EVENTS).filter(
    (e): e is NotifyEvent => (ALL_NOTIFY_EVENTS as readonly string[]).includes(e),
  );
  const pollSec = Number(env['AF_NOTIFY_POLL_SEC'] ?? '15');
  const timeoutMs = Number(env['AF_NOTIFY_TIMEOUT_MS'] ?? '10000');
  const maxAttempts = Number(env['AF_NOTIFY_MAX_ATTEMPTS'] ?? String(DEFAULT_MAX_ATTEMPTS));
  const retryBaseSec = Number(env['AF_NOTIFY_RETRY_BASE_SEC'] ?? '15');
  const retryMaxSec = Number(env['AF_NOTIFY_RETRY_MAX_SEC'] ?? '900');
  const reviewWait = Number(env['AF_NOTIFY_REVIEW_WAIT_SEC'] ?? String(REVIEW_WAIT_MS / 1000));
  const deliveryWait = Number(env['AF_NOTIFY_DELIVERY_WAIT_SEC'] ?? String(DELIVERY_WAIT_MS / 1000));
  const boardUrl = (env['AF_NOTIFY_BOARD_URL'] ?? '').trim();
  const appUrl = (env['AF_APP_URL'] ?? '').trim();
  return {
    webhooks: [...new Set(webhooks)], events: new Set(chosen),
    pollMs: (Number.isFinite(pollSec) && pollSec > 0 ? pollSec : 15) * 1000,
    ...(appUrl ? { appUrl } : {}),
    ...(boardUrl ? { boardUrl } : {}),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10000,
    maxAttempts: Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : DEFAULT_MAX_ATTEMPTS,
    retryBaseMs: Number.isFinite(retryBaseSec) && retryBaseSec > 0 ? retryBaseSec * 1000 : 15000,
    retryMaxMs: Number.isFinite(retryMaxSec) && retryMaxSec > 0 ? retryMaxSec * 1000 : 900000,
    reviewWaitMs: Number.isFinite(reviewWait) && reviewWait >= 0 ? reviewWait * 1000 : REVIEW_WAIT_MS,
    deliveryWaitMs: Number.isFinite(deliveryWait) && deliveryWait >= 0 ? deliveryWait * 1000 : DELIVERY_WAIT_MS,
  };
}

export class Notifier {
  private timer: ReturnType<typeof setInterval> | null = null;
  private cursor = 0;
  private initialized = false;
  private tickInFlight: Promise<void> | null = null;
  private readonly down = new Set<string>(); // supervisors currently alerted as down (edge detection)
  private queueEmpty = false;

  constructor(private readonly cfg: NotifierConfig, private readonly deps: NotifierDeps) {}

  private get console(): Pick<Console, 'log' | 'warn' | 'error'> {
    return this.deps.console ?? console;
  }

  start(): void {
    if (this.timer) return;
    void this.safeTick();
    this.timer = setInterval(() => void this.safeTick(), this.cfg.pollMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async safeTick(): Promise<void> {
    try {
      await this.tick();
    } catch (err) {
      this.console.error(`[notifier] tick failed: ${(err as Error).message}`);
    }
  }

  async tick(): Promise<void> {
    if (this.tickInFlight) return this.tickInFlight;
    const work = this.runTick();
    this.tickInFlight = work;
    try {
      await work;
    } finally {
      if (this.tickInFlight === work) this.tickInFlight = null;
    }
  }

  private async runTick(): Promise<void> {
    this.ensureCursor();
    if (this.deps.core.captureNotifications && this.deps.core.listNotificationOutbox && this.deps.core.settleNotificationOutbox) {
      await this.durableTick();
      return;
    }
    await this.processActivity();
    await this.processState();
  }

  /** First run: skip history — start the cursor at the latest activity id so only NEW events alert. */
  private ensureCursor(): void {
    if (this.initialized) return;
    const stored = this.deps.core.getKv(CURSOR_KEY);
    if (stored !== null) {
      this.cursor = Number(stored) || 0;
    } else {
      this.cursor = this.deps.core.latestActivityId();
      this.deps.core.setKv(CURSOR_KEY, String(this.cursor));
    }
    this.initialized = true;
  }

  private async processActivity(): Promise<void> {
    const rows = this.deps.core.activitySince(this.cursor, 200);
    const parked = rows.length ? new Set(this.deps.core.listTasks({ status: 'backlog' }).map((t) => t.key)) : null;
    for (const row of rows) {
      const ev = this.classify(row);
      if (ev && this.cfg.events.has(ev.type) && !(ev.type === 'failed' && parked?.has(row.taskKey))) await this.send(ev.text);
      this.cursor = row.id;
    }
    if (rows.length) this.deps.core.setKv(CURSOR_KEY, String(this.cursor));
  }

  private classify(row: ActivityFeedRow): { type: NotifyEvent; text: string; setup?: boolean } | null {
    return this.classifyText(row);
  }

  private classifyText(row: ActivityFeedRow): { type: NotifyEvent; text: string; setup?: boolean } | null {
    if (row.type === 'status_change' && row.toStatus === 'in_review') {
      return { type: 'in_review', text: this.taskText(formatNotification({ event: 'in_review', taskKey: row.taskKey }), row.taskKey) };
    }
    if (row.type === 'comment') {
      const f = parseFailureComment(row.body);
      if (f) {
        const skip = f.reason === 'max_attempts' || (f.attempt !== null && f.maxAttempts !== null && f.attempt >= f.maxAttempts);
        const event: TaskNotifyEvent = skip ? 'skip_listed' : 'failed';
        return { type: event, text: this.taskText(formatNotification({ event, taskKey: row.taskKey }), row.taskKey), setup: needsSetup({ failure: f }) };
      }
    }
    return null;
  }

  private async processState(): Promise<void> {
    if (this.cfg.events.has('supervisor_down')) {
      for (const s of this.deps.core.listSupervisors()) {
        if (!s.healthy && !this.down.has(s.name)) {
          this.down.add(s.name);
          await this.send(formatNotification({ event: 'supervisor_down', kind: s.kind }));
        } else if (s.healthy && this.down.has(s.name)) {
          this.down.delete(s.name);
          await this.send(formatNotification({ event: 'supervisor_down', kind: s.kind, recovered: true }));
        }
      }
    }
    if (this.cfg.events.has('queue_empty')) {
      const queued = this.deps.core.listTasks({ status: 'queued' }).length;
      if (queued === 0 && !this.queueEmpty) {
        this.queueEmpty = true;
        await this.send(formatNotification({ event: 'queue_empty' }));
      } else if (queued > 0) {
        this.queueEmpty = false;
      }
    }
  }

  /** New path: capture all derived events before attempting any network delivery. */
  private async durableTick(): Promise<void> {
    // Tasks and the newest activity id are read in one read transaction: every activity row up to
    // that id is already reflected in `tasks`, and rows committed later wait for the next tick so
    // the cursor never passes the snapshot and no stale snapshot can reopen a newer episode.
    // Done tasks drop out once settled: finished more than a day ago with no open alert.
    const doneSince = new Date(Date.now() - DONE_SETTLE_MS).toISOString();
    const snapshot = this.deps.core.notificationSnapshot?.({ doneSince });
    const tasks = snapshot ? snapshot.tasks : this.deps.core.listTasks({ doneSince });
    const snapshotActivityId = snapshot ? snapshot.latestActivityId : null;
    const current = this.taskOccurrences(tasks);
    const outside = new Map<string, Task | undefined>();
    const taskFor = (key: string): Task | undefined => {
      const listed = tasks.find(t => t.key === key);
      if (listed || !this.deps.core.getTask) return listed;
      if (!outside.has(key)) {
        let found: Task | undefined;
        // a deleted task is simply gone; archived tasks return with archivedAt so their rows stay ignored
        try { found = this.deps.core.getTask(key); } catch { found = undefined; }
        outside.set(key, found);
      }
      return outside.get(key);
    };
    // Drain activity up to `snapshotActivityId` (one bounded capture per page) before applying
    // `current`, so episode-closing rows always land before the snapshot's state observations.
    for (;;) {
      const raw = snapshotActivityId !== null && this.cursor >= snapshotActivityId
        ? []
        : this.deps.core.activitySince(this.cursor, ACTIVITY_PAGE);
      const rows = snapshotActivityId === null ? raw : raw.filter((r) => r.id <= snapshotActivityId);
      const drained = snapshotActivityId === null
        ? raw.length < ACTIVITY_PAGE
        : raw.length < ACTIVITY_PAGE || rows.length < raw.length || (rows.length > 0 && rows[rows.length - 1]!.id >= snapshotActivityId);
      const occurrences: CaptureNotificationsInput['occurrences'] = [];
      const episodeStarts = new Set<string>();
      for (const row of rows) {
        const task = taskFor(row.taskKey);
        if (task?.archivedAt) continue;
        if (task && row.type === 'status_change' && row.toStatus) {
          for (const eventType of STATUS_EPISODES[row.toStatus] ?? []) episodeStarts.add(`task:${task.key}:${eventType}`);
        }
        if (task && row.type === 'comment' && isRestartMarker(row.body)) {
          episodeStarts.add(`task:${task.key}:setup_needed`);
          episodeStarts.add(`task:${task.key}:skip_listed`);
        }
        // Current task state owns review/blocked/setup/exhaustion edges; activity still captures
        // transient failures and tasks that cannot be resolved through listTasks. Review entries are
        // never alerted from activity: a task missing from the snapshot is archived (done) or newer
        // than it (e.g. a born-in-review pr-review task), and the next tick's state observation owns it.
        if (row.type === 'status_change' && row.toStatus === 'in_review') continue;
        const event = this.classify(row);
        if (!event || !this.cfg.events.has(event.type)) continue;
        if (task && (event.type === 'skip_listed' || event.setup)) continue;
        if (task?.status === 'backlog' && event.type === 'failed') continue;
        occurrences.push({
          key: `activity:${row.id}`, eventType: event.type,
          reason: this.reasonFor(event.type), target: row.taskKey, taskKey: row.taskKey, text: event.text,
        });
      }
      const nextCursor = rows.length ? rows[rows.length - 1]!.id : this.cursor;
      // A logged status entry or restart begins a new episode even when it happened between polls
      // or while the notifier was down. Close the previous episode first so an acknowledged alert
      // cannot absorb the new one; the consistent snapshot applied once drained decides what alerts.
      occurrences.push(...current.filter(o => o.stateKey !== undefined && episodeStarts.has(o.stateKey)).map(o => ({ ...o, active: false })));
      if (drained) occurrences.push(...this.stateOccurrences(), ...current);
      const quotaAlerts = this.quotaAlerts;
      this.quotaAlerts = null; // if the write fails, the next round starts from what is stored
      await this.deps.core.captureNotifications!({
        sourceCursor: nextCursor, destinations: this.cfg.webhooks,
        maxAttempts: this.cfg.maxAttempts ?? DEFAULT_MAX_ATTEMPTS, occurrences,
        ...(quotaAlerts !== null && quotaAlerts !== this.deps.core.getKv(QUOTA_ALERTS_KEY) ? { state: { key: QUOTA_ALERTS_KEY, value: quotaAlerts } } : {}),
        now: new Date().toISOString(),
      });
      this.cursor = nextCursor;
      if (drained) break;
    }
    await this.deliverOutbox();
  }

  private stateOccurrences(): CaptureNotificationsInput['occurrences'] {
    const out: CaptureNotificationsInput['occurrences'] = [];
    if (this.cfg.events.has('supervisor_down')) {
      for (const s of this.deps.core.listSupervisors()) {
        out.push({
          key: `supervisor:${s.name}:down`, stateKey: `supervisor:${s.name}:down`, eventType: 'supervisor_down',
          reason: 'supervisor_unavailable', target: s.name,
          text: formatNotification({ event: 'supervisor_down', kind: s.kind }), active: !s.healthy,
        });
      }
    }
    if (this.cfg.events.has('queue_empty')) {
      const empty = this.deps.core.listTasks({ status: 'queued' }).length === 0;
      out.push({
        key: 'queue:empty', stateKey: 'queue:empty', eventType: 'queue_empty', reason: 'queue_empty', target: 'queue',
        text: formatNotification({ event: 'queue_empty' }), active: empty,
      });
    }
    if (this.cfg.events.has('quota')) out.push(...this.quotaOccurrences());
    return out;
  }

  private quotaAlerts: string | null = null;

  /** One alert per computer, window and limit, for as long as the window runs; the higher limit takes over
   *  from the lower one. Refused use has its own. An unknown figure neither starts nor ends an alert, but
   *  a reset ends it, and so does a window or an engine that is gone. */
  private quotaOccurrences(): CaptureNotificationsInput['occurrences'] {
    const quota = this.deps.core.getQuota?.();
    if (!quota) return [];
    const before = this.storedQuotaAlerts();
    const after: QuotaAlerts = {};
    const out: CaptureNotificationsInput['occurrences'] = [];
    const add = (stateKey: string, target: string, text: string, active: boolean): void => {
      out.push({ key: stateKey, stateKey, eventType: 'quota', reason: 'quota', target, text, active });
    };
    const over = (resetsAt: string | null): boolean => resetsAt !== null && Date.parse(resetsAt) <= Date.now();
    const [low, high] = quota.alertAt;
    const DAY = 24 * 60 * 60_000;
    const now = Date.now();
    const held = (stateKey: string): boolean => quota.entries.some((e) => (stateKey === `quota-refused:${e.host}:${e.engine}`
      ? e.state === 'unknown' || e.allowed === null
      : e.state === 'unknown' && stateKey.startsWith(`quota:${e.host}:${e.engine}:`)));
    for (const e of quota.entries) {
      if (!e.loginExpiresAt) continue;
      const ms = Date.parse(e.loginExpiresAt) - now;
      const tier = ms <= 0 ? 'ended' : ms <= 2 * DAY ? '2d' : ms <= 7 * DAY ? '7d' : null;
      if (!tier) continue;
      const key = `quota-login:${e.host}:${e.engine}:${tier}`;
      const sentKey = `quota-login-sent:${e.host}:${e.engine}:${tier}`;
      if (!(key in before) && before[sentKey] === e.loginExpiresAt) continue;
      const text = formatNotification({ event: 'quota', kind: 'login', engine: e.engine, ended: tier === 'ended', at: e.loginExpiresAt });
      if (key in before && before[key] !== e.loginExpiresAt) add(key, e.engine, text, false);
      add(key, e.engine, text, true);
      after[key] = e.loginExpiresAt;
      after[sentKey] = e.loginExpiresAt;
    }
    for (const e of quota.entries.filter((q) => q.state === 'ok')) {
      if (e.allowed === false) {
        const key = `quota-refused:${e.host}:${e.engine}`;
        after[key] = null;
        add(key, e.engine, formatNotification({ event: 'quota', kind: 'refused', engine: e.engine }), true);
      }
      for (const w of e.windows.filter((q) => q.usedPercent >= low && !over(q.resetsAt))) {
        const span = w.minutes % 1440 === 0 ? `${w.minutes / 1440}-day` : `${w.minutes / 60}-hour`;
        const text = formatNotification({ event: 'quota', kind: 'limit', engine: e.engine, pct: Math.floor(w.usedPercent * 10) / 10, span, resetsAt: w.resetsAt });
        const key = `quota:${e.host}:${e.engine}:${w.pool}:${w.minutes}:${w.usedPercent >= high ? 'high' : 'low'}`;
        const reset = before[key] ?? null;
        // a provider may name the reset of one window a little differently each time, or not at all
        const same = reset && w.resetsAt ? Math.abs(Date.parse(w.resetsAt) - Date.parse(reset)) < Math.min(60, w.minutes / 2) * 60_000 : !over(reset);
        if (key in before && !same) add(key, e.engine, text, false);
        add(key, e.engine, text, true);
        after[key] = w.resetsAt ?? (same ? reset : null);
      }
    }
    for (const [key, reset] of Object.entries(before)) {
      if (key in after) continue;
      if (key.startsWith('quota-login-sent:')) { after[key] = reset; continue; }
      if (held(key) && !over(reset)) after[key] = reset;
      else add(key, key.split(':')[2]!, 'closed', false); // closing sends no text
    }
    this.quotaAlerts = JSON.stringify(after);
    return out;
  }

  private storedQuotaAlerts(): QuotaAlerts {
    try { return JSON.parse(this.deps.core.getKv(QUOTA_ALERTS_KEY) ?? '{}') as QuotaAlerts; } catch { return {}; }
  }

  private async deliverOutbox(): Promise<void> {
    await this.deps.core.closeDisabledAttention?.([...this.cfg.events]);
    const ready = await this.deps.core.listNotificationOutbox!(new Date().toISOString(), 100, this.cfg.webhooks);
    for (const item of ready) {
      const now = new Date().toISOString();
      try {
        const res = await this.fetchWithTimeout(item.destination, item.text, item.occurrenceId);
        try {
          if (!res.ok) throw new Error(`webhook returned ${res.status}`);
        } finally {
          void Promise.resolve(res.body?.cancel?.()).catch(() => {});
        }
        await this.deps.core.settleNotificationOutbox!(item.id, { ok: true, now });
      } catch (err) {
        const delay = Math.min((this.cfg.retryBaseMs ?? 15000) * 2 ** item.attempts, this.cfg.retryMaxMs ?? 900000);
        const retryAt = new Date(Date.now() + delay).toISOString();
        // The webhook URL's path/query/userinfo usually carry its secret token: identify the destination
        // by host only, including in an error message whose HTTP client echoed the URL.
        const host = webhookHost(item.destination);
        const error = (err instanceof Error ? err.message : String(err)).split(item.destination).join(host).slice(0, 2000);
        await this.deps.core.settleNotificationOutbox!(item.id, { ok: false, now, retryAt, error });
        this.console.warn(`[notifier] outbox #${item.id} to ${host}: ${error} — retry at ${retryAt}`);
      }
    }
  }

  private async fetchWithTimeout(url: string, text: string, occurrenceId: number): Promise<{ ok: boolean; status: number; body?: { cancel?: () => Promise<unknown> | unknown } | null }> {
    const timeoutMs = this.cfg.timeoutMs ?? 10000;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`webhook timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        this.deps.fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json', 'X-AgentFactory-Event-Id': String(occurrenceId) }, body: JSON.stringify({ text }), signal: controller.signal,
          redirect: 'manual', // a message goes to the configured address only; a redirect counts as a failed attempt
        }),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private reasonFor(type: NotifyEvent): AttentionReason {
    if (type === 'in_review') return 'review_ready';
    if (type === 'skip_listed') return 'attempts_exhausted';
    if (type === 'supervisor_down') return 'supervisor_unavailable';
    if (type === 'queue_empty') return 'queue_empty';
    if (type === 'quota' || type === 'blocked' || type === 'setup_needed' || type === 'delivery_wait' || type === 'delivery_stalled') return type;
    return 'failed';
  }

  private taskOccurrences(tasks: Task[]): CaptureNotificationsInput['occurrences'] {
    const now = Date.now();
    const out: CaptureNotificationsInput['occurrences'] = [];
    for (const task of tasks) {
      const reviewReady = isReviewReady(task, now, this.cfg.reviewWaitMs ?? REVIEW_WAIT_MS)
        || (task.status === 'in_review' && task.failure?.skipListed === true);
      const deliveryAge = now - Date.parse(task.delivery?.stateChangedAt ?? task.updatedAt);
      const stalled = task.status === 'delivering' && (task.delivery?.checksState === 'failing' ||
        deliveryAge >= (this.cfg.deliveryWaitMs ?? DELIVERY_WAIT_MS));
      const activeTask = task.status !== 'done' && task.status !== 'cancelled' && task.status !== 'backlog';
      const blocked = task.status === 'blocked';
      const setup = activeTask && !blocked && needsSetup(task);
      const skipListed = activeTask && !blocked && !setup && task.failure?.skipListed === true;
      const states: Array<[TaskNotifyEvent, boolean]> = [
        ['in_review', reviewReady],
        ['blocked', blocked],
        ['setup_needed', setup],
        ['skip_listed', skipListed],
        ['delivery_wait', task.status === 'delivering' && !stalled],
        ['delivery_stalled', stalled],
      ];
      for (const [eventType, active] of states) {
        if (!this.cfg.events.has(eventType)) continue;
        const stateKey = `task:${task.key}:${eventType}`;
        out.push({
          key: stateKey, stateKey, eventType, reason: this.reasonFor(eventType), target: task.key,
          taskKey: task.key, active: !task.archivedAt && active, text: this.taskText(formatNotification({ event: eventType, taskKey: task.key }), task.key),
        });
      }
    }
    return out;
  }

  private taskText(text: string, taskKey: string): string {
    const board = this.cfg.boardUrl?.trim();
    const suffix = board
      ? ` ${board.replace(/\/+$/, '')}/#task=${taskKey}`
      : (() => { const url = this.taskUrl(taskKey); return url ? ` — <${url}|open task>` : ''; })();
    return `${text.slice(0, Math.max(0, MAX_NOTIFICATION_TEXT - suffix.length))}${suffix}`.slice(0, MAX_NOTIFICATION_TEXT);
  }

  private taskUrl(taskKey: string): string | null {
    const base = this.cfg.appUrl?.trim();
    if (!base) return null;
    try {
      const url = new URL(base);
      if (!['http:', 'https:'].includes(url.protocol)) return null;
      url.username = ''; url.password = ''; url.search = ''; url.hash = '';
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
      url.searchParams.set('task', taskKey);
      return url.toString().length <= 2048 ? url.toString() : null;
    } catch { return null; }
  }

  private async send(text: string): Promise<void> {
    for (const url of this.cfg.webhooks) {
      try {
        const res = await this.deps.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), redirect: 'manual' });
        void Promise.resolve(res.body?.cancel?.()).catch(() => {});
        if (!res.ok) this.console.warn(`[notifier] webhook returned ${res.status}`);
      } catch (err) {
        this.console.warn(`[notifier] webhook failed: ${(err as Error).message}`);
      }
    }
  }
}
