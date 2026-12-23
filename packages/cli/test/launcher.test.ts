import { afterEach, describe, expect, it } from 'vitest';
import { runStart, runUp } from '../src/commands/lifecycle.js';
import { isPidAlive } from '../src/state.js';
import { checkout, cleanUp, copiesOf, run, waitForCopy } from './checkout.js';

afterEach(cleanUp);

describe('a second launcher in the same checkout', { timeout: 60_000 }, () => {
  for (const [first, firstRun] of [['af start', runStart], ['af up', runUp]] as const) {
    for (const [second, secondRun] of [['af start', runStart], ['af up', runUp]] as const) {
      for (const part of ['intake', 'watcher'] as const) {
        it(`${second} --only ${part} is refused beside an intake that ${first} started`, async () => {
          const root = checkout();
          const firstDone = run(firstRun, root, 'intake');
          const pid = await waitForCopy(root, 'intake');
          if (first === 'af start') expect((await firstDone).code).toBe(0);

          const { code, said } = await run(secondRun, root, part);

          expect(code).toBe(1);
          expect(said).toContain(`intake: PID ${pid}, started `);
          if (first === 'af up') expect(said).toContain(`af up: PID ${process.pid}, started `);
          expect(said).toContain('Nothing was started.');
          expect(copiesOf(root, 'intake')).toEqual([pid]);
          expect(copiesOf(root, 'watcher')).toEqual([]);
          expect(isPidAlive(pid)).toBe(true);
        });
      }
    }
  }
});
