import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { nodeSqliteShim } from './vitest.config.ts';

// Client tests default to jsdom + React + browser setup so new client tests work out of
// the box. DOM-free client tests opt into Node with `// @vitest-environment node`.
export default defineConfig({
  plugins: [react(), nodeSqliteShim],
  test: {
    name: '@agentfactory/web:client',
    environment: 'jsdom',
    include: ['test/client/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    setupFiles: ['./test/setup.client.ts'],
  },
});
