import { describe, it, expect } from 'vitest';
import { resolveAgyCommand, parseAgyMetrics, agyFailed, agyPermissionDenials, agyModeFor } from '../src/antigravity.js';
import { parseTranscript } from '../src/transcript.js';

const ndjson = (events: unknown[]): string => events.map((e) => JSON.stringify(e)).join('\n') + '\n';

describe('resolveAgyCommand', () => {
  const none = () => null;
  it('prefers AGENTFACTORY_AGY_BIN, then PATH, then the default Windows install', () => {
    expect(resolveAgyCommand({ platform: 'win32', env: { AGENTFACTORY_AGY_BIN: 'D:\\agy.exe' }, lookup: () => 'C:\\x\\agy.exe', fileExists: () => true })).toBe('D:\\agy.exe');
    expect(resolveAgyCommand({ platform: 'linux', env: {}, lookup: () => '/usr/bin/agy', fileExists: () => false })).toBe('/usr/bin/agy');
    expect(resolveAgyCommand({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, lookup: none, fileExists: (p) => p === 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe' }))
      .toBe('C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe');
  });
  it('throws a helpful error when agy cannot be found', () => {
    expect(() => resolveAgyCommand({ platform: 'linux', env: {}, lookup: none, fileExists: () => false })).toThrow(/AGENTFACTORY_AGY_BIN/);
  });
});

describe('agyModeFor', () => {
  it('maps supervisor permission modes onto ACP modes', () => {
    expect(agyModeFor('acceptEdits')).toEqual({ mode: 'accept-edits', skipPermissions: false });
    expect(agyModeFor('auto')).toEqual({ mode: 'auto', skipPermissions: false });
    expect(agyModeFor('plan')).toEqual({ mode: 'plan', skipPermissions: false });
    expect(agyModeFor('default')).toEqual({ mode: 'default', skipPermissions: false });
    expect(agyModeFor('bypassPermissions')).toEqual({ mode: 'auto', skipPermissions: true });
  });
});

describe('runner output parsing', () => {
  const result = { type: 'result', stopReason: 'end_turn', model: 'gemini-4-neon', effort: 'high',
    usage: { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 400, cachedWriteTokens: 0, thoughtTokens: 10 } };

  it('reads usage: input includes the cached part, cached is reported separately', () => {
    expect(parseAgyMetrics(ndjson([{ type: 'init' }, result]) + '{partial')).toEqual({ model: 'gemini-4-neon', tokensIn: 1400, tokensOut: 50, tokensCached: 400 });
    expect(parseAgyMetrics('garbage')).toEqual({});
  });

  it('detects failures: error events and non end_turn results', () => {
    expect(agyFailed(ndjson([result]))).toBe(false);
    expect(agyFailed(ndjson([{ type: 'error', message: 'boom' }]))).toBe(true);
    expect(agyFailed(ndjson([{ ...result, stopReason: 'refusal' }]))).toBe(true);
  });

  it('lists denied tools once each', () => {
    expect(agyPermissionDenials(ndjson([
      { type: 'permission', tool: 'mcp_agentfactory_get_next_task', decision: 'allow' },
      { type: 'permission', tool: 'run_command', decision: 'deny' },
      { type: 'permission', tool: 'run_command', decision: 'deny' },
    ]))).toEqual(['run_command']);
  });
});

describe('Antigravity transcript', () => {
  it('merges streamed chunks and folds tool-call updates into one block each', () => {
    const update = (u: Record<string, unknown>) => ({ type: 'update', update: u });
    const raw = ndjson([
      { type: 'init', sessionId: 'S1' },
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Plan: ' } }),
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'list tasks' } }),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking ' } }),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the board.' } }),
      update({ sessionUpdate: 'tool_call', toolCallId: 't1', name: 'mcp_agentfactory_list_tasks', status: 'pending', rawInput: { status: 'queued' } }),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', name: 'mcp_agentfactory_list_tasks', status: 'completed', rawOutput: '[]' }),
      update({ sessionUpdate: 'tool_call', toolCallId: 't2', name: 'run_command', status: 'pending', rawInput: { CommandLine: 'npm test' } }),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 't2', name: 'run_command', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'AGENTFACTORY_TOKEN=abc 1 failing' } }] }),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } }),
      { type: 'result', stopReason: 'end_turn' },
    ]) + '{"type":"upd';
    const blocks = parseTranscript(raw, 'antigravity');
    expect(blocks.map((b) => b.kind)).toEqual(['thinking', 'text', 'tool', 'bash', 'text']);
    expect(blocks[0]).toMatchObject({ kind: 'thinking', text: 'Plan: list tasks', role: 'assistant' });
    expect(blocks[1]).toMatchObject({ kind: 'text', text: 'Checking the board.' });
    expect(blocks[2]).toMatchObject({ kind: 'tool', name: 'mcp_agentfactory_list_tasks', input: '{"status":"queued"}', result: '[]', isError: false });
    expect(blocks[3]).toMatchObject({ kind: 'bash', command: 'npm test', isError: true });
    expect((blocks[3] as { stdout: string }).stdout).toContain('AGENTFACTORY_TOKEN=«redacted»');
    expect(blocks[4]).toMatchObject({ kind: 'text', text: 'Done.' });
    expect(new Set(blocks.map((b) => b.id)).size).toBe(blocks.length);
  });
});
