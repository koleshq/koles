/**
 * An application connects to MCP by OAuth (ADR 0024) as Claude or ChatGPT do: it finds the server by a 401, registers, sends the
 * person to the consent page, exchanges the code — and is gone the moment the person disconnects it.
 */
import { createHash, randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { EMAIL, login, newSession } from './auth.ts';

const CALLBACK = 'http://127.0.0.1:59999/callback';
const shot = (page: Page, name: string) => (process.env.KOLES_E2E_SHOTS ? page.screenshot({ path: `${process.env.KOLES_E2E_SHOTS}/${name}.png`, fullPage: true }) : undefined);
const call = (app: APIRequestContext, token: string) =>
  app.post('/mcp', { headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }, data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'koles_context', arguments: {} } } });

/** Up to the address the person is sent to. */
async function begin(app: APIRequestContext, state = '"0123456789012345678901"') {
  const refused = await app.post('/mcp', { data: {} });
  const metadata = /resource_metadata="([^"]+)"/.exec(refused.headers()['www-authenticate']!)![1]!;
  const { resource, authorization_servers } = await (await app.get(metadata)).json();
  const as = await (await app.get(`${authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  const { client_id } = await (await app.post(as.registration_endpoint, { data: { client_name: 'Test Agent', redirect_uris: ['http://127.0.0.1/callback'] } })).json();
  const verifier = randomBytes(32).toString('base64url');
  const url = `${as.authorization_endpoint}?${new URLSearchParams({ client_id, redirect_uri: CALLBACK, response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', scope: 'read write delete', state, resource })}`;
  return { url, state, resource, client_id, verifier, token_endpoint: as.token_endpoint as string };
}
/** The application's own server on this device: what the browser brings it. */
async function landing(page: Page): Promise<() => Promise<URL>> {
  let at: URL | null = null;
  await page.route('http://127.0.0.1:59999/**', async (r) => {
    at = new URL(r.request().url());
    await r.fulfill({ body: 'done' });
  });
  return async () => {
    await expect.poll(() => at).not.toBeNull();
    return at!;
  };
}

test('sign in, choose a space and scopes, work, disconnect', async ({ browser, playwright, baseURL }) => {
  const app = await playwright.request.newContext({ baseURL });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 900 } });
  const page = await ctx.newPage();
  const landed = await landing(page);
  const o = await begin(app);
  await page.goto(o.url);
  await expect(page).toHaveURL(/\/login$/); // nobody is signed in here: first that, then back to the question
  await login(page, EMAIL.Maria, { goto: false });
  await expect(page.getByTestId('authorize')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Connect Test Agent to Koles?' })).toBeVisible();
  await expect(page.getByTestId('authorize-target')).toContainText('a program on this device (127.0.0.1)');
  await page.getByTestId('authorize-space-acme').check();
  await expect(page.getByTestId('authorize-scope-write')).toBeChecked();
  await expect(page.getByTestId('authorize-scope-delete')).not.toBeChecked(); // asked for, and still the person's to give
  await expect(page.getByText('it asks for this')).toHaveCount(1);
  await shot(page, 'oauth-consent');
  await page.getByTestId('authorize-allow').click();
  const back = await landed();
  expect([back.searchParams.get('state'), back.searchParams.get('iss')]).toEqual([o.state, baseURL]);

  const r = await app.post(o.token_endpoint, { form: { grant_type: 'authorization_code', client_id: o.client_id, code: back.searchParams.get('code')!, redirect_uri: CALLBACK, code_verifier: o.verifier, resource: o.resource } });
  const { access_token, scope } = await r.json();
  expect(scope).toBe('read write');
  expect(await (await call(app, access_token)).text()).toContain('Maria');

  await page.goto('/acme/settings/tokens');
  await expect(page.getByTestId('connector-url')).toHaveText(`${baseURL}/mcp`);
  const row = page.getByTestId('app-row').filter({ hasText: 'Test Agent' });
  await expect(row).toContainText('read, write');
  await shot(page, 'connected-apps');
  await row.getByTestId('app-row-revoke').click();
  await row.getByTestId('app-row-confirm').click();
  await expect(row).toHaveCount(0);
  expect((await call(app, access_token)).status()).toBe(401);
  await ctx.close();
  await app.dispose();
});

test('no, and requests that are not right', async ({ browser, playwright, baseURL }) => {
  const app = await playwright.request.newContext({ baseURL });
  const { ctx, page } = await newSession(browser, EMAIL.Maria);
  await page.setViewportSize({ width: 390, height: 800 });
  const landed = await landing(page);
  const o = await begin(app, 'st');
  await page.goto(o.url.replace('S256', 'plain'));
  await expect(page.getByTestId('authorize-return')).toBeVisible(); // not sent back by itself: the address is a stranger's
  await page.goto(o.url.replace(encodeURIComponent(CALLBACK), encodeURIComponent('https://evil.example/cb')));
  await expect(page.getByTestId('authorize-error')).toBeVisible();
  await page.goto(`${o.url}&state=other`);
  await expect(page.getByTestId('authorize-error')).toBeVisible();
  await page.goto(o.url);
  await expect(page.getByTestId('authorize')).toBeVisible();
  await shot(page, 'oauth-consent-phone');
  await page.getByTestId('authorize-deny').click();
  expect((await landed()).searchParams.get('error')).toBe('access_denied');
  await ctx.close();
  await app.dispose();
});
