import { defineConfig } from '@playwright/test';

/** The public demo (KOLES_DEMO=1, ADR 0029): a server of its own, as it runs in public — not development mode, and it serves the built app itself. */
const url = 'http://localhost:4018';

export default defineConfig({
  outputDir: 'test-results/demo',
  testDir: 'tests/e2e-demo',
  timeout: 60_000,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: url, headless: true, channel: 'chrome', actionTimeout: 10_000, trace: 'retain-on-failure' },
  webServer: [{ command: 'bash scripts/e2e-demo-server.sh', url: `${url}/v1/health`, reuseExistingServer: false, timeout: 420_000 }],
});
