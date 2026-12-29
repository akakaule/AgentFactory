import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { mountStatic } from '../../server/static.js';

const HASHED = '/assets/index-AbC12345.js';
const JS = `export const data = '${'hello world '.repeat(400)}';\n`;

describe('serving the client folder', () => {
  let dir: string;
  let client: string;
  let app: Hono;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'af-static-'));
    client = join(dir, 'client');
    mkdirSync(join(client, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'outside'));
    for (const [name, text] of [['index.html', '<!doctype html>'], ['sw.js', 'worker one'], ['icon.svg', '<svg/>'], ['manifest.webmanifest', '{}'], ['assets/logo.svg', '<svg/>'], [HASHED, JS]] as const) {
      writeFileSync(join(client, name), text);
    }
    app = new Hono();
    mountStatic(app, client);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('keeps hashed files for good, compressed as the browser asks, and answers 304 for a known one', async () => {
    const get = (headers: Record<string, string>) => app.request(HASHED, { headers });
    const br = await get({ 'accept-encoding': 'gzip, br' });
    expect(Object.fromEntries(br.headers)).toMatchObject({
      'cache-control': 'public, max-age=31536000, immutable', 'content-encoding': 'br', vary: 'Accept-Encoding', 'content-type': 'text/javascript; charset=utf-8',
    });
    expect(brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString()).toBe(JS);
    expect(gunzipSync(Buffer.from(await (await get({ 'accept-encoding': 'gzip' })).arrayBuffer())).toString()).toBe(JS);
    expect(await (await get({})).text()).toBe(JS);
    expect((await get({ 'if-none-match': br.headers.get('etag')! })).status).toBe(304);
    const head = await app.request(HASHED, { method: 'HEAD' });
    expect([head.status, head.headers.get('content-length'), await head.text()]).toEqual([200, String(JS.length), '']);
  });

  it('does not keep a file that a link brings in from outside', async () => {
    writeFileSync(join(dir, 'outside', 'other-AbCd1234.js'), 'from outside');
    symlinkSync(join(dir, 'outside'), join(client, 'assets', 'linked'), 'junction');
    expect((await app.request('/assets/linked/other-AbCd1234.js')).headers.get('cache-control')).toBeNull();
  });

  it('serves the new service worker when only its bytes changed', async () => {
    const write = (text: string) => { writeFileSync(join(client, 'sw.js'), text); utimesSync(join(client, 'sw.js'), 1_700_000_000, 1_700_000_000); };
    const get = async () => (await app.request('/sw.js')).text();
    write('worker one');
    expect(await get()).toBe('worker one');
    write('worker two');
    expect(await get()).toBe('worker two');
  });

  it('answers 404 (never index.html) for a missing file under /assets/, while keeping the SPA fallback elsewhere', async () => {
    for (const [method, path] of [
      ['GET', '/assets/'],
      ['GET', '/assets/AnalyticsView-old12345.js'],
      ['HEAD', '/assets/AnalyticsView-old12345.js'],
      ['GET', '/assets/missing.css'],
      ['GET', '/assets/sub/missing-AbCd1234.js'],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(await res.text()).not.toContain('<!doctype html>');
    }
    for (const path of ['/some/client/route', '/assets']) {
      const spa = await app.request(path);
      expect(spa.status, path).toBe(200);
      expect(await spa.text()).toBe('<!doctype html>');
    }
  });

  it.each([
    ['GET', '/'], ['GET', '/index.html'], ['GET', '/some/client/route'], ['GET', '/path%99'], ['GET', '/sw.js'], ['GET', '/icon.svg'],
    ['GET', '/manifest.webmanifest'], ['GET', '/assets/logo.svg'], ['HEAD', '/sw.js'],
    ['POST', '/'], ['DELETE', '/sw.js'], ['OPTIONS', '/sw.js'], ['OPTIONS', HASHED], ['POST', HASHED],
    ['GET', '/sw.js', 'bytes=0-3'], ['GET', HASHED, 'bytes=0-3'],
  ])('answers %s %s %s as the plain file handler does', async (method, path, range?: string) => {
    const plain = new Hono();
    plain.use('/*', serveStatic({ root: client }));
    plain.get('*', serveStatic({ path: join(client, 'index.html') }));
    const [ours, theirs] = await Promise.all([app, plain].map(async (a) => {
      const res = await a.request(path, { method, headers: { 'accept-encoding': 'br', ...(range ? { range } : {}) } });
      return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
    }));
    expect(ours).toEqual(theirs);
  });
});
