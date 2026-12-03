import { describe, it, expect } from 'vitest';
import { openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';
import { BoundedTtlCache, createOriginCache } from '../../server/originCache.js';

describe('BoundedTtlCache', () => {
  it('expires entries past TTL and evicts expired then oldest when bounded', () => {
    let now = 1_000;
    const cache = new BoundedTtlCache<string, string>(100, 2, () => now);
    cache.set('a', '1');
    now += 10;
    cache.set('b', '2');
    expect(cache.size).toBe(2);
    expect(cache.get('a')).toEqual({ hit: true, value: '1' });

    // Adding 'c' at capacity evicts the oldest ('b', since 'a' was just refreshed by get)
    now += 10;
    cache.set('c', '3');
    expect(cache.size).toBe(2);
    expect(cache.get('b')).toEqual({ hit: false });
    expect(cache.get('a')).toEqual({ hit: true, value: '1' });
    expect(cache.get('c')).toEqual({ hit: true, value: '3' });

    // Advance past TTL -> entries expire
    now += 200;
    expect(cache.get('a')).toEqual({ hit: false });
    expect(cache.get('c')).toEqual({ hit: false });
  });

  it('deduplicates concurrent async origin lookups', async () => {
    let calls = 0;
    const cache = createOriginCache(async (p) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return `https://github.com/acme/${p.replace(/^.*\//, '')}.git`;
    });
    const [a, b] = await Promise.all([cache.resolve('/repo/app'), cache.resolve('/repo/app')]);
    expect(a).toBe('https://github.com/acme/app.git');
    expect(b).toBe(a);
    expect(calls).toBe(1);
  });
});

describe('shared originCache across workspaces and tasks routes', () => {
  it('shares async origin resolution and invalidates both originCache and baseCache on workspace PATCH', async () => {
    const core = openCore(':memory:');
    core.createWorkspace({ name: 'ws', repoPath: '/repo/one' });
    const t = core.createTask({ title: 'Deliver', spec: 'S', acceptanceCriteria: 'A', workspace: 'ws' });
    core.updateStatus(t.key, 'queued', 'human');
    const claim = core.claimNextTask({ taskKey: t.key, claimedBy: 'w' });
    core.submitResult(t.key, { summary: 'done', executionId: claim!.executionId });
    const sub = core.getTask(t.key).submission!;
    core.updateStatus(t.key, 'delivering', 'human', null, undefined, undefined, { submissionId: sub.id });
    core.beginDelivery(t.key, { provider: 'github', branch: 'feature/t' });
    core.recordDeliveryCheck(t.key, { prState: 'not_found', checksState: 'unknown' });

    let originUrl = 'https://github.com/acme/first.git';
    let baseBranch = 'main';
    let originCalls = 0;
    let baseCalls = 0;

    const app = buildApp(core, {
      resolveOrigin: async (repoPath) => {
        if (repoPath !== '/repo/one') return null;
        originCalls += 1;
        return originUrl;
      },
      detectBaseBranch: async (repoPath) => {
        if (repoPath !== '/repo/one') return null;
        baseCalls += 1;
        return baseBranch;
      },
    });

    // 1. Listing workspaces resolves origin + base once
    const wsRes1 = await app.request('/api/workspaces');
    expect(wsRes1.status).toBe(200);
    expect(originCalls).toBe(1);
    expect(baseCalls).toBe(1);

    // 2. Fetching the delivering task detail reuses the shared originCache (0 extra origin calls!)
    const taskRes1 = await app.request(`/api/tasks/${t.key}`);
    expect(taskRes1.status).toBe(200);
    const taskBody1 = await taskRes1.json() as { createPrUrl?: string };
    expect(taskBody1.createPrUrl).toContain('github.com/acme/first');
    expect(originCalls).toBe(1);

    // 3. Origin and base change on disk; PATCH workspace invalidates BOTH caches
    originUrl = 'https://github.com/acme/second.git';
    baseBranch = 'develop';
    const patchRes = await app.request('/api/workspaces/ws', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ policy: 'updated' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = await patchRes.json() as { profile: { baseBranch: { value: string } } };
    expect(patched.profile.baseBranch.value).toBe('develop');
    expect(originCalls).toBe(2);
    expect(baseCalls).toBe(2);

    // 4. Subsequent task detail sees the invalidated & refreshed origin immediately
    const taskRes2 = await app.request(`/api/tasks/${t.key}`);
    const taskBody2 = await taskRes2.json() as { createPrUrl?: string };
    expect(taskBody2.createPrUrl).toContain('github.com/acme/second');
  });
});
