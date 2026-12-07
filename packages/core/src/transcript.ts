/**
 * Normalizing an agent CLI's raw session transcript (JSONL) into a flat list of renderable
 * blocks — the single source of truth for turning a `claude -p` (or, later, codex) transcript
 * into the user/assistant/thinking/bash/tool blocks the drawer shows. The dispatcher captures
 * the raw bytes (live tail + a persisted artifact); this module is the *read* path, parsed on
 * demand in ops/transcript.ts (mirrors how aiReview.ts / failure.ts derive from raw text).
 *
 * Claude Code writes one JSON object per line: metadata lines (`mode`, `permission-mode`,
 * `file-history-snapshot`, `ai-title`, injected `attachment` context) that carry no `message`,
 * then `user`/`assistant` turns whose `message.content` is either a bare string or an array of
 * content blocks (`text` / `thinking` / `tool_use`). A tool's result rides a *later* `user` line
 * as a `tool_result` block, with a richer `toolUseResult` sidecar (Bash stdout/stderr/exit). We
 * fold each `tool_use` together with its result into one block in two passes.
 *
 * Hard rules: never throw (a transcript is observability, not control flow — a malformed or
 * half-written line degrades, it never breaks a poll), truncate oversized fields, and redact
 * obvious secrets before a block leaves this module (the transcript now persists in the DB and
 * is served over the API — see redact()).
 */
import type { TranscriptBlock, TranscriptEngine } from './types.js';

/** Per-field caps. Transcripts reach multiple MB; a single file-read/diff field can be huge. */
const MAX_TEXT = 16_000;   // assistant/user prose + thinking
const MAX_OUTPUT = 8_000;  // bash stdout/stderr, tool result
const MAX_INPUT = 2_000;   // tool input JSON preview

interface RawLine {
  type?: unknown;
  isSidechain?: unknown;
  uuid?: unknown;
  timestamp?: unknown;
  message?: { role?: unknown; content?: unknown } | undefined;
  toolUseResult?: unknown;
}

/** A tool_use's folded result, collected in pass 1 keyed by tool_use_id. */
interface ToolResult { text: string; isError: boolean; sidecar: unknown; }

/** Truncate to head+tail with a marker; reports whether it cut. */
function clamp(s: string, max: number): { text: string; truncated: boolean } {
  if (s.length <= max) return { text: s, truncated: false };
  const head = s.slice(0, Math.floor(max * 0.7));
  const tail = s.slice(-Math.floor(max * 0.2));
  return { text: `${head}\n…[truncated ${s.length - head.length - tail.length} chars]…\n${tail}`, truncated: true };
}

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer «redacted»'],
  [/\bgh[posru]_[A-Za-z0-9]{16,}/g, '«redacted-gh-token»'],
  [/\bsk-ant-[A-Za-z0-9_-]{12,}/g, '«redacted-key»'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '«redacted-token»'],
  // KEY=value / KEY: value where the key name smells secret (tokens, OTLP headers, AF env)
  [/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|APIKEY|API_KEY|OTLP_HEADERS)[A-Za-z0-9_]*)\s*([=:])\s*\S+/gi, '$1$2«redacted»'],
];

/** Best-effort secret masking. Defence-in-depth: the worktree was already trusted; this keeps
 *  the persisted/served transcript from casually leaking the creds the dispatcher injects. */
function redact(s: string): string {
  let out = s;
  for (const [re, repl] of SECRET_PATTERNS) out = out.replace(re, repl);
  return out;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null);

/** Flatten a tool_result `content` (string | array of {text} | array of strings) into text. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === 'string' ? c : c && typeof c === 'object' && 'text' in c ? str((c as { text: unknown }).text) : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** Parse one JSON line; null on any malformed/blank line (tolerated, never thrown). */
function parseLine(line: string): RawLine | null {
  const t = line.trim();
  if (!t) return null;
  try {
    const o = JSON.parse(t) as unknown;
    return o && typeof o === 'object' ? (o as RawLine) : null;
  } catch {
    return null;
  }
}

/** Pass 1 — map every tool_use_id to its (later) result + Bash sidecar. */
function collectResults(lines: RawLine[]): Map<string, ToolResult> {
  const byId = new Map<string, ToolResult>();
  for (const line of lines) {
    const content = line.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
      byId.set(b.tool_use_id, { text: resultText(b.content), isError: b.is_error === true, sidecar: line.toolUseResult });
    }
  }
  return byId;
}

function bashBlock(base: Omit<Extract<TranscriptBlock, { kind: 'bash' }>, 'kind' | 'command' | 'description' | 'stdout' | 'stderr' | 'exitCode' | 'isError' | 'truncated'>, input: Record<string, unknown>, res: ToolResult | undefined): TranscriptBlock {
  const cmd = clamp(redact(str(input.command)), MAX_OUTPUT);
  const sidecar = (res?.sidecar && typeof res.sidecar === 'object' ? res.sidecar : null) as Record<string, unknown> | null;
  const rawOut = sidecar && (typeof sidecar.stdout === 'string' || typeof sidecar.stderr === 'string') ? str(sidecar.stdout) : (res?.text ?? '');
  const out = clamp(redact(rawOut), MAX_OUTPUT);
  const err = clamp(redact(sidecar ? str(sidecar.stderr) : ''), MAX_OUTPUT);
  const desc = str(input.description);
  return {
    ...base, kind: 'bash',
    command: cmd.text,
    description: desc ? redact(desc) : null,
    stdout: out.text ? out.text : null,
    stderr: err.text ? err.text : null,
    exitCode: sidecar ? numOrNull(sidecar.exitCode ?? sidecar.exit_code ?? sidecar.code) : null,
    isError: res?.isError ?? false,
    truncated: cmd.truncated || out.truncated || err.truncated,
  };
}

function toolBlock(base: Omit<Extract<TranscriptBlock, { kind: 'tool' }>, 'kind' | 'name' | 'input' | 'result' | 'isError' | 'truncated'>, name: string, input: unknown, res: ToolResult | undefined): TranscriptBlock {
  const inp = clamp(redact(safeStringify(input)), MAX_INPUT);
  const result = res ? clamp(redact(res.text), MAX_OUTPUT) : null;
  return {
    ...base, kind: 'tool', name,
    input: inp.text,
    result: result && result.text ? result.text : null,
    isError: res?.isError ?? false,
    truncated: inp.truncated || (result?.truncated ?? false),
  };
}

function safeStringify(v: unknown): string {
  try {
    return typeof v === 'string' ? v : JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}

/**
 * Parse a raw transcript into ordered, normalized blocks. `engine` selects the dialect; only
 * Claude session JSONL and Codex exec JSONL are supported. Pure and
 * total: any input — empty, partial, or garbage — yields a (possibly empty) block list, never a throw.
 */
export function parseTranscript(raw: string, engine: TranscriptEngine = 'claude'): TranscriptBlock[] {
  if (engine === 'codex') return parseCodexTranscript(raw);
  if (engine === 'antigravity') return parseAntigravityTranscript(raw);
  const lines = raw.split('\n').map(parseLine).filter((l): l is RawLine => l !== null);
  const results = collectResults(lines);
  const blocks: TranscriptBlock[] = [];

  for (const line of lines) {
    const rawRole = line.message?.role;
    const role: 'user' | 'assistant' | null = rawRole === 'user' ? 'user' : rawRole === 'assistant' ? 'assistant' : null;
    if (!role) continue; // metadata / attachment lines have no message
    const uuid = typeof line.uuid === 'string' ? line.uuid : 'x';
    const at = typeof line.timestamp === 'string' ? line.timestamp : null;
    const sidechain = line.isSidechain === true;
    const base = { role, at, sidechain };

    const content = line.message?.content;
    if (typeof content === 'string') {
      const text = content.trim();
      if (text) blocks.push({ ...base, id: `${uuid}:0`, kind: 'text', text: clamp(redact(text), MAX_TEXT).text });
      continue;
    }
    if (!Array.isArray(content)) continue;

    content.forEach((block, i) => {
      if (!block || typeof block !== 'object') return;
      const b = block as Record<string, unknown>;
      const id = `${uuid}:${i}`;
      switch (b.type) {
        case 'text': {
          const text = str(b.text).trim();
          if (text) blocks.push({ ...base, id, kind: 'text', text: clamp(redact(text), MAX_TEXT).text });
          return;
        }
        case 'thinking': {
          const text = str(b.thinking).trim();
          if (text) blocks.push({ ...base, id, kind: 'thinking', text: clamp(redact(text), MAX_TEXT).text });
          return;
        }
        case 'tool_use': {
          const name = str(b.name) || 'tool';
          const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
          const res = typeof b.id === 'string' ? results.get(b.id) : undefined;
          blocks.push(name === 'Bash' ? bashBlock({ ...base, id }, input, res) : toolBlock({ ...base, id }, name, b.input, res));
          return;
        }
        case 'image':
          blocks.push({ ...base, id, kind: 'image', note: '[image]' });
          return;
        // tool_result is folded into its tool_use (pass 1); anything else is ignored defensively
        default:
          return;
      }
    });
  }
  return blocks;
}

/** Codex exec --json emits item snapshots. Keep the latest snapshot for each item. */
function parseCodexTranscript(raw: string): TranscriptBlock[] {
  const items = new Map<string, Record<string, unknown>>();
  for (const line of raw.split('\n')) {
    try {
      const event: unknown = JSON.parse(line);
      if (!event || typeof event !== 'object') continue;
      const e = event as Record<string, unknown>;
      if (typeof e['type'] !== 'string' || !e['type'].startsWith('item.')) continue;
      const item = e['item'];
      if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)['id'] === 'string') {
        const i = item as Record<string, unknown>;
        items.set(i['id'] as string, i);
      }
    } catch { /* partial JSONL tail */ }
  }
  const blocks: TranscriptBlock[] = [];
  for (const [id, item] of items) {
    const base = { id, role: 'assistant' as const, at: null, sidechain: false };
    if (item['type'] === 'agent_message' || item['type'] === 'reasoning') {
      const text = str(item['text']);
      if (text) blocks.push({ ...base, kind: item['type'] === 'reasoning' ? 'thinking' : 'text', text: clamp(redact(text), MAX_TEXT).text });
    } else if (item['type'] === 'command_execution') {
      const output = clamp(redact(str(item['aggregated_output'])), MAX_OUTPUT);
      const exitCode = numOrNull(item['exit_code']);
      blocks.push({ ...base, kind: 'bash', command: clamp(redact(str(item['command'])), MAX_INPUT).text,
        description: null, stdout: output.text || null, stderr: null, exitCode,
        isError: (exitCode !== null && exitCode !== 0) || item['status'] === 'failed', truncated: output.truncated });
    } else if (item['type'] === 'mcp_tool_call') {
      const input = clamp(redact(JSON.stringify(item['arguments'] ?? {})), MAX_INPUT);
      const result = clamp(redact(JSON.stringify(item['result'] ?? item['error'] ?? null)), MAX_OUTPUT);
      blocks.push({ ...base, kind: 'tool', name: `${str(item['server'])}.${str(item['tool'])}`,
        input: input.text, result: result.text === 'null' ? null : result.text,
        isError: item['status'] === 'failed' || item['error'] != null, truncated: input.truncated || result.truncated });
    }
  }
  return blocks;
}

/**
 * The Antigravity runner's NDJSON (`{type:'update', update}` = an ACP session/update). Streamed
 * message/thought chunks merge into one block per run of the same kind; a tool call and its
 * `tool_call_update`s fold into one block keyed by `toolCallId`. A call whose input carries a
 * command line renders as a bash block.
 */
function parseAntigravityTranscript(raw: string): TranscriptBlock[] {
  type Entry =
    | { kind: 'text' | 'thinking'; role: 'user' | 'assistant'; text: string }
    | { kind: 'call'; call: Record<string, unknown> };
  const entries: Entry[] = [];
  const calls = new Map<string, Extract<Entry, { kind: 'call' }>>();
  for (const line of raw.split('\n')) {
    let e: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object') continue;
      e = parsed as Record<string, unknown>;
    } catch { continue; /* partial NDJSON tail */ }
    if (e['type'] !== 'update' || !e['update'] || typeof e['update'] !== 'object') continue;
    const u = e['update'] as Record<string, unknown>;
    const kind = u['sessionUpdate'];
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' || kind === 'user_message_chunk') {
      const content = u['content'];
      const text = content && typeof content === 'object' ? str((content as Record<string, unknown>)['text']) : '';
      if (!text) continue;
      const blockKind = kind === 'agent_thought_chunk' ? 'thinking' : 'text';
      const role = kind === 'user_message_chunk' ? 'user' : 'assistant';
      const last = entries.at(-1);
      if (last && last.kind === blockKind && last.role === role) last.text += text;
      else entries.push({ kind: blockKind, role, text });
    } else if ((kind === 'tool_call' || kind === 'tool_call_update') && typeof u['toolCallId'] === 'string') {
      const existing = calls.get(u['toolCallId']);
      if (existing) Object.assign(existing.call, Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined && v !== null)));
      else {
        const entry = { kind: 'call' as const, call: { ...u } };
        calls.set(u['toolCallId'], entry);
        entries.push(entry);
      }
    }
  }

  const contentText = (content: unknown): string => Array.isArray(content)
    ? content.map((c) => {
      const inner = c && typeof c === 'object' ? (c as Record<string, unknown>)['content'] : null;
      return inner && typeof inner === 'object' ? str((inner as Record<string, unknown>)['text']) : '';
    }).filter(Boolean).join('\n')
    : '';

  return entries.flatMap((entry, i): TranscriptBlock[] => {
    const base = { id: `agy:${i}`, at: null, sidechain: false };
    if (entry.kind !== 'call') {
      const text = entry.text.trim();
      return text ? [{ ...base, role: entry.role, kind: entry.kind, text: clamp(redact(text), MAX_TEXT).text }] : [];
    }
    const c = entry.call;
    const name = str(c['name']) || str(c['title']) || 'tool';
    const input = c['rawInput'] && typeof c['rawInput'] === 'object' ? c['rawInput'] as Record<string, unknown> : null;
    const rawOut = c['rawOutput'];
    const outText = typeof rawOut === 'string' ? rawOut : rawOut != null ? safeStringify(rawOut) : contentText(c['content']);
    const isError = c['status'] === 'failed';
    const command = input ? str(input['CommandLine']) || str(input['command']) : '';
    if (command) {
      const cmd = clamp(redact(command), MAX_INPUT);
      const out = clamp(redact(outText), MAX_OUTPUT);
      return [{ ...base, role: 'assistant', kind: 'bash', command: cmd.text, description: null,
        stdout: out.text || null, stderr: null, exitCode: null, isError, truncated: cmd.truncated || out.truncated }];
    }
    const inp = clamp(redact(safeStringify(input ?? {})), MAX_INPUT);
    const result = clamp(redact(outText), MAX_OUTPUT);
    return [{ ...base, role: 'assistant', kind: 'tool', name, input: inp.text, result: result.text || null,
      isError, truncated: inp.truncated || result.truncated }];
  });
}
