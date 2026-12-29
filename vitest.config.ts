import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/test/**/*.test.ts', 'apps/**/test/**/*.test.ts', 'tests/contract/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // each test file owns its own database, so files may run in parallel
  },
});
