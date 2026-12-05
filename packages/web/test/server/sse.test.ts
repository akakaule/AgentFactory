import { describe, it, expect } from 'vitest';
import { openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

// read decoded chunks for up to `ms`, then cancel the reader so the server loop can exit
async function collect(res: Response, ms: number): Promise<string> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = '';
  let stop = false;
  const timer = setTimeout(() => { stop = true; }, ms);
  try {
    while (!stop) {
      const race = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value?: undefined }>((r) => setTimeout(() => r({ done: true }), ms)),
      ]);
      if (race.done) break;
      if (race.value) text += dec.decode(race.value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
  return text;
}

// Read chunks from an already-acquired reader for up to `ms`, then cancel.
async function collectReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): Promise<string> {
  const dec = new TextDecoder();
  let text = '';
  let stop = false;
  const timer = setTimeout(() => { stop = true; }, ms);
  try {
    while (!stop) {
      const race = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value?: undefined }>((r) => setTimeout(() => r({ done: true }), ms)),
      ]);
      if (race.done) break;
      if (race.value) text += dec.decode(race.value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
  }
  return text;
}

describe('SSE /events', () => {
  it('emits an initial version event', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { sseIntervalMs: 20 });
    const res = await app.request('/events');
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    const text = await collect(res, 150);
    expect(text).toContain('event: version');
  });

  it('pushes a new version event after a mutation, with a higher value', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { sseIntervalMs: 20 });
    const res = await app.request('/events');

    // Acquire ONE reader for the entire test lifetime
    const reader = res.body!.getReader();

    // Drain initial events (initial version + a couple of pings) for ~80ms
    await collectReader(reader, 80);

    // Mutate: this advances getVersion()
    core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    // Collect what comes after the mutation for ~200ms
    const after = await collectReader(reader, 200);

    // Release the stream so the server loop can exit
    await reader.cancel().catch(() => {});

    // A version event carrying the new (non-empty) token should appear after the mutation
    expect(after).toContain('event: version');
    const v = core.getVersion();
    expect(v).not.toBe('');
    expect(after).toContain(v);
  });

  it('shares a single poller across multiple subscribers and stops polling when all disconnect', async () => {
    const core = openCore(':memory:');
    let polls = 0;
    const countedCore = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'getVersion') {
          return () => {
            polls += 1;
            return target.getVersion();
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const app = buildApp(countedCore, { sseIntervalMs: 30 });

    const [r1, r2, r3] = await Promise.all([
      app.request('/events'),
      app.request('/events'),
      app.request('/events'),
    ]);
    const readers = [r1.body!.getReader(), r2.body!.getReader(), r3.body!.getReader()];
    // Drain initial events
    await Promise.all(readers.map((rd) => collectReader(rd, 20)));
    polls = 0;

    // Wait ~110ms (~3 intervals) with 3 subscribers connected: a shared poller calls getVersion ~3-4 times,
    // NOT 9-12 times as per-client loops would.
    await new Promise((r) => setTimeout(r, 110));
    const pollsWhileConnected = polls;
    expect(pollsWhileConnected).toBeGreaterThanOrEqual(2);
    expect(pollsWhileConnected).toBeLessThanOrEqual(5);

    // Mutate and verify ALL 3 subscribers receive the broadcast
    core.createTask({ title: 'Broadcast', spec: 'S', acceptanceCriteria: 'A' });
    const expected = core.getVersion();
    const chunks = await Promise.all(readers.map((rd) => collectReader(rd, 120)));
    for (const chunk of chunks) {
      expect(chunk).toContain('event: version');
      expect(chunk).toContain(expected);
    }

    // Disconnect all subscribers
    await Promise.all(readers.map((rd) => rd.cancel().catch(() => {})));
    await new Promise((r) => setTimeout(r, 50));
    const pollsAfterDisconnect = polls;
    await new Promise((r) => setTimeout(r, 110));
    expect(polls).toBe(pollsAfterDisconnect);
  });

  it('survives transient getVersion errors (e.g. SQLITE_BUSY) without killing streams', async () => {
    const core = openCore(':memory:');
    let failRemaining = 0;
    const flakyCore = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'getVersion') {
          return () => {
            if (failRemaining > 0) {
              failRemaining -= 1;
              throw new Error('SQLITE_BUSY: database is locked');
            }
            return target.getVersion();
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const app = buildApp(flakyCore, { sseIntervalMs: 20 });
    const res = await app.request('/events');
    const reader = res.body!.getReader();
    await collectReader(reader, 40);

    // Trigger transient errors on the next 3 polls, then mutate
    failRemaining = 3;
    await new Promise((r) => setTimeout(r, 80));
    core.createTask({ title: 'After busy', spec: 'S', acceptanceCriteria: 'A' });
    const after = await collectReader(reader, 160);
    await reader.cancel().catch(() => {});

    expect(after).toContain('event: version');
    expect(after).toContain(core.getVersion());
  });
});
