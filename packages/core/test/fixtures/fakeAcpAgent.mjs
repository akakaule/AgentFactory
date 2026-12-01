// A stand-in for `agy acp`: speaks the JSON-RPC subset the Antigravity runner uses and records
// what it received to FAKE_ACP_LOG (one JSON line per request) so tests can assert on it.
// FAKE_ACP_SCENARIO picks the prompt behaviour: ok | refuse | crash | rpc-error.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const scenario = process.env.FAKE_ACP_SCENARIO ?? 'ok';
const logPath = process.env.FAKE_ACP_LOG;
const log = (entry) => { if (logPath) appendFileSync(logPath, JSON.stringify(entry) + '\n'); };
log({ argv: process.argv.slice(2) });

let nextId = 1000;
const pending = new Map();
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const notify = (update) => send({ method: 'session/update', params: { sessionId: 'S1', update } });
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); send({ id, method, params }); });

const toolCall = (id, name, rawInput) => ({ sessionUpdate: 'tool_call', toolCallId: id, name, status: 'pending', kind: 'other', title: `Run ${name}`, rawInput });
const permission = (id, name, rawInput) => (notify(toolCall(id, name, rawInput)), ask('session/request_permission', {
  sessionId: 'S1', toolCall: toolCall(id, name, rawInput),
  options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
}));

async function prompt(id, params) {
  if (scenario === 'crash') { process.exit(3); }
  if (scenario === 'rpc-error') { send({ id, error: { code: -32000, message: 'model quota exhausted' } }); return; }
  notify({ sessionUpdate: 'available_commands_update', availableCommands: [] });
  notify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking it over' } });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me ' } });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'look.' } });
  const mcp = await permission('c1', 'mcp_agentfactory_list_tasks', { status: 'queued' });
  log({ permission: 'mcp_agentfactory_list_tasks', outcome: mcp.outcome });
  notify({ ...toolCall('c1', 'mcp_agentfactory_list_tasks', { status: 'queued' }), sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: '[]', content: [{ type: 'content', content: { type: 'text', text: '[]' } }] });
  const cmd = await permission('c2', 'run_command', { CommandLine: 'git push origin HEAD' });
  log({ permission: 'run_command', outcome: cmd.outcome });
  notify({ ...toolCall('c2', 'run_command', { CommandLine: 'git push origin HEAD' }), sessionUpdate: 'tool_call_update', status: 'failed' });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer: ' } });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done.' } });
  log({ promptText: params.prompt?.[0]?.text });
  send({ id, result: {
    stopReason: scenario === 'refuse' ? 'refusal' : 'end_turn',
    usage: { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 400, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: 1450 },
  } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id != null && pending.has(msg.id) && msg.method === undefined) { pending.get(msg.id)(msg.result); pending.delete(msg.id); return; }
  log({ method: msg.method, params: msg.params });
  switch (msg.method) {
    case 'initialize':
      return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'fake', version: '0' } } });
    case 'session/new':
      return send({ id: msg.id, result: {
        sessionId: 'S1',
        models: { currentModelId: 'gemini-4-neon-high', availableModels: [{ modelId: 'gemini-4-neon-high' }, { modelId: 'gemini-4-carbon-low' }] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }] },
        configOptions: [
          { id: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }] },
          { id: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
        ],
      } });
    case 'session/set_mode':
    case 'session/set_config_option':
    case 'session/set_model':
      return send({ id: msg.id, result: {} });
    case 'session/prompt':
      return void prompt(msg.id, msg.params);
    default:
      return send({ id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
  }
});
