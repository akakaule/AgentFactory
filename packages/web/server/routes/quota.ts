import { Hono } from 'hono';
import { ValidationError } from '@agentfactory/core';
import type { Core } from '../types.js';
import { rejectService, rejectServiceOrDelegate } from '../auth.js';

/** How much of each provider's quota is used, per computer, and the limits that alert. */
export function quotaRoutes(core: Core): Hono {
  const r = new Hono();
  r.get('/', (c) => c.json(core.getQuota()));
  r.put('/alerts', rejectService, async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new ValidationError('a JSON body is required'); }
    return c.json({ alertAt: core.setQuotaAlertAt(body) });
  });
  r.put('/fallbacks', rejectServiceOrDelegate, async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new ValidationError('a JSON body is required'); }
    return c.json({ fallbacks: core.setQuotaFallbacks(body) });
  });
  return r;
}
