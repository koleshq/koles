/**
 * The public demo in a browser (ADR 0029): one click and a person is in a living workspace; the strip says whose data it is not;
 * what is switched off is not offered; what one visitor writes, another never sees, and markup stays text; an upload is a small
 * picture; after `kolesctl demo reset` an open tab is back at the door, and behind it is a new workspace.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';

test.describe.configure({ mode: 'serial' });

const root = path.resolve(import.meta.dirname, '../..');
const RUN = Math.random().toString(36).slice(2, 7);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const slugOf = (p: Page) => new URL(p.url()).pathname.split('/')[1]!;
const online = (p: Page) => expect.poll(() => p.evaluate(() => window.__koles?.store.conn)).toBe('online');
const message = (p: Page, text: string) => p.getByTestId('feed').getByTestId('message').filter({ hasText: text });

async function enter(p: Page): Promise<string> {
  await p.goto('/');
  await p.getByTestId('demo-enter').click();
  await expect(p.getByTestId('demo-banner')).toBeVisible({ timeout: 30_000 });
  await online(p);
  return slugOf(p);
}

/** What the server answers this browser about a space. */
const read = (p: Page, space: string, url: string) => p.evaluate(([s, u]) => fetch(u!, { headers: { 'x-koles-space': s! } }).then(async (r) => ({ status: r.status, text: await r.text() })), [space, url]);

let page: Page;
let space = '';
/** What would mean that somebody's markup ran. */
const dialogs: string[] = [];

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
});
test.afterAll(() => page.close());

test('the door: one button, no form; behind it a workspace with people, talk and a plan', async () => {
  await page.goto('/');
  await expect(page.getByTestId('demo-enter')).toHaveText('Enter demo');
  await expect(page.getByTestId('demo-terms')).toContainText('Demo data resets every day: next at');
  await expect(page.getByTestId('login-email')).toHaveCount(0);
  space = await enter(page);
  expect(space).toMatch(/^demo-[0-9a-f]{10}$/);
  await expect(page.getByTestId('demo-banner')).toContainText('Demo — data resets every day');

  await page.goto(`/${space}/m/messenger`);
  await page.getByTestId('messenger-nav-channel-launch').click();
  await expect(message(page, 'could you look at the support training plan')).toBeVisible();
  await page.goto(`/${space}/m/tasks`);
  await page.getByTestId('tasks-nav-project-LAUNCH').click();
  await page.getByTestId('layout-gantt').click();
  await expect(page.getByTestId('gantt')).toContainText('Soft launch with 200 riders');
  await page.goto(`/${space}/inbox`);
  await expect(page.getByText('could you look at the support training plan').first()).toBeVisible();
});

test('what is switched off is not offered: tokens, new spaces, other accounts, leaving', async () => {
  await page.getByTestId('profile-button').click();
  await expect(page.getByTestId('menu-sign-out')).toHaveText('Leave the demo');
  for (const id of ['menu-tokens', 'menu-webhooks', 'menu-modules', 'menu-push']) await expect(page.getByTestId(id)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.goto(`/${space}/settings/members`);
  await expect(page.getByTestId('member-row')).toHaveCount(6);
  for (const id of ['space-leave', 'member-role-select', 'member-remove']) await expect(page.getByTestId(id)).toHaveCount(0);
  // and by hand it is refused in words
  const r = await page.evaluate(async (s) => (await fetch('/v1/tokens', { method: 'POST', headers: { 'content-type': 'application/json', 'x-koles-space': s }, body: '{"name":"t"}' })).status, space);
  expect(r).toBeGreaterThanOrEqual(400);
});

test('markup is text, and another visitor has a workspace of their own', async ({ browser }) => {
  const evil = `<img src=x onerror="alert(1)"> [link](javascript:alert(2)) ${RUN}`;
  await page.goto(`/${space}/m/messenger`);
  await page.getByTestId('messenger-nav-channel-general').click();
  const box = page.getByTestId('composer-input').last();
  await box.fill(evil);
  await box.press('Enter');
  await expect(message(page, RUN)).toContainText('<img src=x');
  await page.reload();
  await expect(message(page, RUN)).toBeVisible();
  expect(await page.locator('[data-testid=message] img[src="x"], [data-testid=message] a[href^="javascript"]').count()).toBe(0);
  expect(dialogs).toEqual([]);

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const other = await context.newPage();
  const theirs = await enter(other); // on a phone: the strip is there too
  expect(theirs).not.toBe(space);
  await other.goto(`/${theirs}/search`);
  await expect(other.getByTestId('demo-banner')).toBeVisible();
  const search = `/v1/search?q=${RUN}`;
  await expect.poll(async () => (await read(page, space, search)).text).toContain(RUN);
  expect((await read(other, theirs, search)).text).not.toContain('onerror');
  expect((await read(other, space, '/v1/me')).status).toBe(403);
  await context.close();
});

test('an upload is a small picture, and a refusal says so', async () => {
  await page.goto(`/${space}/m/tasks`);
  await page.getByTestId('tasks-nav-project-LAUNCH').click();
  await page.getByTestId('layout-list').click();
  const task = page.locator('[data-testid=task-row][data-title="Train the support team"]');
  await task.hover();
  await task.getByTestId('task-attachments-toggle').click();
  const panel = page.getByTestId('attachments');
  const input = panel.getByTestId('attachment-input');
  await input.setInputFiles({ name: 'page.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(3)"/>') });
  await expect(panel).toContainText('The demo takes only pictures');
  await input.setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]) });
  await expect(panel).toContainText('is too large: one file can be up to 2');
  await input.setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: PNG });
  await expect(panel.locator('[data-testid=attachment-row][data-name="dot.png"]')).toBeVisible();
});

test('kolesctl demo reset: the open tab is at the door again, and behind it is a new workspace', async () => {
  const DATABASE_URL = `postgres://postgres@localhost:${process.env.KOLES_PG_PORT ?? 54329}/koles_e2e_demo`;
  const { stdout } = await promisify(execFile)(process.execPath, ['packages/cli/src/main.ts', 'demo', 'reset'], { cwd: root, env: { ...process.env, DATABASE_URL } });
  expect(stdout).toContain('new workspaces are ready');
  await expect(page.getByTestId('demo-enter')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('demo-enter').click();
  await expect(page.getByTestId('demo-banner')).toBeVisible({ timeout: 30_000 });
  expect(slugOf(page)).not.toBe(space);
  await page.goto(`/${slugOf(page)}/m/messenger`);
  await page.getByTestId('messenger-nav-channel-general').click();
  await expect(message(page, 'Build 42 is out')).toBeVisible();
  await expect(message(page, RUN)).toHaveCount(0);
  // the caches of the first life are gone from this browser: there is one, and the texts kept in it
  const caches = (await page.evaluate(() => indexedDB.databases())).flatMap((d) => (d.name?.startsWith('koles:') ? [d.name] : []));
  expect(caches.filter((n) => !n.endsWith(':kept'))).toHaveLength(1);
  expect(caches).toHaveLength(2);
});
