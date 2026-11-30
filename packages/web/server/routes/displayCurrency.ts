import { Hono } from 'hono';
import { ValidationError } from '@agentfactory/core';
import type { Core } from '../types.js';
import { rejectService } from '../auth.js';

/** The board's display currency (app_kv): costs stay USD, DKK converts at one human-set rate —
 *  see core/displayCurrency.ts. */
export function displayCurrencyRoutes(core: Core) {
  const r = new Hono();

  r.get('/', (c) => c.json(core.getDisplayCurrency()));

  // Human-only. Core validates the body (ValidationError → 400).
  r.put('/', rejectService, async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new ValidationError('a JSON body is required'); }
    return c.json(core.setDisplayCurrency(body));
  });

  return r;
}
