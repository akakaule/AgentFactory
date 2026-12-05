import { resolveOriginUrlAsync } from '@agentfactory/core';

/** Bounded TTL cache: evicts expired entries first, then oldest entries when at capacity. */
export class BoundedTtlCache<K, V> {
  private readonly entries = new Map<K, { value: V; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 256,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: K): { hit: true; value: V } | { hit: false } {
    const entry = this.entries.get(key);
    if (!entry) return { hit: false };
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return { hit: false };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { hit: true, value: entry.value };
  }

  set(key: K, value: V): void {
    const now = this.now();
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      for (const [k, v] of this.entries) {
        if (v.expiresAt <= now) this.entries.delete(k);
      }
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
  }

  delete(key: K): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export type OriginUrlResolver = (repoPath: string) => string | null | Promise<string | null>;

export interface SharedOriginCache {
  resolve(repoPath: string): Promise<string | null>;
  invalidate(repoPath: string): void;
}

export const ORIGIN_CACHE_TTL_MS = 60_000;
export const ORIGIN_CACHE_MAX_ENTRIES = 256;

/** Shared async origin-URL cache backed by a bounded TTL cache with in-flight deduplication. */
export function createOriginCache(
  resolver: OriginUrlResolver = resolveOriginUrlAsync,
  ttlMs = ORIGIN_CACHE_TTL_MS,
  maxEntries = ORIGIN_CACHE_MAX_ENTRIES,
  now: () => number = Date.now,
): SharedOriginCache {
  const cache = new BoundedTtlCache<string, string | null>(ttlMs, maxEntries, now);
  const inflight = new Map<string, Promise<string | null>>();

  return {
    async resolve(repoPath: string): Promise<string | null> {
      const hit = cache.get(repoPath);
      if (hit.hit) return hit.value;
      const pending = inflight.get(repoPath);
      if (pending) return pending;
      const p = Promise.resolve(resolver(repoPath))
        .then((url) => {
          cache.set(repoPath, url);
          return url;
        })
        .finally(() => {
          inflight.delete(repoPath);
        });
      inflight.set(repoPath, p);
      return p;
    },
    invalidate(repoPath: string): void {
      cache.delete(repoPath);
    },
  };
}
