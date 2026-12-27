import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type WorkspaceSpec } from 'vitest/node';

// Slowest test files seeded across the four CI shards first; all other files Vitest
// discovers go round-robin. Registered only when `VITEST_SHARD_MANIFEST` is set so
// local runs (including `--shard` and `--sequence.shuffle`) keep Vitest's defaults.
const FOUR_SHARD_SEEDS = [
  ['packages/cli/test/restart.test.ts'],
  ['packages/cli/test/commandsTogether.test.ts'],
  ['packages/mcp/test/taskGit.test.ts', 'packages/cli/test/stateFile.test.ts'],
  ['packages/web/test/client/LiveView.test.tsx', 'packages/cli/test/processIdentity.test.ts'],
];

class SeededShardSequencer extends BaseSequencer {
  override async shard(files: WorkspaceSpec[]): Promise<WorkspaceSpec[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return files;
    const { index, count } = shard;
    const root = this.ctx.config.root;

    const entries = files
      .map((spec) => ({ spec, rel: relative(root, spec.moduleId).replaceAll('\\', '/') }))
      .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

    const manifestPath = process.env.VITEST_SHARD_MANIFEST;
    if (manifestPath) {
      appendFileSync(manifestPath, `${entries.map((e) => e.rel).join('\n')}\n`, 'utf8');
    }

    const buckets: WorkspaceSpec[][] = Array.from({ length: count }, () => []);
    const assigned = new Set<string>();

    if (count === FOUR_SHARD_SEEDS.length) {
      const byRel = new Map(entries.map((e) => [e.rel, e.spec]));
      for (let i = 0; i < count; i++) {
        for (const seed of FOUR_SHARD_SEEDS[i]!) {
          const spec = byRel.get(seed);
          if (spec && !assigned.has(seed)) {
            buckets[i]!.push(spec);
            assigned.add(seed);
          }
        }
      }
    }

    let next = 0;
    for (const { spec, rel } of entries) {
      if (assigned.has(rel)) continue;
      buckets[next % count]!.push(spec);
      next += 1;
    }

    return buckets[index - 1] ?? [];
  }
}

// Options for the whole run; the projects are in vitest.workspace.ts. Vitest reads the worker count
// only here, not from a package's config. Starting a process on Windows costs far more than on Linux,
// and many tests start real git: with a worker per core they wait for each other, and the suite is
// both slower and past its time limits.
export default defineConfig({
  test: {
    ...(process.platform === 'win32' ? { maxWorkers: 3, minWorkers: 1 } : {}),
    ...(process.env.VITEST_SHARD_MANIFEST ? { sequence: { sequencer: SeededShardSequencer } } : {}),
  },
});
