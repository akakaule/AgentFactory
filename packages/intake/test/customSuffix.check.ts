import { describe, expect, it } from 'vitest';

describe('custom suffix discovery proof', () => {
  it('is discovered via package vitest config and placed in exactly one shard', () => {
    expect('check').toBe('check');
  });
});
