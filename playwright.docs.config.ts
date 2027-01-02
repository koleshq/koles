import { defineConfig } from '@playwright/test';

/** Documents (ADR 0030) are off by default, so they have a server of their own; everything else is tested without them. Stacks: playwright.config.ts. */
const stack = Number(process.env.KOLES_E2E_STACK ?? 0);
const api = `http://localhost:${4020 + stack}`;
const web = `http://localhost:${5220 + stack}`;

export default defineConfig({
  outputDir: 'test-results/docs',
  testDir: 'tests/e2e-docs',
  globalSetup: './tests/e2e/ready.ts',
  timeout: 60_000,
  workers: 1, // people who write together share one space
  reporter: [['list']],
  use: { baseURL: web, headless: true, channel: 'chrome', actionTimeout: 10_000, trace: 'retain-on-failure' },
  webServer: [
    { command: `KOLES_E2E_MODULES=tasks,messenger,docs KOLES_E2E_STACK=${stack} bash scripts/e2e-server.sh`, url: `${api}/v1/health`, reuseExistingServer: false, timeout: 60_000 },
    { command: `KOLES_API=${api} PORT=${5220 + stack} KOLES_VITE_CACHE=node_modules/.vite-e2e-docs-${stack} pnpm --filter @koles/web dev${stack ? ' --bypass-lock' : ''}`, url: web, reuseExistingServer: false, timeout: 60_000 },
  ],
});
