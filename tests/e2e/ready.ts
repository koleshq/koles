/**
 * Runs once before the first test of a stack: the two servers answer already (`webServer` of playwright.config.ts), but the dev web
 * server has compiled nothing yet. Its first page builds the whole client, several stacks at the same moment, and that time went
 * into the first test's own waits. Here a person signs in and opens every lazily loaded part once, so tests start on a warm app.
 */
import { chromium, expect, type FullConfig } from '@playwright/test';
import { EMAIL, login } from './auth.ts';

/** One page of each part loaded on demand: tasks, messages, the dev screens. */
const PARTS = ['/acme/m/tasks', '/acme/m/messenger', '/acme/dev', '/acme/inbox', '/acme/settings/webhooks'];
const COLD_MS = 60_000;

export default async function ready(config: FullConfig) {
  const { baseURL, headless } = config.projects[0]!.use;
  const browser = await chromium.launch({ channel: 'chrome', headless }); // whichever engine the tests are for
  try {
    const page = await browser.newPage({ baseURL });
    await page.goto('/login', { timeout: COLD_MS });
    await expect(page.getByTestId('login-email')).toBeVisible({ timeout: COLD_MS });
    await login(page, EMAIL.Alex, { goto: false });
    for (const part of PARTS) {
      await page.goto(part, { timeout: COLD_MS, waitUntil: 'networkidle' });
      await expect(page.getByTestId('conn')).toHaveText('online', { timeout: COLD_MS });
    }
  } finally {
    await browser.close();
  }
}
