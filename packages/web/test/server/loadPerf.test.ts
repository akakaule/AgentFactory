import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { Hono } from 'hono';
import { openCore, resolveOriginUrlAsync, resolveBaseRef } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { mountStatic } from '../../server/static.js';

describe('static asset serving (caching, compression, ETag)', () => {
  it('sets immutable Cache-Control on /assets/*, no-cache on index.html, compresses, and handles 304', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-static-'));
    try {
      mkdirSync(join(dir, 'assets'));
      const bigJs = 'export const data = ' + JSON.stringify('hello world '.repeat(400)) + ';\n';
      writeFileSync(join(dir, 'assets', 'index-abc123.js'), bigJs);
      writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>' + 'x'.repeat(1200) + '</body></html>');

      const app = new Hono();
      mountStatic(app, dir);

      // 1. Hashed asset: immutable cache + brotli compression
      const jsRes = await app.request('/assets/index-abc123.js', { headers: { 'accept-encoding': 'gzip, br' } });
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(jsRes.headers.get('content-encoding')).toBe('br');
      expect(jsRes.headers.get('vary')).toContain('Accept-Encoding');
      const etag = jsRes.headers.get('etag');
      expect(etag).toBeTruthy();
      const rawJs = brotliDecompressSync(Buffer.from(await jsRes.arrayBuffer())).toString('utf8');
      expect(rawJs).toBe(bigJs);

      // 2. Conditional GET with matching ETag → 304 Not Modified
      const notMod = await app.request('/assets/index-abc123.js', { headers: { 'if-none-match': etag! } });
      expect(notMod.status).toBe(304);

      // 3. Gzip negotiation
      const gzRes = await app.request('/assets/index-abc123.js', { headers: { 'accept-encoding': 'gzip' } });
      expect(gzRes.status).toBe(200);
      expect(gzRes.headers.get('content-encoding')).toBe('gzip');
      expect(gunzipSync(Buffer.from(await gzRes.arrayBuffer())).toString('utf8')).toBe(bigJs);

      // 4. Shell HTML: no-cache + SPA fallback
      const htmlRes = await app.request('/some/client/route');
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('cache-control')).toBe('no-cache');
      expect(await htmlRes.text()).toContain('<!doctype html>');

      // 5. Missing hashed asset → 404 (never HTML fallback)
      const missingAsset = await app.request('/assets/missing-999.js');
      expect(missingAsset.status).toBe(404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('API response caching, ETag 304, and compression', () => {
  it('compresses /api/tasks, returns 304 on matching ETag, and invalidates immediately on DB mutation', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core);
    // Create enough text so payload exceeds the 1 KB compression threshold
    const t = core.createTask({ title: 'Perf task', spec: 'Detailed specification '.repeat(80), acceptanceCriteria: 'Fast load' });

    const r1 = await app.request('/api/tasks', { headers: { 'accept-encoding': 'br, gzip' } });
    expect(r1.status).toBe(200);
    expect(r1.headers.get('content-encoding')).toBe('br');
    const etag1 = r1.headers.get('etag');
    expect(etag1).toBeTruthy();
    const body1 = JSON.parse(brotliDecompressSync(Buffer.from(await r1.arrayBuffer())).toString('utf8')) as Array<{ key: string; status: string }>;
    expect(body1).toHaveLength(1);
    expect(body1[0]?.key).toBe(t.key);

    // Unchanged DB → 304
    const r304 = await app.request('/api/tasks', { headers: { 'if-none-match': etag1! } });
    expect(r304.status).toBe(304);

    // Same-millisecond direct core mutation must invalidate immediately
    core.updateStatus(t.key, 'queued', 'human');
    const r2 = await app.request('/api/tasks', { headers: { 'if-none-match': etag1! } });
    expect(r2.status).toBe(200);
    expect(r2.headers.get('etag')).not.toBe(etag1);
    const body2 = await r2.json() as Array<{ key: string; status: string }>;
    expect(body2[0]?.status).toBe('queued');

    // summary=true trims long spec/acceptanceCriteria without altering full /api/tasks
    const rSum = await app.request('/api/tasks?summary=true');
    expect(rSum.status).toBe(200);
    const sumBody = await rSum.json() as Array<{ key: string; spec: string; acceptanceCriteria: string }>;
    expect(sumBody).toHaveLength(1);
    expect(sumBody[0]?.spec.length).toBeLessThanOrEqual(301);
    expect(sumBody[0]?.acceptanceCriteria).toBe('');
  });
});

describe('fast git metadata reads', () => {
  it('resolves origin URL and default base ref from a git repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-gitmeta-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/demo.git'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'README.md'), 'hi\n');
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

      expect(await resolveOriginUrlAsync(dir)).toBe('https://github.com/acme/demo.git');
      expect(await resolveBaseRef(dir)).toBe('main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
