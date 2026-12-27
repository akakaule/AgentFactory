import { describe, it, expect } from 'vitest';
import { brotliDecompressSync } from 'node:zlib';
import { openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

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
  });
});
