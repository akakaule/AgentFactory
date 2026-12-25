import { describe, expect, it } from 'vitest';

describe('integration suffix collision proof', () => {
  it('runs in exactly one shard despite matching test/transitions.test.ts suffix', () => {
    expect(1 + 1).toBe(2);
  });
});
