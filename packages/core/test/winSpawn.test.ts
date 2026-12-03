import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveNpmCmdShim, winQuote, winQuoteCommand, buildCmdExeArgs } from '../src/winSpawn.js';

describe('resolveNpmCmdShim', () => {
  it('resolves claude.cmd and codex.cmd to their underlying JS entry with process.execPath', () => {
    const claude = resolveNpmCmdShim('C:\\npm\\claude.cmd', {
      fileExists: (p) => p.replace(/\\/g, '/').endsWith('/node_modules/@anthropic-ai/claude-code/cli.js'),
      nodePath: 'C:\\node\\node.exe',
    });
    expect(claude).toEqual({
      command: 'C:\\node\\node.exe',
      args: [expect.stringMatching(/node_modules[\\/]@anthropic-ai[\\/]claude-code[\\/]cli\.js$/)],
    });

    const codex = resolveNpmCmdShim('C:\\npm\\codex.cmd', {
      fileExists: (p) => p.replace(/\\/g, '/').endsWith('/node_modules/@openai/codex/bin/codex.js'),
      nodePath: 'C:\\node\\node.exe',
    });
    expect(codex).toEqual({
      command: 'C:\\node\\node.exe',
      args: [expect.stringMatching(/node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/)],
    });
  });

  it('parses generic npm %dp0% shims and rejects path traversal outside the shim directory', () => {
    const ok = resolveNpmCmdShim('C:\\npm\\tool.cmd', {
      fileExists: (p) => p.replace(/\\/g, '/').endsWith('/node_modules/my-tool/bin/run.mjs'),
      readFile: () => '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\my-tool\\bin\\run.mjs" %*\r\n',
      nodePath: 'C:\\node\\node.exe',
    });
    expect(ok).toEqual({
      command: 'C:\\node\\node.exe',
      args: [expect.stringMatching(/node_modules[\\/]my-tool[\\/]bin[\\/]run\.mjs$/)],
    });

    const traversal = resolveNpmCmdShim('C:\\npm\\evil.cmd', {
      fileExists: () => true,
      readFile: () => '"%_prog%" "%dp0%\\..\\..\\evil.js" %*',
    });
    expect(traversal).toBeNull();
  });

  it('returns null for non-.cmd/.bat binaries or when no target script exists', () => {
    expect(resolveNpmCmdShim('C:\\bin\\claude.exe', { fileExists: () => true })).toBeNull();
    expect(resolveNpmCmdShim('C:\\npm\\claude.cmd', { fileExists: () => false, readFile: () => '' })).toBeNull();
  });
});

describe('winQuote / winQuoteCommand / buildCmdExeArgs', () => {
  it('double-escapes cmd.exe metacharacters, quotes, and %VAR% / !VAR!', () => {
    expect(winQuote('plain')).toBe('^^^"plain^^^"');
    expect(winQuote('hello world')).toBe('^^^"hello world^^^"');
    expect(winQuote('a&echo pwn')).toBe('^^^"a^^^&echo pwn^^^"');
    expect(winQuote('a|b<c>d^e')).toBe('^^^"a^^^|b^^^<c^^^>d^^^^e^^^"');
    expect(winQuote('%SECRET%')).toBe('^^^"^^^%SECRET^^^%^^^"');
    expect(winQuote('!SECRET!')).toBe('^^^"^^^!SECRET^^^!^^^"');
    expect(winQuote('say "hi"')).toBe('^^^"say \\^^^"hi\\^^^"^^^"');
    expect(winQuote('trail\\')).toBe('^^^"trail\\\\^^^"');
    expect(winQuote('')).toBe('^^^"^^^"');
  });

  it('rejects CR, LF, and NUL in arguments and commands (prevents newline command injection)', () => {
    expect(() => winQuote('ok\ncalc.exe')).toThrow(/CR, LF, or NUL/);
    expect(() => winQuote('ok\rcalc.exe')).toThrow(/CR, LF, or NUL/);
    expect(() => winQuote('ok\0calc.exe')).toThrow(/CR, LF, or NUL/);
    expect(() => winQuoteCommand('foo.cmd\ncalc')).toThrow(/CR, LF, or NUL/);
    expect(() => winQuoteCommand('foo"bar.cmd')).toThrow(/double quotes/);
  });

  it('wraps /d /s /c command line in outer double quotes and neutralizes % and ! in command path', () => {
    const argv = buildCmdExeArgs('C:\\Program Files\\tool%X%.cmd', ['hello world', 'a&b']);
    expect(argv.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(argv[3]!.startsWith('"') && argv[3]!.endsWith('"')).toBe(true);
    expect(argv[3]).toContain('"C:\\Program Files\\tool"^%"X"^%".cmd"');
    expect(argv[3]).toContain('^^^"a^^^&b^^^"');
  });

  it.skipIf(process.platform !== 'win32')(
    'round-trips metacharacters, quotes, %VAR%, !VAR!, and spaces through real cmd.exe without injection',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'af-winspawn-'));
      try {
        const dir = join(root, 'dir (x86) spaces');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'cli.js'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
        const shim = join(dir, 'tool.cmd');
        writeFileSync(
          shim,
          [
            '@ECHO off',
            'GOTO start',
            ':find_dp0',
            'SET dp0=%~dp0',
            'EXIT /b',
            ':start',
            'SETLOCAL',
            'CALL :find_dp0',
            `SET "_prog=${process.execPath}"`,
            'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\cli.js" %*',
            '',
          ].join('\r\n'),
        );
        const tricky = [
          'plain',
          'hello world',
          'a&echo INJECTED',
          'a&&echo INJECTED',
          'a|echo INJECTED',
          'a>out.txt',
          'a<in.txt',
          'a^b',
          '(grouped)',
          '%SECRET%',
          '!SECRET!',
          'multi "a & b" | "c > d" %SECRET% ^!SECRET!',
          '',
          'path\\trailing\\',
        ];
        const out = execFileSync(process.env['ComSpec'] ?? 'cmd.exe', buildCmdExeArgs(shim, tricky), {
          encoding: 'utf8',
          windowsVerbatimArguments: true,
          env: { ...process.env, SECRET: 'LEAKED_SECRET_VALUE' },
        });
        expect(JSON.parse(out.trim())).toEqual(tricky);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
