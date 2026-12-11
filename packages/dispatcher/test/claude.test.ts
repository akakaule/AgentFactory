import { describe, it, expect } from 'vitest';
import {
  pickFromWhich,
  resolveClaudeCommand,
  buildWorkerPrompt,
  buildMcpConfig,
  buildSpawnArgs,
} from '../src/claude.js';

describe('pickFromWhich', () => {
  it('prefers the .exe over the .cmd shim on win32 (clean shell:false spawn)', () => {
    const out = ['C:\\Users\\x\\AppData\\npm\\claude.cmd', 'C:\\Users\\x\\.local\\bin\\claude.exe'].join('\r\n');
    expect(pickFromWhich('win32', out)).toBe('C:\\Users\\x\\.local\\bin\\claude.exe');
  });

  it('falls back to .cmd then the first line on win32', () => {
    expect(pickFromWhich('win32', 'C:\\a\\claude.cmd')).toBe('C:\\a\\claude.cmd');
    expect(pickFromWhich('win32', 'C:\\a\\claude')).toBe('C:\\a\\claude');
  });

  it('takes the first line on posix', () => {
    expect(pickFromWhich('linux', '/usr/local/bin/claude\n/opt/bin/claude')).toBe('/usr/local/bin/claude');
  });

  it('returns null on empty output', () => {
    expect(pickFromWhich('win32', '   \n  ')).toBeNull();
  });
});

describe('resolveClaudeCommand', () => {
  it('honours AGENTFACTORY_CLAUDE_BIN override', () => {
    const cmd = resolveClaudeCommand({ platform: 'win32', env: { AGENTFACTORY_CLAUDE_BIN: 'D:\\claude.cmd' }, lookup: () => null, fileExists: () => false });
    expect(cmd).toEqual({ command: 'D:\\claude.cmd', args: [] });
  });

  it('resolves a Windows claude.cmd npm shim directly to node + cli.js (avoiding cmd.exe)', () => {
    const cmd = resolveClaudeCommand({
      platform: 'win32',
      env: {},
      lookup: () => 'C:\\npm\\claude.cmd',
      fileExists: (p) => p.replace(/\\/g, '/').endsWith('/node_modules/@anthropic-ai/claude-code/cli.js'),
    });
    expect(cmd).toEqual({
      command: process.execPath,
      args: [expect.stringMatching(/node_modules[\\/]@anthropic-ai[\\/]claude-code[\\/]cli\.js$/)],
    });
  });

  it('uses the PATH lookup when present (and falls back to .cmd if no JS entry exists)', () => {
    const cmd = resolveClaudeCommand({ platform: 'win32', env: {}, lookup: () => 'C:\\bin\\claude.cmd', fileExists: () => false });
    expect(cmd).toEqual({ command: 'C:\\bin\\claude.cmd', args: [] });
  });

  it('falls back to claude.cmd on win32 when unresolved', () => {
    expect(resolveClaudeCommand({ platform: 'win32', env: {}, lookup: () => null, fileExists: () => false })).toEqual({ command: 'claude.cmd', args: [] });
  });

  it('falls back to claude on posix when unresolved', () => {
    expect(resolveClaudeCommand({ platform: 'linux', env: {}, lookup: () => null })).toEqual({ command: 'claude', args: [] });
  });
});

describe('buildWorkerPrompt', () => {
  it('tells the session to claim one task, follow the protocol, submit, then exit', () => {
    const p = buildWorkerPrompt();
    expect(p).toContain('get_next_task');
    expect(p).toContain('task: null');
    expect(p).toContain('protocol');
    expect(p).toContain('submit_result');
    expect(p.toLowerCase()).toContain('exit');
  });

  it('tells the session to report live progress milestones', () => {
    const p = buildWorkerPrompt();
    expect(p).toContain('report_progress');
  });

  it('carries per-stage instructions keyed off protocol.stage', () => {
    const p = buildWorkerPrompt();
    expect(p).toContain('protocol.stage');
    expect(p).toContain('stage is description');
    expect(p).toContain('stage is plan');
    expect(p).toContain('stage is implementation');
    expect(p).toContain('acceptanceCriteria');
  });

  it('tells the spec writer to keep existing criteria and not to add scope', () => {
    const p = buildWorkerPrompt();
    expect(p).toMatch(/already has acceptance criteria, keep them/i);
    expect(p).toMatch(/at most 8 acceptance criteria/i);
    expect(p).toMatch(/proportionate/i);
  });
  it('tells workers to keep result summaries short and concise', () => {
    const p = buildWorkerPrompt();
    expect(p).toMatch(/short, concise summary/i);
    expect(p).toContain('stakeholderSummary');
  });
});

describe('buildMcpConfig', () => {
  it('wraps the agentfactory server with command, args, and the per-session env', () => {
    const json = buildMcpConfig({ command: 'node', args: ['/mcp/index.js'] }, {
      AGENTFACTORY_DB: './af.db',
      AGENTFACTORY_WORKSPACE: 'ws',
      AGENTFACTORY_WORKER: 'ws#AF-1-a1',
    });
    const parsed = JSON.parse(json);
    expect(parsed.mcpServers.agentfactory.command).toBe('node');
    expect(parsed.mcpServers.agentfactory.args).toEqual(['/mcp/index.js']);
    expect(parsed.mcpServers.agentfactory.env.AGENTFACTORY_WORKER).toBe('ws#AF-1-a1');
  });
});

describe('buildSpawnArgs', () => {
  it('builds headless print mode with json output, permission mode, and the mcp config file path', () => {
    const args = buildSpawnArgs({
      prompt: 'PROMPT',
      permissionMode: 'acceptEdits',
      mcpConfigPath: '/logs/AF-1-attempt-1.mcp.json',
      claudeArgs: ['--extra'],
      sessionId: 'sid-1',
    });
    expect(args).toContain('-p');
    expect(args).toContain('PROMPT');
    expect(args.join(' ')).toContain('--output-format json');
    expect(args.join(' ')).toContain('--permission-mode acceptEdits');
    expect(args[args.indexOf('--mcp-config') + 1]).toBe('/logs/AF-1-attempt-1.mcp.json');
    // extra args land at the end
    expect(args[args.length - 1]).toBe('--extra');
  });

  it('forces the session id so the transcript path is deterministic at spawn', () => {
    const args = buildSpawnArgs({
      prompt: 'PROMPT',
      permissionMode: 'acceptEdits',
      mcpConfigPath: '/logs/AF-1-attempt-1.mcp.json',
      claudeArgs: [],
      sessionId: 'sid-abc',
    });
    expect(args[args.indexOf('--session-id') + 1]).toBe('sid-abc');
  });

  it('pre-allows the agentfactory MCP server (headless sessions cannot answer permission prompts)', () => {
    const args = buildSpawnArgs({
      prompt: 'PROMPT',
      permissionMode: 'acceptEdits',
      mcpConfigPath: '/logs/AF-1-attempt-1.mcp.json',
      claudeArgs: [],
      sessionId: 'sid-1',
    });
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__agentfactory');
  });

  it('keeps the prompt a single quote-free line (survives the Windows cmd.exe spawn path)', () => {
    const p = buildWorkerPrompt();
    expect(p).not.toContain('\n');
    expect(p).not.toContain('"');
  });
});
