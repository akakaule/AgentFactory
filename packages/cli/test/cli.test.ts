import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/index.js';

describe('cli dispatch', () => {
  it('prints help and exits 0 for --help and empty args', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await runCli(['--help'])).toBe(0);
      expect(await runCli([])).toBe(0);
      expect(logSpy).toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });

  it('rejects invalid --port, --auth, and unknown commands with exit code 1', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runCli(['doctor', '--port', '99999'])).toBe(1);
      expect(await runCli(['doctor', '--auth', 'invalid'])).toBe(1);
      expect(await runCli(['nope'])).toBe(1);
    } finally {
      errSpy.mockRestore();
    }
  });
});
