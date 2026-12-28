// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { api, REQUEST_TIMEOUT_MS } from '../../client/src/api.js';

// Regression: when the browser's per-host connection pool is starved (long-lived SSE streams
// across tabs / stale sockets after a server restart), a fetch is queued but never sent. An
// unbounded request then hangs forever and leaves the UI stuck (e.g. a "Creating…" button
// that never returns). req() must abort after REQUEST_TIMEOUT_MS and reject so the form can
// recover instead of spinning indefinitely.
describe('api request timeout', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('rejects with a timeout error when a request never resolves', async () => {
    // A fetch that only ever settles when its abort signal fires — mirrors a real stuck request.
    global.fetch = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    })) as unknown as typeof fetch;

    const pending = api.createTask({ title: 'T', spec: 'S' });
    const assertion = expect(pending).rejects.toThrow(/timed out/i);

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await assertion;
  });

  it('resolves normally and clears the timer when the request completes in time', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ key: 'AF-1' }), {
      status: 201, headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;

    await expect(api.createTask({ title: 'T', spec: 'S' })).resolves.toMatchObject({ key: 'AF-1' });
  });
});

describe('task dependency API', () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({
      key: 'AF-2',
      dependencies: [],
      dependents: [],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
  });

  afterEach(() => vi.restoreAllMocks());

  it('adds a dependency with both task keys URL-encoded', async () => {
    await api.addTaskDependency('AF 2/α', 'AF/1 ?');

    expect(fetch).toHaveBeenCalledWith(
      '/api/tasks/AF%202%2F%CE%B1/dependencies/AF%2F1%20%3F',
      expect.objectContaining({ method: 'PUT' }),
    );
  });

  it('removes a dependency with both task keys URL-encoded', async () => {
    await api.removeTaskDependency('AF 2/α', 'AF/1 ?');

    expect(fetch).toHaveBeenCalledWith(
      '/api/tasks/AF%202%2F%CE%B1/dependencies/AF%2F1%20%3F',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});

describe('spend API', () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => new Response('{"month":"2026-10","dataUpTo":null,"rows":[]}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
  });

  afterEach(() => vi.restoreAllMocks());

  it('always sends the month and omits the workspace only for absent or empty values', async () => {
    await api.getSpend('2026-10');
    await api.getSpend('2026-10', '');

    expect(fetch).toHaveBeenNthCalledWith(1, '/api/analytics/spend?month=2026-10', expect.anything());
    expect(fetch).toHaveBeenNthCalledWith(2, '/api/analytics/spend?month=2026-10', expect.anything());
  });

  it('encodes workspace names and sends literal all', async () => {
    await api.getSpend('2026-09', 'repo a/α');
    await api.getSpend('2026-09', 'all');

    expect(fetch).toHaveBeenNthCalledWith(1, '/api/analytics/spend?month=2026-09&workspace=repo+a%2F%CE%B1', expect.anything());
    expect(fetch).toHaveBeenNthCalledWith(2, '/api/analytics/spend?month=2026-09&workspace=all', expect.anything());
  });
});

describe('API error status', () => {
  afterEach(() => vi.restoreAllMocks());

  it('carries the HTTP status on the thrown error so callers can tell 404 from 401', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ message: 'task AF-999 not found' }), {
      status: 404, headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;

    await expect(api.getTask('AF-999')).rejects.toMatchObject({ message: 'task AF-999 not found', status: 404 });
  });
});

describe('deciding on what was shown', () => {
  afterEach(() => vi.restoreAllMocks());
  const answer = (status: number, json: unknown) => { global.fetch = vi.fn(async () => new Response(JSON.stringify(json), { status })) as unknown as typeof fetch; };
  const shown = { submissionId: 3, headSha: 'a'.repeat(40), cards: ['0123456789abcdef'] };
  const sent = () => JSON.parse(String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body)) as unknown;

  it('names the submission, the commit and the cards for both decisions', async () => {
    answer(200, {});
    await api.approve('AF-1', 'Tried it.', shown);
    expect(sent()).toEqual({ reason: 'Tried it.', ...shown });
    answer(200, {});
    await api.requestChanges('AF-1', 'Again.', shown);
    expect(sent()).toEqual({ feedback: 'Again.', ...shown });
  });

  it('keeps the code of a refusal; no answer at all has no status', async () => {
    answer(409, { message: 'changed', code: 'cards_changed', cards: [] });
    await expect(api.approve('AF-1', 'x', shown)).rejects.toMatchObject({ message: 'changed', status: 409, code: 'cards_changed' });
    global.fetch = vi.fn(async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch;
    await expect(api.getLook('AF-1')).rejects.not.toHaveProperty('status');
  });
});
