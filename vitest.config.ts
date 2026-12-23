import { defineConfig } from 'vitest/config';

// Options for the whole run; the projects are in vitest.workspace.ts. Vitest reads the worker count
// only here, not from a package's config. Starting a process on Windows costs far more than on Linux,
// and many tests start real git: with a worker per core they wait for each other, and the suite is
// both slower and past its time limits.
export default defineConfig({
  test: process.platform === 'win32' ? { maxWorkers: 3, minWorkers: 1 } : {},
});
