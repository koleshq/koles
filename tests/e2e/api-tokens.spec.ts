/**
 * API tokens (ADR 0023) through the screen: made from the profile menu, shown once with configs for the clients, works at
 * `/mcp` of the same address, gone from it the moment it is revoked.
 */
import { expect, test, type APIRequestContext } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';

const call = (request: APIRequestContext, token: string) =>
  request.post('/mcp', {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'koles_context', arguments: {} } },
  });

test('a person makes a token, an agent uses it, the person revokes it', async ({ browser, playwright, baseURL }) => {
  const { ctx, page } = await newSession(browser, EMAIL.Maria);
  await page.goto('/acme/inbox');
  await page.getByRole('button', { name: 'Profile and settings' }).click();
  await page.getByTestId('menu-tokens').click();
  await expect(page).toHaveURL(/\/acme\/settings\/tokens$/);
  await expect(page.getByTestId('token-scope-write')).toBeChecked();
  await expect(page.getByTestId('token-scope-delete')).not.toBeChecked();
  await expect(page.getByTestId('token-days')).toHaveValue('30');
  await page.getByTestId('token-name').fill('Laptop');
  await page.getByTestId('token-create').click();

  const token = (await page.getByTestId('token-value').innerText()).trim();
  expect(token).toMatch(/^koles_pat_/);
  await expect(page.getByTestId('token-claude')).toContainText(`${baseURL}/mcp`);
  await expect(page.getByTestId('token-cursor')).toContainText('mcpServers');
  if (process.env.KOLES_E2E_SHOTS) await page.screenshot({ path: `${process.env.KOLES_E2E_SHOTS}/api-tokens.png` });

  const agent = await playwright.request.newContext({ baseURL }); // no cookies of the browser
  const r = await call(agent, token);
  expect(r.status()).toBe(200);
  expect(await r.text()).toContain('Maria');

  await page.getByTestId('token-done').click();
  await expect(page.getByText(token)).toHaveCount(0);
  const row = page.getByTestId('token-row').filter({ hasText: 'Laptop' });
  await row.getByTestId('token-revoke').click();
  await row.getByTestId('token-revoke-confirm').click();
  await expect(row).toHaveCount(0);
  expect((await call(agent, token)).status()).toBe(401);
  await agent.dispose();
  await ctx.close();
});
