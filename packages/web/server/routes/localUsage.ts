import { Hono } from 'hono';
import { summarizeLocalUsageMonth, ValidationError } from '@agentfactory/core';
import type { Core } from '../types.js';
import { rejectServiceOrDelegate } from '../auth.js';
import { hasAnyDayFile, readMonthUsage } from '../usageScheduler.js';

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
    const data = readMonthUsage(opts.usageDir, c.req.query('month') ?? new Date(nowMs).toISOString().slice(0, 7), nowMs);
    return c.json({ ...data, hasAnyFiles: hasAnyDayFile(opts.usageDir), exactSplitFrom: core.exactSplitFrom(), summary: summarizeLocalUsageMonth(data.days) });
  });
  return r;
}
