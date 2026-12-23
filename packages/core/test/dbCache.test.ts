import { describe, it, expect } from 'vitest';
import { openCore } from '../src/index.js';
import { openDb } from '../src/db.js';

const pragma = (db: ReturnType<typeof openDb>, name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() as object)[0];

describe('SQLite page cache', () => {
  it('is only enlarged for the process that asks for it', () => {
    const usual = openDb(':memory:');
    const large = openDb(':memory:', { largeCache: true });
    expect(pragma(usual, 'cache_size')).toBe(-2000); // SQLite's own default
    expect(pragma(usual, 'temp_store')).toBe(0);
    expect(pragma(large, 'cache_size')).toBe(-32000);
    expect(pragma(large, 'temp_store')).toBe(2);
    expect(openCore(':memory:', { largeCache: true }).listTasks({})).toEqual([]);
  });
});
