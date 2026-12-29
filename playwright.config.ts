import { defineConfig } from '@playwright/test';

// A stack is a server, a web server and a database of its own. Spec files do not depend on each other, so a full run can be
// split: `KOLES_E2E_STACK=1 playwright test --shard=1/3`, `KOLES_E2E_STACK=2 … --shard=2/3` and so on, at the same time.
const stack = Number(process.env.KOLES_E2E_STACK ?? 0);
const api = `http://localhost:${4020 + stack}`;
const web = `http://localhost:${5220 + stack}`;
// Vite refuses a second dev server of one project; stacks are several on purpose.
const bypassLock = stack ? ' --bypass-lock' : '';

export default defineConfig({
  outputDir: stack ? `test-results/stack-${stack}` : 'test-results',
  testDir: 'tests/e2e',
  globalSetup: './tests/e2e/ready.ts',
  timeout: 60_000,
  workers: 1, // scenarios share one space on purpose: they are about people seeing each other
  reporter: [['list']],
  snapshotPathTemplate: '{testDir}/{testFilePath}-snapshots/{arg}-{projectName}-{platform}{ext}',
  use: { baseURL: web, headless: true, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chrome',
      use: {
        channel: 'chrome',
        // voice messages (M4, D40): a fake microphone (a steady tone) that needs no permission prompt
        launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
        permissions: ['microphone'],
      },
    },
    // what each engine draws its own way. The browsers come with `playwright install --with-deps firefox webkit`
    ...(['firefox', 'webkit'] as const).map((name) => ({ name, testMatch: 'nav-badge-center.spec.ts', use: { browserName: name } })),
  ],
  webServer: [
    { command: `KOLES_E2E_STACK=${stack} bash scripts/e2e-server.sh`, url: `${api}/v1/health`, reuseExistingServer: false, timeout: 60_000 },
    { command: `KOLES_API=${api} PORT=${5220 + stack} KOLES_VITE_CACHE=node_modules/.vite-e2e-${stack} pnpm --filter @koles/web dev${bypassLock}`, url: web, reuseExistingServer: false, timeout: 60_000 },
  ],
});
