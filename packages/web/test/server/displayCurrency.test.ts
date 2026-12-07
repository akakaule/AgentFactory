import { describe, it, expect, beforeEach } from 'vitest';
import { openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

const put = (app: ReturnType<typeof buildApp>, body: unknown, headers: Record<string, string> = {}) =>
  app.request('/api/display-currency', { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

describe('display-currency REST API', () => {
  let core: ReturnType<typeof openCore>;
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    core = openCore(':memory:');
    app = buildApp(core);
  });

  it('GET returns USD until a currency is saved', async () => {
    const res = await app.request('/api/display-currency');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ currency: 'USD', usdToDkk: null });
  });

  it('PUT saves DKK with its rate', async () => {
    const res = await put(app, { currency: 'DKK', usdToDkk: 6.45 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ currency: 'DKK', usdToDkk: 6.45 });
    expect(core.getDisplayCurrency()).toEqual({ currency: 'DKK', usdToDkk: 6.45 });
  });

  it('PUT refuses DKK without a rate with 400', async () => {
    expect((await put(app, { currency: 'DKK', usdToDkk: null })).status).toBe(400);
  });

  it('a service token may read but not change the currency', async () => {
    const tokenApp = buildApp(core, { auth: { mode: 'token' } });
    const service = core.createApiToken({ label: 'reviewer', isService: true }).token;
    const auth = { authorization: `Bearer ${service}` };
    expect((await tokenApp.request('/api/display-currency', { headers: auth })).status).toBe(200);
    expect((await put(tokenApp, { currency: 'DKK', usdToDkk: 6.45 }, auth)).status).toBe(403);
    expect(core.getDisplayCurrency()).toEqual({ currency: 'USD', usdToDkk: null });
  });
});
