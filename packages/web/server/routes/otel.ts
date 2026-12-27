import { Hono } from 'hono';
import { priceUsage, AGENT_ROLES, type AgentRole } from '@agentfactory/core';
import type { Core } from '../types.js';
import type { TelemetryStore } from '../telemetry.js';

/**
 * OTLP/HTTP **logs** receiver (JSON only) at POST /v1/logs. Both Claude Code and Codex
 * export token usage as log events over standard OTLP — this reads the token-bearing
 * events and writes them into `task_metric` (via core.addTaskMetrics), so token usage is
 * captured in BOTH interactive and headless runs. Tolerant by design: malformed or
 * unattributed events are skipped, never failing the batch (the CLI would otherwise retry).
 *
 * Correlation to a task (first match wins): the `X-Task-Key` request header (the reviewer
 * injects it into codex's exporter config per spawn — codex does NOT interpolate env vars
 * into config.toml headers), then a `task.key` resource attribute (Claude stamps it via
 * OTEL_RESOURCE_ATTRIBUTES), then a `task.key` log attribute. No key → the event is dropped.
 */

// Minimal slice of the OTLP/JSON logs shape (only the fields we read).
interface AnyValue { stringValue?: string; intValue?: string | number; doubleValue?: number }
interface KeyValue { key: string; value?: AnyValue }
interface LogRecord { eventName?: string; body?: AnyValue; attributes?: KeyValue[] }
interface ResourceLogs { resource?: { attributes?: KeyValue[] }; scopeLogs?: { logRecords?: LogRecord[] }[] }
interface OtlpLogs { resourceLogs?: ResourceLogs[] }

const MAX_OTLP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_OTLP_RECORDS = 1000;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const attrOf = (attrs: unknown, key: string): AnyValue | undefined => {
  if (!Array.isArray(attrs)) return undefined;
  for (const a of attrs) {
    if (isRecord(a) && a['key'] === key) {
      return isRecord(a['value']) ? (a['value'] as AnyValue) : undefined;
    }
  }
  return undefined;
};

const asStr = (v?: AnyValue): string | undefined => {
  if (!isRecord(v)) return undefined;
  if (typeof v.stringValue === 'string') return v.stringValue;
  if (typeof v.intValue === 'string') return v.intValue;
  if (typeof v.intValue === 'number' && Number.isFinite(v.intValue)) return String(v.intValue);
  return undefined;
};

// OTLP/JSON encodes int64 as a STRING ({"intValue":"1234"}); also tolerate number/double.
const asNum = (v?: AnyValue): number | undefined => {
  if (!isRecord(v)) return undefined;
  let n: number | undefined;
  if (typeof v.intValue === 'number') n = v.intValue;
  else if (typeof v.intValue === 'string' && v.intValue.trim() !== '') n = Number(v.intValue);
  else if (typeof v.doubleValue === 'number') n = v.doubleValue;
  else if (typeof v.stringValue === 'string' && v.stringValue.trim() !== '') n = Number(v.stringValue);
  return n !== undefined && Number.isFinite(n) && n >= 0 ? n : undefined;
};

// The `event.name` ATTRIBUTE is checked first: it is the semantic-convention event identity,
// whereas codex's Rust SDK fills the top-level `eventName` field with tracing metadata
// ("event otel\\src\\events\\session_telemetry.rs:927") that would shadow the real name.
const eventNameOf = (rec: LogRecord): string =>
  asStr(attrOf(rec.attributes, 'event.name')) ?? (typeof rec.eventName === 'string' ? rec.eventName : undefined) ?? asStr(rec.body) ?? '';

interface TokenHit { tokensIn: number; tokensCached: number; tokensOut: number; costUsd?: number; model?: string; source: 'claude-code' | 'codex' }

/** Pull a token record from a single log event, or null if it carries no usage. */
function extract(rec: unknown): TokenHit | null {
  if (!isRecord(rec)) return null;
  const r = rec as LogRecord;
  const a = r.attributes;
  const name = eventNameOf(r);

  // Claude Code 2.x sets `event.name` to the UNPREFIXED "api_request" and keeps the prefixed
  // name in `body` — so `eventNameOf` alone (attribute first, for codex) would miss it.
  if (name === 'claude_code.api_request' || asStr(r.body) === 'claude_code.api_request') {
    const input = asNum(attrOf(a, 'input_tokens')) ?? 0;
    const output = asNum(attrOf(a, 'output_tokens')) ?? 0;
    const cacheRead = asNum(attrOf(a, 'cache_read_tokens')) ?? 0;
    const cacheCreate = asNum(attrOf(a, 'cache_creation_tokens')) ?? 0;
    if (input + output + cacheRead + cacheCreate === 0) return null;
    const hit: TokenHit = { tokensIn: input + cacheRead + cacheCreate, tokensCached: cacheRead + cacheCreate, tokensOut: output, source: 'claude-code' };
    const cost = asNum(attrOf(a, 'cost_usd')); if (cost !== undefined) hit.costUsd = cost;
    const model = asStr(attrOf(a, 'model')); if (model !== undefined) hit.model = model;
    return hit;
  }

  if (name === 'codex.sse_event' || name === 'response.completed') {
    // codex 0.14x shape (verified against 0.147.0): the `response.completed` sse event carries
    // `*_token_count` attrs, where `input_token_count` already INCLUDES the cached prefix
    // (OpenAI usage semantics) — so no summing here, unlike the claude branch.
    const input = asNum(attrOf(a, 'input_token_count')) ?? 0;
    const output = asNum(attrOf(a, 'output_token_count')) ?? 0;
    const cached = asNum(attrOf(a, 'cached_token_count')) ?? 0;
    if (input + output + cached === 0) return null;
    const hit: TokenHit = { tokensIn: input, tokensCached: cached, tokensOut: output, source: 'codex' };
    const model = asStr(attrOf(a, 'model')); if (model !== undefined) hit.model = model;
    return hit;
  }

  return null;
}

export function otelRoutes(core: Core, telemetry?: TelemetryStore): Hono {
  const r = new Hono();

  r.post('/logs', async (c) => {
    const contentLength = Number(c.req.header('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_OTLP_BODY_BYTES) {
      return c.json({ message: `OTLP payload exceeds ${MAX_OTLP_BODY_BYTES} bytes` }, 413);
    }
    const raw = await c.req.text();
    if (Buffer.byteLength(raw, 'utf8') > MAX_OTLP_BODY_BYTES) {
      return c.json({ message: `OTLP payload exceeds ${MAX_OTLP_BODY_BYTES} bytes` }, 413);
    }
    const headerKey = c.req.header('x-task-key')?.trim() || undefined;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return c.json({}, 200); }
    if (!isRecord(parsed)) return c.json({}, 200);
    const payload = parsed as OtlpLogs;
    const resourceLogs = Array.isArray(payload.resourceLogs) ? payload.resourceLogs : [];
    // Lazily read the board's price table only when an unpriced token hit actually needs pricing.
    let prices: ReturnType<Core['getModelPrices']> | undefined;
    let processed = 0;

    outer: for (const rl of resourceLogs) {
      if (!isRecord(rl)) continue;
      const resourceAttrs = isRecord(rl.resource) ? rl.resource.attributes : undefined;
      // Resource attributes the dispatcher stamps once per session (otel block in its config).
      const resourceKey = asStr(attrOf(resourceAttrs, 'task.key'));
      const workspace = c.req.header('x-af-workspace')?.trim() || asStr(attrOf(resourceAttrs, 'af.workspace')) || null;
      const worker = c.req.header('x-af-worker')?.trim() || asStr(attrOf(resourceAttrs, 'af.worker')) || null;
      // The session's role (worker / review / visualization / feedback); anything else is left unattributed.
      const rawRole = c.req.header('x-af-role')?.trim() || asStr(attrOf(resourceAttrs, 'af.role'));
      const role = (AGENT_ROLES as readonly string[]).includes(rawRole ?? '') ? rawRole as AgentRole : null;
      const attrExecId = c.req.header('x-af-execution-id')?.trim() || asStr(attrOf(resourceAttrs, 'af.execution_id'));
      const scopeLogs = Array.isArray(rl.scopeLogs) ? rl.scopeLogs : [];
      for (const sl of scopeLogs) {
        if (!isRecord(sl)) continue;
        const logRecords = Array.isArray(sl.logRecords) ? sl.logRecords : [];
        for (const rec of logRecords) {
          if (processed >= MAX_OTLP_RECORDS) break outer;
          processed += 1;
          const hit = extract(rec);
          if (!hit) continue;
          const key = headerKey ?? resourceKey ?? asStr(attrOf((rec as LogRecord).attributes, 'task.key'));
          if (!key) continue; // unattributed — drop from both the live feed and the durable aggregate
          if (hit.costUsd === undefined && hit.model !== undefined) {
            prices ??= core.getModelPrices();
            const cost = priceUsage(prices, hit.model, hit);
            if (cost !== undefined) hit.costUsd = cost;
          }

          // Live feed: every task-attributed event, for "what's flowing right now" visibility.
          telemetry?.add({
            at: new Date().toISOString(),
            taskKey: key,
            workspace,
            worker,
            role,
            agent: hit.source,
            model: hit.model ?? null,
            tokensIn: hit.tokensIn,
            tokensCached: hit.tokensCached,
            tokensOut: hit.tokensOut,
            costUsd: hit.costUsd ?? null,
          });

          const input: { model?: string; tokensIn: number; tokensOut: number; costUsd?: number; reportedBy: string; role?: AgentRole } = {
            tokensIn: hit.tokensIn, tokensOut: hit.tokensOut, reportedBy: `otel:${hit.source}`,
          };
          if (hit.model !== undefined) input.model = hit.model;
          if (hit.costUsd !== undefined) input.costUsd = hit.costUsd;
          if (role) input.role = role;
          try {
            // This authenticated ingest is the board's own token source, not an agent claimant:
            // it rides the task's current execution so a live worker's usage still lands.
            const executionId = attrExecId ?? core.getCurrentExecution(key)?.id;
            core.addTaskMetrics(key, executionId ? { ...input, executionId } : input);
          } catch { /* unknown task / invalid — skip this event */ }
        }
      }
    }
    return c.json({}, 200); // OTLP success (ExportLogsServiceResponse)
  });

  return r;
}
