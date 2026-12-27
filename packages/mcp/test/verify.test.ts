import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolvable } from '../src/verify.js';

type FakeEntry =
  | { kind: 'file' }
  | { kind: 'dir' }
  | { kind: 'dir-eacces' }
  | { kind: 'alias' }
  | { kind: 'broken-link' };

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

function fakeOps(entries: Record<string, FakeEntry>, platform: NodeJS.Platform) {
  const map = new Map(Object.entries(entries));
  return {
    platform,
    stat(p: string) {
      const e = map.get(p);
      if (!e || e.kind === 'broken-link') throw errno('ENOENT');
      if (e.kind === 'alias' || e.kind === 'dir-eacces') throw errno('EACCES');
      return { isFile: () => e.kind === 'file' };
    },
    lstat(p: string) {
      const e = map.get(p);
      if (!e) throw errno('ENOENT');
      return { isDirectory: () => e.kind === 'dir' || e.kind === 'dir-eacces' };
    },
  };
}

describe('resolvable', () => {
  const cwd = resolve('fake-cwd');
  const binDir = resolve('fake-bin');

  it('accepts a Windows app execution alias on PATH and by path', () => {
    const alias = join(binDir, 'python.exe');
    const ops = fakeOps({ [alias]: { kind: 'alias' } }, 'win32');
    expect(resolvable('python', cwd, { PATH: binDir }, ops)).toBe(true);
    expect(resolvable('python.exe', cwd, { PATH: binDir }, ops)).toBe(true);
    expect(resolvable(alias, cwd, { PATH: '' }, ops)).toBe(true);
  });

  it('still reports a missing program or broken link as not found on Windows', () => {
    const broken = join(binDir, 'broken.exe');
    const ops = fakeOps({ [broken]: { kind: 'broken-link' } }, 'win32');
    expect(resolvable('missing', cwd, { PATH: binDir }, ops)).toBe(false);
    expect(resolvable('broken', cwd, { PATH: binDir }, ops)).toBe(false);
  });

  it('does not treat a folder with that name as a program on Windows', () => {
    const ops = fakeOps({
      [join(binDir, 'python')]: { kind: 'dir' },
      [join(binDir, 'python.exe')]: { kind: 'dir' },
      [join(binDir, 'locked.exe')]: { kind: 'dir-eacces' },
    }, 'win32');
    expect(resolvable('python', cwd, { PATH: binDir }, ops)).toBe(false);
    expect(resolvable('locked', cwd, { PATH: binDir }, ops)).toBe(false);
  });

  it('does not change behavior on Linux when stat throws EACCES', () => {
    const ops = fakeOps({
      [join(binDir, 'python')]: { kind: 'alias' },
      [join(binDir, 'real')]: { kind: 'file' },
      [join(binDir, 'folder')]: { kind: 'dir' },
    }, 'linux');
    expect(resolvable('python', cwd, { PATH: binDir }, ops)).toBe(false);
    expect(resolvable('real', cwd, { PATH: binDir }, ops)).toBe(true);
    expect(resolvable('folder', cwd, { PATH: binDir }, ops)).toBe(false);
    expect(resolvable('missing', cwd, { PATH: binDir }, ops)).toBe(false);
  });

  it('distinguishes a real file, folder, and missing command on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-resolvable-'));
    try {
      const ext = process.platform === 'win32' ? '.exe' : '';
      writeFileSync(join(dir, `tool${ext}`), '');
      mkdirSync(join(dir, `dirtool${ext}`));
      expect(resolvable('tool', dir, { PATH: dir })).toBe(true);
      expect(resolvable('dirtool', dir, { PATH: dir })).toBe(false);
      expect(resolvable('absent-tool', dir, { PATH: dir })).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
