import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      mediabunny: path.resolve('shorts-editor/node_modules/mediabunny'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    testTimeout: 20_000,
    // Медиафикстуры в .gitignore: без этого шага чистый клон падал на 404.
    globalSetup: ['tests/vitest.media-setup.ts'],
  },
});
