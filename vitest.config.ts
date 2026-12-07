import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@cortex/protocol': path.resolve(__dirname, 'packages/protocol/src/index.ts'),
      '@cortex/hub': path.resolve(__dirname, 'packages/hub/src/index.ts'),
      '@cortex/node': path.resolve(__dirname, 'packages/node/src/index.ts'),
      '@cortex/cloud-worker': path.resolve(__dirname, 'packages/cloud-worker/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['packages/*/test/**/*.test.ts', 'test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 20_000,
  },
});
