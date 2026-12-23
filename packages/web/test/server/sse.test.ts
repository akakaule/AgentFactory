import { afterEach, describe, it, expect, vi } from 'vitest';
import { openCore } from '@agentfactory/core';
import { buildApp } from '../../server/app.js';

const open: Array<{ close: () => Promise<void> }> = [];

/**
 * The one reader of a subscription, reading from start to end. A second reader, or a read given up
 * on after a while, would take an event the test then waits for: the server sends a version once.
 */
function subscribe(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const versions: string[] = [];
  let buffered = '';
  let arrived = (): void => {};
  const reading = (async () => {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      buffered += decoder.decode(chunk.value, { stream: true });
      const events = buffered.split('\n\n');
      buffered = events.pop()!; // the event still being received
      for (const event of events) {
        if (/^event: version$/m.test(event)) versions.push(/^data: (.*)$/m.exec(event)![1]!);
      }
      arrived();
    }
  })();
  const sub = {
    /** The next version the server sent, however long the machine takes to send it (at most 4 s). */
    async nextVersion(): Promise<string> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('no version event within 4 s')), 4_000);
      });
      try {
        while (versions.length === 0) await Promise.race([new Promise<void>((r) => { arrived = r; }), late]);
        return versions.shift()!;
      } finally {
        clearTimeout(timer);
      }
    },
    async close(): Promise<void> {
      await reader.cancel();
      await reading;
    },
  };
  open.push(sub);
  return sub;
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('SSE /events', () => {
  afterEach(async () => {
    vi.useRealTimers();
    // Closing a stream lets the server's loop for it end.
    for (const sub of open.splice(0)) await sub.close();
  });

  it('emits an initial version event', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { sseIntervalMs: 20 });
    const res = await app.request('/events');
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    expect(await subscribe(res).nextVersion()).toBe(core.getVersion());
  });

  it('pushes a new version event after a mutation, with a higher value', async () => {
    const core = openCore(':memory:');
    const app = buildApp(core, { sseIntervalMs: 20 });
    const events = subscribe(await app.request('/events'));
    const before = await events.nextVersion();

    core.createTask({ title: 'T', spec: 'S', acceptanceCriteria: 'A' });

    const after = await events.nextVersion();
    expect(after).toBe(core.getVersion());
    expect(after > before).toBe(true);
  });

  it('shares a single poller across multiple subscribers and stops polling when all disconnect', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); // the poller's clock, and nothing else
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

    const responses = await Promise.all([app.request('/events'), app.request('/events'), app.request('/events')]);
    const subs = responses.map(subscribe);
    await Promise.all(subs.map((sub) => sub.nextVersion()));
    await settle(); // each stream joins the poller right after its first event
    polls = 0;

    // Three intervals with 3 subscribers: 3 polls, NOT the 9 of per-client loops.
    vi.advanceTimersByTime(90);
    expect(polls).toBe(3);

    // Mutate and verify ALL 3 subscribers receive the broadcast
    core.createTask({ title: 'Broadcast', spec: 'S', acceptanceCriteria: 'A' });
    vi.advanceTimersByTime(30);
    const expected = core.getVersion();
    expect(await Promise.all(subs.map((sub) => sub.nextVersion()))).toEqual([expected, expected, expected]);

    // Disconnect all subscribers
    await Promise.all(open.splice(0).map((sub) => sub.close()));
    await settle();
    const pollsAfterDisconnect = polls;
    vi.advanceTimersByTime(90);
    expect(polls).toBe(pollsAfterDisconnect);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('survives transient getVersion errors (e.g. SQLITE_BUSY) without killing streams', async () => {
    const core = openCore(':memory:');
    let failRemaining = 0;
    let failed = 0;
    const flakyCore = new Proxy(core, {
      get(target, prop, receiver) {
        if (prop === 'getVersion') {
          return () => {
            if (failRemaining > 0) {
              failRemaining -= 1;
              failed += 1;
              throw new Error('SQLITE_BUSY: database is locked');
            }
            return target.getVersion();
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const app = buildApp(flakyCore, { sseIntervalMs: 20 });
    const events = subscribe(await app.request('/events'));
    await events.nextVersion();

    // The next 3 polls fail; the version of the mutation can only come from a later one.
    failRemaining = 3;
    core.createTask({ title: 'After busy', spec: 'S', acceptanceCriteria: 'A' });

    expect(await events.nextVersion()).toBe(core.getVersion());
    expect(failed).toBe(3);
  });
});
