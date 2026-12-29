/**
 * Webhooks (ADR 0027) through the screen: an owner makes an outgoing one, an incoming one whose message shows in the channel
 * under its name, gives it a new address and revokes it; a member finds nothing to manage.
 */
import { expect, test } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';

test('an owner manages webhooks; a message in Slack’s format reaches the channel', async ({ browser, playwright, baseURL }) => {
  const { ctx, page } = await newSession(browser, EMAIL.Alex);
  await page.goto('/acme/inbox');
  await page.getByRole('button', { name: 'Profile and settings' }).click();
  await page.getByTestId('menu-webhooks').click();
  await expect(page).toHaveURL(/\/acme\/settings\/webhooks$/);

  // an address inside a network is refused before anything is sent
  await page.getByTestId('webhook-name').fill('CI');
  await page.getByTestId('webhook-url').fill('https://127.0.0.1/hook');
  await page.getByTestId('webhook-create').click();
  await expect(page.getByTestId('webhooks').getByRole('alert')).toBeVisible();

  const hook = `CI e2e ${Date.now()}`;
  await page.getByTestId('incoming-name').fill(hook);
  await page.getByTestId('incoming-place').selectOption({ label: '#general' });
  await page.getByTestId('incoming-create').click();
  const url = (await page.getByTestId('incoming-value').innerText()).trim();
  const outside = await playwright.request.newContext({ baseURL });
  const say = (to: string, text: string) => outside.post(new URL(to).pathname, { data: { text } });
  const word = `green ${Date.now()}`;
  expect(await (await say(url, `Build *${word}* <https://ci.example/1|log>`)).text()).toBe('ok');
  if (process.env.KOLES_E2E_SHOTS) await page.screenshot({ path: `${process.env.KOLES_E2E_SHOTS}/webhooks.png`, fullPage: true });

  await page.getByTestId('incoming-done').click();
  await expect(page.getByText(url)).toHaveCount(0);
  const row = page.getByRole('listitem').filter({ has: page.getByTestId('incoming-row').filter({ hasText: hook }) });
  await row.getByTestId('incoming-rotate').click();
  const next = (await page.getByTestId('incoming-value').innerText()).trim();
  expect((await say(url, 'x')).status()).toBe(403);
  await row.getByTestId('incoming-row-revoke').click();
  await row.getByTestId('incoming-row-confirm').click();
  await expect(row).toHaveCount(0);
  expect((await say(next, 'x')).status()).toBe(403);

  await page.goto('/acme/m/messenger');
  await page.getByRole('navigation', { name: 'Messages' }).getByRole('link', { name: '# general' }).click();
  const message = page.getByTestId('message').filter({ hasText: word });
  await expect(message.getByTestId('message-author')).toHaveText(hook);
  await expect(message.getByRole('link', { name: 'log' })).toHaveAttribute('href', 'https://ci.example/1');
  await outside.dispose();
  await ctx.close();
});

test('a member has no webhooks to manage', async ({ browser }) => {
  const { ctx, page } = await newSession(browser, EMAIL.Maria);
  await page.goto('/acme/settings/webhooks');
  await expect(page.getByText('Only an owner or an admin of the space sees its webhooks.')).toBeVisible();
  await page.getByRole('button', { name: 'Profile and settings' }).click();
  await expect(page.getByTestId('menu-tokens')).toBeVisible();
  await expect(page.getByTestId('menu-webhooks')).toHaveCount(0);
  await ctx.close();
});
