import { Hono } from 'hono';
import { ValidationError } from '@agentfactory/core';
import type { Core } from '../types.js';
import { rejectServiceOrDelegate } from '../auth.js';
import { readMonthUsage } from '../usageScheduler.js';

export function localUsageRoutes(core: Core, opts: { usageDir: string; onChange?: (() => void) | undefined; now?: (() => number) | undefined }): Hono {
  const r = new Hono();
  r.use('*', rejectServiceOrDelegate);
  r.get('/settings', (c) => c.json(core.getLocalUsageSettings()));
  r.put('/settings', async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new ValidationError('a JSON body is required'); }
    const saved = core.setLocalUsageSettings(body);
    opts.onChange?.();
    return c.json(saved);
  });
  r.get('/', (c) => {
    const nowMs = (opts.now ?? Date.now)();
    return c.json(readMonthUsage(opts.usageDir, c.req.query('month') ?? new Date(nowMs).toISOString().slice(0, 7), nowMs));
  });
  return r;
}
