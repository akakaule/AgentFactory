import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearLinkResidue } from '../src/git.js';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';
const temps: string[] = [];
const children: ChildProcess[] = [];

function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-clear-residue-'));
  temps.push(dir);
  return dir;
}

async function holdCwd(dir: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setTimeout(() => {}, 30000);'], {
    cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.stdout!.once('data', () => resolve());
  });
  return child;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && !child.killed) {
      child.kill();
      await new Promise<void>((r) => child.once('exit', () => r()));
    }
  }
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('clearLinkResidue', () => {
  it('removes dangling links and the empty folders holding them', () => {
    const base = makeTemp();
    const gone = join(base, 'gone');
    const root = join(base, 'wt');
    const scope = join(root, 'node_modules', '@agentfactory');
    mkdirSync(gone);
    mkdirSync(scope, { recursive: true });
    symlinkSync(gone, join(scope, 'core'), linkType);
    rmdirSync(gone);

    expect(clearLinkResidue(root)).toBe(0);
    expect(existsSync(root)).toBe(false);
  });

  it('removes a link to a living folder outside as a link and leaves its target intact', () => {
    const base = makeTemp();
    const outside = join(base, 'outside');
    const root = join(base, 'wt');
    const scope = join(root, 'node_modules', '@agentfactory');
    mkdirSync(outside);
    writeFileSync(join(outside, 'precious.txt'), 'keep me');
    mkdirSync(scope, { recursive: true });
    symlinkSync(outside, join(scope, 'core'), linkType);

    expect(clearLinkResidue(root)).toBe(0);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(outside)).toBe(true);
    expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('keep me');
  });

  it('leaves everything untouched when a regular file is present alongside links', () => {
    const base = makeTemp();
    const outside = join(base, 'outside');
    const root = join(base, 'wt');
    const scope = join(root, 'node_modules', '@agentfactory');
    const other = join(root, 'node_modules', 'other');
    mkdirSync(outside);
    writeFileSync(join(outside, 'target.txt'), 'alive');
    mkdirSync(scope, { recursive: true });
    mkdirSync(other, { recursive: true });
    const link = join(scope, 'core');
    symlinkSync(outside, link, linkType);
    const file = join(other, 'keep.txt');
    writeFileSync(file, 'do not delete');

    expect(clearLinkResidue(root)).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('do not delete');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, 'target.txt'), 'utf8')).toBe('alive');
  });

  it('refuses to touch a root path that is itself a link', () => {
    const base = makeTemp();
    const outside = join(base, 'outside');
    const rootLink = join(base, 'wt-link');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'safe');
    symlinkSync(outside, rootLink, linkType);

    expect(clearLinkResidue(rootLink)).toBe(1);
    expect(lstatSync(rootLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('safe');
  });

  it.skipIf(process.platform !== 'win32')('does not throw when a folder is in use on Windows', async () => {
    const base = makeTemp();
    const root = join(base, 'wt');
    const scope = join(root, 'node_modules', '@agentfactory');
    mkdirSync(scope, { recursive: true });
    await holdCwd(scope);

    expect(clearLinkResidue(root)).toBeGreaterThan(0);
    expect(existsSync(scope)).toBe(true);
  });
});
