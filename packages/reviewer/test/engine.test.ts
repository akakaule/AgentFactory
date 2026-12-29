import { describe, it, expect } from 'vitest';
import { resolveEngineCommand, buildEngineArgs, pickFromWhich } from '../src/engine.js';
// The configured effort must reach the CLI even when the user's default differs.
it('pins Astra medium reasoning in the actual Codex argv', () => {
  const args = buildEngineArgs({ engine: 'codex', model: 'gpt-6-astra', reasoningEffort: 'medium', outputFile: '/logs/x.out' });
  expect(args).toContain('gpt-6-astra');
  expect(args).toContain('model_reasoning_effort="medium"');
  expect(args[args.indexOf('model_reasoning_effort="medium"') - 1]).toBe('-c');
  expect(args.at(-1)).toBe('-');
});

it('passes a claude reviewer\'s reasoning effort as --effort', () => {
  const args = buildEngineArgs({ engine: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high', outputFile: '/logs/x.out' });
  expect(args[args.indexOf('--effort') + 1]).toBe('high');
  expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
  expect(buildEngineArgs({ engine: 'claude', outputFile: '/logs/x.out' })).not.toContain('--effort');
});

describe('resolveEngineCommand', () => {
  it('prefers the per-engine override env var', () => {
    expect(
      resolveEngineCommand('codex', { platform: 'win32', env: { AGENTFACTORY_CODEX_BIN: 'C:\\codex.exe' }, lookup: () => null }),
    ).toEqual({ command: 'C:\\codex.exe', args: [] });
    expect(
      resolveEngineCommand('claude', { platform: 'linux', env: { AGENTFACTORY_CLAUDE_BIN: '/bin/claude' }, lookup: () => null }),
    ).toEqual({ command: '/bin/claude', args: [] });
  });

  it('resolves Windows claude.cmd and codex.cmd npm shims directly to node + entry.js', () => {
    expect(
      resolveEngineCommand('codex', {
        platform: 'win32',
        env: {},
        lookup: () => 'C:\\npm\\codex.cmd',
        fileExists: (p) => p.replace(/\\/g, '/').endsWith('/node_modules/@openai/codex/bin/codex.js'),
      }),
    ).toEqual({
      command: process.execPath,
      args: [expect.stringMatching(/node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/)],
    });

    expect(
      resolveEngineCommand('claude', {
        platform: 'win32',
        env: {},
        lookup: () => 'C:\\npm\\claude.cmd',
        fileExists: (p) => p.replace(/\\/g, '/').endsWith('/node_modules/@anthropic-ai/claude-code/cli.js'),
      }),
    ).toEqual({
      command: process.execPath,
      args: [expect.stringMatching(/node_modules[\\/]@anthropic-ai[\\/]claude-code[\\/]cli\.js$/)],
    });
  });

  it('uses the PATH lookup when there is no override', () => {
    expect(resolveEngineCommand('codex', { platform: 'linux', env: {}, lookup: (n) => `/usr/bin/${n}` })).toEqual({ command: '/usr/bin/codex', args: [] });
  });

  it('falls back to the platform shim name', () => {
    expect(resolveEngineCommand('codex', { platform: 'win32', env: {}, lookup: () => null, fileExists: () => false })).toEqual({ command: 'codex.cmd', args: [] });
    expect(resolveEngineCommand('claude', { platform: 'linux', env: {}, lookup: () => null })).toEqual({ command: 'claude', args: [] });
  });
});

describe('buildEngineArgs', () => {
  it('attributes Codex review phase sessions through OTLP headers', () => {
    const args = buildEngineArgs({ engine: 'codex', outputFile: 'out', otel: { endpoint: 'http://board', taskKey: 'AF-1',
      worker: 'ws#AF-1-r1-2-codex-cross-examination', workspace: 'ws', role: 'review' } });
    expect(args.join(' ')).toContain('X-AF-Worker="ws#AF-1-r1-2-codex-cross-examination"');
    expect(args.join(' ')).toContain('X-AF-Workspace="ws"');
  });
  it('allows Claude to inspect code and then answer, with read-only permissions and the supervisor time limit', () => {
    const args = buildEngineArgs({ engine: 'claude', model: 'claude-fable-5-1', outputFile: '' });
    expect(args).not.toContain('--max-turns');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(args).toContain('--strict-mcp-config');
  });
  it('codex: read-only exec capturing the final message, prompt via stdin (-)', () => {
    expect(buildEngineArgs({ engine: 'codex', outputFile: '/logs/x.out' })).toEqual([
      'exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--color', 'never', '--output-last-message', '/logs/x.out', '-',
    ]);
  });

  it('codex: inserts -m <model> just before the stdin marker', () => {
    const args = buildEngineArgs({ engine: 'codex', model: 'o3', outputFile: '/logs/x.out' });
    expect(args.slice(-3)).toEqual(['-m', 'o3', '-']);
  });

  it('codex: otel opts inject a full otlp-http exporter override via -c (endpoint gains /v1/logs, literal task key)', () => {
    const args = buildEngineArgs({
      engine: 'codex', outputFile: '/logs/x.out',
      otel: { endpoint: 'http://localhost:8787/', taskKey: 'AF-7', workspace: 'ws', worker: 'ws#AF-7-r', role: 'review', token: 'svc' },
    });
    const i = args.indexOf('-c');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe(
      'otel.exporter={otlp-http={endpoint="http://localhost:8787/v1/logs",protocol="json",headers={X-Task-Key="AF-7",X-AF-Worker="ws#AF-7-r",X-AF-Workspace="ws",X-AF-Role="review",Authorization="Bearer svc"}}}',
    );
    expect(args.at(-1)).toBe('-'); // stdin marker stays last
  });

  it('codex: otel without a token omits the Authorization header', () => {
    const args = buildEngineArgs({
      engine: 'codex', outputFile: '/logs/x.out',
      otel: { endpoint: 'http://localhost:8787', taskKey: 'AF-7', workspace: 'ws', worker: 'ws#AF-7-r', role: 'visualization' },
    });
    const override = args[args.indexOf('-c') + 1]!;
    expect(override).toContain('headers={X-Task-Key="AF-7",X-AF-Worker="ws#AF-7-r",X-AF-Workspace="ws",X-AF-Role="visualization"}');
    expect(override).not.toContain('Authorization');
  });

  it('claude: otel opts are ignored (claude reads OTLP from the environment)', () => {
    expect(
      buildEngineArgs({ engine: 'claude', outputFile: '', otel: { endpoint: 'http://x', taskKey: 'AF-7', workspace: 'ws', worker: 'ws#AF-7-r', role: 'review' } }),
    ).toEqual(['-p', '--output-format', 'json', '--permission-mode', 'plan', '--strict-mcp-config']);
  });

  it('claude: headless read-only inspection (verdict on stdout)', () => {
    expect(buildEngineArgs({ engine: 'claude', outputFile: '' })).toEqual(['-p', '--output-format', 'json', '--permission-mode', 'plan', '--strict-mcp-config']);
  });

  it('claude: appends --model <model>', () => {
    expect(buildEngineArgs({ engine: 'claude', model: 'opus', outputFile: '' })).toEqual([
      '-p', '--output-format', 'json', '--permission-mode', 'plan', '--strict-mcp-config', '--model', 'opus',
    ]);
  });

  it('does not append --output-format json when operator args already set an output format', () => {
    expect(buildEngineArgs({ engine: 'claude', outputFile: '', existingArgs: ['--output-format', 'text'] })).toEqual([
      '-p', '--permission-mode', 'plan', '--strict-mcp-config',
    ]);
    expect(buildEngineArgs({ engine: 'claude', outputFile: '', existingArgs: ['--output-format=text'] })).toEqual([
      '-p', '--permission-mode', 'plan', '--strict-mcp-config',
    ]);
  });
});

describe('pickFromWhich', () => {
  it('prefers a real .exe over a .cmd shim on win32', () => {
    expect(pickFromWhich('win32', 'C:\\a\\codex.cmd\nC:\\b\\codex.exe')).toBe('C:\\b\\codex.exe');
  });

  it('takes the first line on non-Windows', () => {
    expect(pickFromWhich('linux', '/usr/bin/codex\n/opt/codex')).toBe('/usr/bin/codex');
  });

  it('returns null for empty output', () => {
    expect(pickFromWhich('linux', '   \n  ')).toBeNull();
  });
});
