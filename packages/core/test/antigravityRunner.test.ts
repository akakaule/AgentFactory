import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agySpawnOptions, runAgy } from '../src/antigravityRunner.js';
import type { AgyRunnerConfig } from '../src/antigravity.js';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fakeAcpAgent.mjs');

let dir: string;
let logPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agy-runner-'));
  logPath = join(dir, 'agent.log');
});

const agentLog = (): Record<string, unknown>[] =>
  existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>) : [];
const requests = (method: string) => agentLog().filter((e) => e['method'] === method).map((e) => e['params'] as Record<string, unknown>);

async function run(config: Partial<AgyRunnerConfig>, scenario = 'ok', extraEnv: Record<string, string> = {}) {
  const lines: string[] = [];
  const files = new Map<string, string>();
  const code = await runAgy({ command: process.execPath, args: [FAKE], cwd: dir, ...config }, 'Do the task', {
    env: { ...process.env, FAKE_ACP_LOG: logPath, FAKE_ACP_SCENARIO: scenario, ...extraEnv },
    write: (line) => lines.push(line),
    stderr: () => {},
    writeFile: (path, text) => files.set(path, text),
  });
  const events = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { code, events, files };
}

// Each case starts an agent process and ends it again; on Windows ending one takes most of the time.
describe('Antigravity ACP runner', { timeout: 20_000 }, () => {
  it('injects MCP servers per session with env values taken from its own environment by key', async () => {
    await run({
      mcpServers: [{ name: 'agentfactory', command: 'node', args: ['mcp.js'], envKeys: ['AGENTFACTORY_TOKEN', 'AGENTFACTORY_TASK_KEY', 'MISSING_KEY'] }],
      allowMcpServers: ['agentfactory'],
    }, 'ok', { AGENTFACTORY_TOKEN: 'secret-token', AGENTFACTORY_TASK_KEY: 'AF-1' });
    const [session] = requests('session/new');
    expect(session).toMatchObject({
      cwd: dir,
      mcpServers: [{ name: 'agentfactory', command: 'node', args: ['mcp.js'], env: [
        { name: 'AGENTFACTORY_TOKEN', value: 'secret-token' },
        { name: 'AGENTFACTORY_TASK_KEY', value: 'AF-1' },
        { name: 'MISSING_KEY', value: '' },
      ] }],
    });
  });

  it('allows only the board MCP tools and denies everything else, reporting each decision', async () => {
    const { code, events } = await run({ allowMcpServers: ['agentfactory'] });
    expect(code).toBe(0);
    const decisions = agentLog().filter((e) => 'permission' in e);
    expect(decisions).toEqual([
      { permission: 'mcp_agentfactory_list_tasks', outcome: { outcome: 'selected', optionId: 'allow' } },
      { permission: 'run_command', outcome: { outcome: 'selected', optionId: 'deny' } },
    ]);
    expect(events.filter((e) => e['type'] === 'permission')).toEqual([
      { type: 'permission', tool: 'mcp_agentfactory_list_tasks', decision: 'allow' },
      { type: 'permission', tool: 'run_command', decision: 'deny' },
    ]);
  });

  it('read-only mode denies even the MCP tools', async () => {
    await run({ readOnly: true, allowMcpServers: ['agentfactory'] });
    expect(agentLog().filter((e) => 'permission' in e).map((e) => (e['outcome'] as { optionId: string }).optionId)).toEqual(['deny']);
  });

  it('allows every request under skipPermissions and passes the flag to agy', async () => {
    await run({ skipPermissions: true });
    expect(agentLog()[0]).toEqual({ argv: ['acp', '--dangerously-skip-permissions'] });
    expect(agentLog().filter((e) => 'permission' in e).map((e) => (e['outcome'] as { optionId: string }).optionId)).toEqual(['allow', 'allow']);
  });

  it('sets the mode and thought level, falling back to the nearest lower offered effort', async () => {
    await run({ mode: 'auto', effort: 'max' });
    expect(requests('session/set_mode')).toEqual([{ sessionId: 'S1', modeId: 'auto' }]);
    expect(requests('session/set_config_option')).toEqual([{ sessionId: 'S1', configId: 'thought_level', value: 'xhigh' }]);
  });

  it('picks the effort from the levels the switched-to model offers', async () => {
    const { events } = await run({ model: 'gemini-4-carbon', effort: 'high', skipPermissions: true });
    expect(requests('session/set_config_option')).toEqual([
      { sessionId: 'S1', configId: 'model', value: 'gemini-4-carbon' },
      { sessionId: 'S1', configId: 'thought_level', value: 'medium' },
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'result', model: 'gemini-4-carbon', effort: 'medium' });
  });

  it('accepts a full agy model id (model + level) through session/set_model, reporting no separate effort', async () => {
    const { events } = await run({ model: 'gemini-4-carbon-low', skipPermissions: true });
    expect(requests('session/set_model')).toEqual([{ sessionId: 'S1', modelId: 'gemini-4-carbon-low' }]);
    expect(requests('session/set_config_option')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'result', model: 'gemini-4-carbon-low', effort: null });
  });

  it('fails before prompting when the requested model is not offered', async () => {
    const { code, events } = await run({ model: 'gemini-9-imaginary' });
    expect(code).not.toBe(0);
    expect(requests('session/prompt')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'error' });
    expect(String(events.at(-1)?.['message'])).toContain('gemini-9-imaginary');
  });

  it('streams updates without command-list noise and ends with usage', async () => {
    const { events } = await run({ skipPermissions: true });
    expect(events[0]).toMatchObject({ type: 'init', sessionId: 'S1', model: 'gemini-4-neon' });
    const kinds = events.filter((e) => e['type'] === 'update').map((e) => (e['update'] as { sessionUpdate: string }).sessionUpdate);
    expect(kinds).not.toContain('available_commands_update');
    expect(kinds).toContain('agent_message_chunk');
    expect(events.at(-1)).toEqual({
      type: 'result', stopReason: 'end_turn', model: 'gemini-4-neon', effort: 'high',
      usage: { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 400, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: 1450 },
    });
  });

  it('continues a turn that a denial ended without an answer, summing usage across turns', async () => {
    const out = join(dir, 'verdict.txt');
    const { code, events, files } = await run({ allowMcpServers: ['agentfactory'], outputFile: out });
    expect(code).toBe(0);
    const prompts = agentLog().filter((e) => 'promptText' in e).map((e) => String(e['promptText']));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('denied');
    expect(events.filter((e) => e['type'] === 'continue')).toEqual([{ type: 'continue', reason: 'permission denied: run_command' }]);
    expect(events.at(-1)).toMatchObject({ type: 'result', stopReason: 'end_turn', continuations: 1,
      usage: { inputTokens: 2000, outputTokens: 100, cachedReadTokens: 800, cachedWriteTokens: 0, thoughtTokens: 20, totalTokens: 2900 } });
    expect(files.get(out)).toBe('Final answer: done.');
  });

  it('fails, keeping the usage, when two nudges still leave a denial unanswered', async () => {
    const { code, events } = await run({}, 'always-deny');
    expect(code).not.toBe(0);
    expect(agentLog().filter((e) => 'promptText' in e)).toHaveLength(3);
    expect(events.find((e) => e['type'] === 'result')).toMatchObject({ stopReason: 'permission_denied', continuations: 2,
      usage: expect.objectContaining({ inputTokens: 3000 }) });
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('mcp_agentfactory_list_tasks') });
  });

  it('still reads the final response when agy exits right after writing it', async () => {
    const { code, events } = await run({ skipPermissions: true }, 'exit-after-result');
    expect(code).toBe(0);
    expect(events.at(-1)).toMatchObject({ type: 'result', stopReason: 'end_turn' });
  });

  it('fails promptly when agy stops reading its input but keeps running', { timeout: 5_000 }, async () => {
    const started = Date.now();
    const { code, events } = await run({ setupTimeoutMs: 500 }, 'close-stdin');
    expect(code).not.toBe(0);
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringMatching(/did not answer|closed its input|closed its output/) });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('writes the last agent message to outputFile', async () => {
    const out = join(dir, 'verdict.txt');
    const { files } = await run({ outputFile: out });
    expect(files.get(out)).toBe('Final answer: done.');
  });

  it('sends the prompt text it was given', async () => {
    await run({});
    expect(agentLog().find((e) => 'promptText' in e)).toEqual({ promptText: 'Do the task' });
  });

  // One agent per case: on Windows ending it runs taskkill, which alone takes 0.5 to 3 s.
  it('exits non-zero on a refusal', async () => {
    expect((await run({ skipPermissions: true }, 'refuse')).code).not.toBe(0);
  });

  it('exits non-zero on an RPC error, with its message', async () => {
    const { code, events } = await run({}, 'rpc-error');
    expect(code).not.toBe(0);
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('model quota exhausted') });
  });

  it('exits non-zero on an agent crash', async () => {
    const { code, events } = await run({}, 'crash');
    expect(code).not.toBe(0);
    expect(events.at(-1)).toMatchObject({ type: 'error' });
  });

  it('spawns detached on POSIX (own process group for descendant cleanup) and attached on Windows', () => {
    expect(agySpawnOptions('/tmp/repo', {}, 'linux')).toMatchObject({ detached: true, windowsHide: true });
    expect(agySpawnOptions('/tmp/repo', {}, 'darwin')).toMatchObject({ detached: true, windowsHide: true });
    expect(agySpawnOptions('C:\\repo', {}, 'win32')).toMatchObject({ detached: false, windowsHide: true });
  });
});
