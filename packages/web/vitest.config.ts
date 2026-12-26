import { configDefaults, defineConfig } from 'vitest/config';

// node:sqlite is a prefix-only builtin that Vite misclassifies; re-export the real builtin
// via a virtual module. Required because tests import @agentfactory/core (which loads
// node:sqlite). See packages/core/vitest.config.ts for the full rationale.
export const nodeSqliteShim = {
  name: 'node-sqlite-virtual',
  enforce: 'pre' as const,
  resolveId(id: string) { return id === 'node:sqlite' ? '\0virtual:node-sqlite' : null; },
  load(id: string) {
    if (id === '\0virtual:node-sqlite') {
      return [
        "import { createRequire } from 'node:module';",
        'const _require = createRequire(import.meta.url);',
        "const _sqlite = _require('node:sqlite');",
        'export const DatabaseSync = _sqlite.DatabaseSync;',
        'export const StatementSync = _sqlite.StatementSync;',
        'export default _sqlite;',
      ].join('\n');
    }
    return null;
  },
};

// Server (and any non-client) tests run in plain Node without React or browser setup.
// Client tests live in vitest.client.config.ts; both projects are paired in vitest.workspace.ts.
export default defineConfig({
  plugins: [nodeSqliteShim],
  test: {
    name: '@agentfactory/web:server',
    environment: 'node',
    exclude: [...configDefaults.exclude, 'test/client/**'],
  },
});
