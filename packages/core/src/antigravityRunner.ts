/**
 * The Antigravity ACP runner: a one-shot bridge that lets supervisors treat `agy` like any other
 * headless CLI. It spawns `agy acp`, opens one session in `cwd` with the configured MCP servers,
 * sets the mode / model / thought level, sends the prompt, answers permission requests without a
 * human (board MCP tools allowed, everything else denied unless permissions are skipped), and prints
 * NDJSON to stdout:
 *
 *   {type:'init', sessionId, model, effort, mode}
 *   {type:'update', update}                       ACP session/update, minus command-list noise
 *   {type:'permission', tool, decision}           'allow' | 'deny'
 *   {type:'result', stopReason, model, effort, usage}  or  {type:'error', message}
 *
 * Exit code 0 only for a turn that ended `end_turn`. A hand-rolled JSON-RPC subset keeps core free
 * of an ACP dependency. `src/bin/antigravityRunner.ts` is the process entry.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { agyRunnerConfigSchema, AGY_EFFORT_ORDER, type AgyRunnerConfig } from './antigravity.js';
import { killProcessTree } from './supervisorRuntime.js';

export interface AgyRunIo {
  env: NodeJS.ProcessEnv;
  /** One NDJSON line (without the newline). */
  write: (line: string) => void;
  /** agy's own stderr, passed through for the session log. */
  stderr: (text: string) => void;
  writeFile: (path: string, text: string) => void;
  /** Receives the cleanup that ends agy's process tree, for the process entry's signal handlers. */
  onStop?: (stop: () => void) => void;
}

/** Session/update kinds that are UI chatter, not transcript. */
const NOISE = new Set(['available_commands_update', 'usage_update', 'session_info_update', 'current_mode_update', 'config_option_update']);

interface SelectOption { value: string }
interface ConfigOption { id: string; currentValue?: unknown; options?: unknown }
interface PermissionOption { optionId: string; kind?: string }

class RpcError extends Error {}

/** Follow-up prompts after a turn a denial ended unanswered, per run. */
const MAX_CONTINUATIONS = 2;
/** How long after agy exits a still-open output pipe (a lingering descendant) is waited on. */
const EXIT_GRACE_MS = 2000;

const continuationPrompt = (tool: string): string =>
  `The ${tool} call was denied by the AgentFactory supervisor's permission policy and will not be approved ` +
  `in this session; do not retry it. Continue the task without it and finish with your final answer.`;

/** Sum two ACP usage objects field by field (numeric fields only). */
function addUsage(total: Record<string, number> | null, next: unknown): Record<string, number> | null {
  if (!next || typeof next !== 'object') return total;
  const out: Record<string, number> = { ...(total ?? {}) };
  for (const [k, v] of Object.entries(next as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = (out[k] ?? 0) + v;
  }
  return out;
}

const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const optionValues = (o: ConfigOption | undefined): string[] =>
  Array.isArray(o?.options) ? (o.options as SelectOption[]).map((x) => record(x)['value']).filter((v): v is string => typeof v === 'string') : [];

/** The requested effort if offered, else the nearest lower offered level, else the lowest offered. */
export function pickEffort(offered: readonly string[], requested: string): string | undefined {
  if (offered.includes(requested)) return requested;
  const rank = (v: string): number => (AGY_EFFORT_ORDER as readonly string[]).indexOf(v);
  const want = rank(requested);
  const lower = offered.filter((v) => rank(v) >= 0 && rank(v) <= want).sort((a, b) => rank(b) - rank(a));
  return lower[0] ?? offered[0];
}

/** Spawn options for `agy acp`: POSIX uses its own process group (`detached: true`) so stopping
 *  the runner can terminate descendant MCP servers cleanly without orphaning them. */
export function agySpawnOptions(cwd: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
  return {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: platform !== 'win32',
  };
}

export async function runAgy(rawConfig: AgyRunnerConfig, prompt: string, io: AgyRunIo): Promise<number> {
  const emit = (event: Record<string, unknown>): void => io.write(JSON.stringify(event));
  let config: ReturnType<typeof agyRunnerConfigSchema.parse>;
  try {
    config = agyRunnerConfigSchema.parse(rawConfig);
  } catch (err) {
    emit({ type: 'error', message: `invalid runner config: ${(err as Error).message}` });
    return 2;
  }

  const child = spawn(
    config.command,
    [...config.args, 'acp', ...(config.skipPermissions ? ['--dangerously-skip-permissions'] : [])],
    agySpawnOptions(config.cwd, io.env),
  );
  child.stderr.on('data', (d: Buffer) => io.stderr(d.toString()));

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let closed: Error | null = null;
  const fail = (err: Error): void => {
    if (closed) return;
    closed = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  child.on('error', (err) => fail(new Error(`could not start agy: ${err.message}`)));
  child.stdin.on('error', (err) => fail(new Error(`agy closed its input: ${err.message}`)));
  // Fail pending requests only once agy's output is fully read (a final response can still be in
  // the pipe at `exit`). If a lingering descendant holds the pipe open, give up shortly after exit.
  let exitStatus: string | null = null;
  child.on('exit', (code, signal) => {
    exitStatus = signal ?? `code ${code ?? 'null'}`;
    setTimeout(() => fail(new Error(`agy exited (${exitStatus}) before the turn finished`)), EXIT_GRACE_MS).unref();
  });

  const send = (msg: Record<string, unknown>): void => {
    if (!closed) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  };
  const request = (method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> => {
    if (closed) return Promise.reject(closed);
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = timeoutMs === undefined ? null : setTimeout(() => {
        // a live agy that stops answering (a broken transport) must not hang the session
        fail(new Error(`agy did not answer ${method} within ${timeoutMs} ms`));
      }, timeoutMs);
      timer?.unref();
      const settle = (): void => { if (timer) clearTimeout(timer); };
      pending.set(id, { resolve: (v) => { settle(); resolve(v); }, reject: (e) => { settle(); reject(e); } });
      send({ id, method, params });
    });
  };
  const setup = (method: string, params: Record<string, unknown>): Promise<unknown> => request(method, params, config.setupTimeoutMs);

  // The last agent message: chunks accumulate until a tool call starts a new message.
  let message = '';
  let lastMessage = '';
  const endMessage = (): void => {
    if (message.trim()) lastMessage = message;
    message = '';
  };
  /** The tool denied most recently in the current turn (agy ends a turn on a denial, unanswered). */
  let lastDenied: string | null = null;
  const allowTool = (name: string): boolean =>
    config.skipPermissions === true || (!config.readOnly && config.allowMcpServers.some((s) => name.startsWith(`mcp_${s}_`)));

  const onRequest = (id: unknown, method: string, params: Record<string, unknown>): void => {
    if (method !== 'session/request_permission') {
      send({ id, error: { code: -32601, message: `method not supported by the AgentFactory runner: ${method}` } });
      return;
    }
    const call = record(params['toolCall']);
    endMessage();
    const tool = String(call['name'] ?? call['title'] ?? 'unknown');
    const allowed = allowTool(tool);
    const options = (Array.isArray(params['options']) ? params['options'] : []) as PermissionOption[];
    const pick = (kinds: string[]): PermissionOption | undefined => kinds.map((k) => options.find((o) => o.kind === k)).find(Boolean);
    const option = allowed ? pick(['allow_once', 'allow_always']) : pick(['reject_once', 'reject_always']);
    if (!allowed) lastDenied = tool;
    emit({ type: 'permission', tool, decision: allowed ? 'allow' : 'deny' });
    send({ id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
  };

  const onUpdate = (update: Record<string, unknown>): void => {
    const kind = update['sessionUpdate'];
    if (kind === 'agent_message_chunk') {
      const text = record(update['content'])['text'];
      if (typeof text === 'string') message += text;
    } else if (kind === 'tool_call') endMessage();
    if (typeof kind === 'string' && NOISE.has(kind)) return;
    emit({ type: 'update', update });
  };

  const lines = createInterface({ input: child.stdout });
  // every buffered line is delivered before 'close', so a final response is never lost to an exit
  lines.on('close', () => fail(new Error(exitStatus
    ? `agy exited (${exitStatus}) before the turn finished`
    : 'agy closed its output before the turn finished')));
  lines.on('line', (line) => {
    let msg: Record<string, unknown>;
    try { msg = record(JSON.parse(line)); } catch { return; }
    const method = msg['method'];
    if (typeof method === 'string') {
      if (msg['id'] !== undefined) onRequest(msg['id'], method, record(msg['params']));
      else if (method === 'session/update') onUpdate(record(record(msg['params'])['update']));
      return;
    }
    const p = typeof msg['id'] === 'number' ? pending.get(msg['id']) : undefined;
    if (!p) return;
    pending.delete(msg['id'] as number);
    if (msg['error'] !== undefined) {
      const e = record(msg['error']);
      p.reject(new RpcError(String(e['message'] ?? 'request failed')));
    } else p.resolve(msg['result']);
  });

  // agy runs MCP servers and commands as its own children: end the whole tree, not just agy.
  const stop = (): void => {
    closed ??= new Error('runner finished');
    child.stdin.end();
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
    killProcessTree(child, 'SIGTERM');
  };
  io.onStop?.(stop);

  try {
    await setup('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agentfactory', version: '1' },
    });
    const session = record(await setup('session/new', {
      cwd: config.cwd,
      mcpServers: config.mcpServers.map((s) => ({
        name: s.name, command: s.command, args: s.args,
        env: s.envKeys.map((name) => ({ name, value: io.env[name] ?? '' })),
      })),
    }));
    const sessionId = session['sessionId'];
    if (typeof sessionId !== 'string') throw new Error('agy returned no session id');

    if (config.mode) {
      const modes = record(session['modes']);
      const available = (Array.isArray(modes['availableModes']) ? modes['availableModes'] : []).map((m) => record(m)['id']);
      if (!available.includes(config.mode)) throw new Error(`agy does not offer mode "${config.mode}"`);
      if (modes['currentModeId'] !== config.mode) await setup('session/set_mode', { sessionId, modeId: config.mode });
    }

    const configOptions = (Array.isArray(session['configOptions']) ? session['configOptions'] : []) as ConfigOption[];
    const modelOption = configOptions.find((o) => o.id === 'model');
    let levelOption = configOptions.find((o) => o.id === 'thought_level');
    let model = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
    let effort = typeof levelOption?.currentValue === 'string' ? levelOption.currentValue : undefined;
    let fullModelId = false;
    if (config.model && config.model !== model) {
      const fullIds = (Array.isArray(record(session['models'])['availableModels']) ? record(session['models'])['availableModels'] as unknown[] : [])
        .map((m) => record(m)['modelId']);
      if (optionValues(modelOption).includes(config.model)) {
        const switched = record(await setup('session/set_config_option', { sessionId, configId: 'model', value: config.model }));
        model = config.model;
        // a model switch can change the thought levels on offer: use agy's answer when it gives one
        if (Array.isArray(switched['configOptions'])) {
          levelOption = (switched['configOptions'] as ConfigOption[]).find((o) => o.id === 'thought_level');
          effort = typeof levelOption?.currentValue === 'string' ? levelOption.currentValue : undefined;
        }
      } else if (fullIds.includes(config.model)) {
        // a full id (`gemini-4-neon-high`) already names the thought level
        await setup('session/set_model', { sessionId, modelId: config.model });
        model = config.model;
        effort = undefined;
        fullModelId = true;
      } else {
        throw new Error(`agy does not offer model "${config.model}" (offered: ${[...optionValues(modelOption), ...fullIds].join(', ')})`);
      }
    }
    if (config.effort && !fullModelId) {
      const level = pickEffort(optionValues(levelOption), config.effort);
      if (level && level !== effort) {
        await setup('session/set_config_option', { sessionId, configId: 'thought_level', value: level });
        effort = level;
      }
    }

    emit({ type: 'init', sessionId, model: model ?? null, effort: effort ?? null, mode: config.mode ?? null });
    // agy ends the turn on a denied permission without answering; nobody is there to approve, so
    // tell it the call will not be approved and let it finish without it (bounded).
    let text = prompt;
    let continuations = 0;
    let usage: Record<string, number> | null = null;
    let stopReason: string;
    for (;;) {
      lastDenied = null;
      const result = record(await request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }));
      usage = addUsage(usage, result['usage']);
      stopReason = typeof result['stopReason'] === 'string' ? result['stopReason'] : 'unknown';
      if (stopReason !== 'end_turn' || lastDenied === null || message.trim() || continuations >= MAX_CONTINUATIONS) break;
      continuations++;
      emit({ type: 'continue', reason: `permission denied: ${lastDenied}` });
      lastMessage = '';
      text = continuationPrompt(lastDenied);
    }
    // every nudge spent and agy still stopped at a denial without answering: that is a failure
    const deniedTool: string | null = lastDenied;
    const exhausted = stopReason === 'end_turn' && deniedTool !== null && !message.trim();
    if (exhausted) stopReason = 'permission_denied';
    const finalMessage = exhausted ? '' : (message.trim() ? message : lastMessage).trim();
    if (config.outputFile) io.writeFile(config.outputFile, finalMessage);
    emit({ type: 'result', stopReason, model: model ?? null, effort: effort ?? null, usage,
      ...(continuations > 0 ? { continuations } : {}) });
    if (exhausted) {
      emit({ type: 'error', message: `agy stopped after a denied ${deniedTool} call without answering, ${continuations} continuation(s) later` });
    }
    return stopReason === 'end_turn' ? 0 : 1;
  } catch (err) {
    emit({ type: 'error', message: (err as Error).message });
    return 1;
  } finally {
    stop();
  }
}
