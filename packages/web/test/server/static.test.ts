import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { mountStatic } from '../../server/static.js';

// a file named `vanishing…` is still there for stat and gone for the read
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((path: string, ...rest: unknown[]) => {
    if (String(path).includes('vanishing')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return (fs.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  return { ...fs, readFileSync, default: { ...fs, readFileSync } };
});

describe('serving the client folder', () => {
  let dir: string;
  let app: Hono;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'af-static-'));
    mkdirSync(join(dir, 'client', 'assets'), { recursive: true });
    mkdirSync(join(dir, 'outside'));
    writeFileSync(join(dir, 'client', 'index.html'), 'the shell');
    writeFileSync(join(dir, 'outside', 'secret-AbCd1234.js'), 'not for the browser');
    app = new Hono();
    mountStatic(app, join(dir, 'client'));
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('does not follow a link out of the folder', async () => {
    symlinkSync(join(dir, 'outside'), join(dir, 'client', 'assets', 'linked'), 'junction');
    symlinkSync(join(dir, 'outside'), join(dir, 'client', 'linked'), 'junction');
    expect((await app.request('/assets/linked/secret-AbCd1234.js')).status).toBe(404);
    expect(await (await app.request('/linked/secret-AbCd1234.js')).text()).toBe('the shell');
  });

  it('caches for good only what carries a content hash', async () => {
    const cacheOf = async (name: string) => {
      writeFileSync(join(dir, 'client', 'assets', name), 'x');
      return (await app.request(`/assets/${name}`)).headers.get('cache-control');
    };
    expect(await cacheOf('index-BoT8iAU-.css')).toBe('public, max-age=31536000, immutable');
    expect(await cacheOf('logo.svg')).toBe('no-cache');
    expect(await cacheOf('user-document.txt')).toBe('no-cache');
  });

  it('answers 404 when a file disappears between the check and the read', async () => {
    writeFileSync(join(dir, 'client', 'assets', 'vanishing-AbCd1234.js'), 'x');
    expect((await app.request('/assets/vanishing-AbCd1234.js')).status).toBe(404);
  });
});
