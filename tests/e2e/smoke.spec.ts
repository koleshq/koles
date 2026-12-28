/**
 * The way of a new customer, end to end and with the browser's console watched: a first sign-in, a team space, a channel and
 * a message, a task and its page, every item of the rail and every tab of the phone. Nothing on the way may write an error to
 * the console, throw, or answer 4xx / 5xx; the app offers only the modules it ships, and an address of a module it does
 * not have says so instead of breaking.
 *
 *   KOLES_E2E_SHOTS=<dir>   also saves screenshots for a look by eye
 */
import { expect, test, type Locator, type BrowserContext, type Page } from '@playwright/test';
import { newSession } from './auth.ts';
import { row } from './tasks-helpers.ts';

test.describe.configure({ mode: 'serial' });

const RUN = Math.random().toString(36).slice(2, 7);
const SLUG = `smoke-${RUN}`;
const SHOTS = process.env.KOLES_E2E_SHOTS;
let page: Page, ctx: BrowserContext;
const problems: string[] = [];
const shot = async (name: string) => SHOTS && (await page.screenshot({ path: `${SHOTS}/${name}.png` }));

test.beforeAll(async ({ browser }) => {
  ({ page, ctx } = await newSession(browser, `owner.${RUN}@${SLUG}.test`));
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`exception: ${e.message}`));
  page.on('response', (r) => r.status() >= 400 && problems.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`));
});
test.afterEach(() => expect(problems.splice(0)).toEqual([]));
test.afterAll(async () => {
  await ctx?.close();
});

test('a team space is created and offers exactly Tasks and Messages', async () => {
  await page.getByTestId('space-name-input').fill(`Smoke ${RUN}`);
  await page.getByTestId('space-create').click();
  await expect(page).toHaveURL(new RegExp(`/${SLUG}/m/tasks$`));
  await expect(page.getByTestId('conn')).toHaveText('online');
  await expect(page.getByTestId('nav-messenger')).toBeVisible();
  const { installed } = (await (await page.request.get('/v1/me', { headers: { 'x-koles-space': SLUG } })).json()) as { installed: Array<{ name: string }> };
  expect(installed.map((m) => m.name).toSorted()).toEqual(['messenger', 'tasks']);
  await shot('space');
});

const colour = (l: Locator) => l.evaluate((e) => getComputedStyle(e).backgroundColor);

test('chat: a channel, a message that survives a reload', async () => {
  await page.getByTestId('nav-messenger').click();
  await page.getByTestId('messenger-new-channel').click();
  const dialog = page.getByTestId('messenger-new-channel-dialog');
  await dialog.getByTestId('messenger-new-channel-name').fill('launch');
  await dialog.getByTestId('messenger-new-channel-chat').check();
  await dialog.getByTestId('messenger-new-channel-create').click();
  await expect(page.getByTestId('messenger-channel-name')).toHaveText('launch');
  await page.getByTestId('composer-input').fill('We ship on Friday');
  await page.getByTestId('composer-input').press('Enter');
  const message = page.getByTestId('message').filter({ hasText: 'We ship on Friday' });
  await expect(message).toBeVisible();
  await expect(page.getByTestId('pending')).toHaveText('0');
  await page.reload();
  await expect(message).toBeVisible();
  // one person, one colour: the avatar beside the message and the one in the rail
  const mine = page.getByRole('button', { name: 'Profile and settings' }).locator('span.rounded-full').first();
  expect(await colour(message.locator('span.rounded-full').first())).toBe(await colour(mine));
  await shot('chat');
});

test('tasks: created, opened at its address, completed', async () => {
  await page.getByTestId('nav-tasks').click();
  await page.goto(`/${SLUG}/m/tasks/mine`);
  await page.getByTestId('task-input').fill('Write the release post');
  await page.getByTestId('task-input').press('Enter');
  await expect(row(page, 'Write the release post')).toBeVisible();
  await shot('tasks');
  await row(page, 'Write the release post').getByTestId('row-status').click();
  await expect(row(page, 'Write the release post')).toHaveCount(0);
  await expect(page.getByTestId('pending')).toHaveText('0');
});

test('every link of the rail and of the sidebars opens a screen', async () => {
  await page.goto(`/${SLUG}/m/tasks/today`);
  await expect(page.getByTestId('conn')).toHaveText('online');
  const seen = new Set<string>();
  for (const start of ['m/tasks/today', 'm/messenger', 'inbox', 'settings']) {
    await page.goto(`/${SLUG}/${start}`);
    await expect(page.getByTestId('conn')).toHaveText('online');
    for (const href of await page.locator('a[href^="/"]').evaluateAll((xs) => xs.map((x) => x.getAttribute('href')!))) seen.add(href);
  }
  expect([...seen].filter((h) => /\/m\/(?!tasks|messenger)/.test(h))).toEqual([]);
  expect(seen.size).toBeGreaterThan(3);
  for (const href of seen) {
    await page.goto(href);
    await expect(page.getByTestId('conn'), href).toHaveText('online');
    await expect(page.getByText('is not enabled in this space'), href).toHaveCount(0);
    await expect(page.getByTestId('tasks-unknown-path'), href).toHaveCount(0);
  }
});

test('an address of a module that is not here says so', async () => {
  await page.goto(`/${SLUG}/m/crm`);
  await expect(page.getByText('Module “crm” is not enabled in this space.')).toBeVisible();
  await expect(page.getByTestId('nav-tasks')).toBeVisible();
});

test('the phone: every tab opens', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/${SLUG}/m/tasks`);
  for (const key of ['inbox', 'messenger', 'tasks', 'search', 'you']) {
    const tab = page.locator(`[data-testid=mobile-tab][data-tab=${key}]`);
    await tab.click();
    await expect(tab).toHaveAttribute('aria-current', 'page');
    // nothing is wider than the phone
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await shot(`phone-${key}`);
  }
});
