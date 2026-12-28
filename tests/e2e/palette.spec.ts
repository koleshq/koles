/**
 * Command palette (ADR 0016 §3): ⌘K / Ctrl+K from any screen, keyboard only. Search opens the found task in its
 * module; “New task: …” runs `tasks.task.create` through the command layer and the other person sees the task live;
 * a guest is not offered commands the guest role may not run; Esc closes and gives the focus back; Recent remembers.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { EMAIL, login, newSession, waitForLetter } from './auth.ts';
import { openProject, row } from './tasks-helpers.ts';

const GUEST = 'gwen.e2e@acme.test'; // non-public domain → no personal space; joins Acme as a guest
const palette = (p: Page) => p.getByTestId('palette');
const item = (p: Page, title: string, group?: string) => p.locator(`[data-testid=palette-item]${group ? `[data-group=${group}]` : ''}`).filter({ has: p.getByTestId('palette-item-title').getByText(title, { exact: true }) });
const active = (p: Page) => p.locator('[data-testid=palette-item][data-active]');

async function openPalette(p: Page) {
  await p.keyboard.press('ControlOrMeta+k');
  await expect(palette(p)).toBeVisible();
  await expect(p.getByTestId('palette-input')).toBeFocused();
}

let alex: Page, maria: Page, alexCtx: BrowserContext, mariaCtx: BrowserContext;

test.beforeAll(async ({ browser }) => {
  ({ page: alex, ctx: alexCtx } = await newSession(browser, EMAIL.Alex));
  ({ page: maria, ctx: mariaCtx } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) {
    await expect(p).toHaveURL(/\/acme\/m\/tasks$/);
    await expect(p.getByTestId('conn')).toHaveText('online');
    await openProject(p);
  }
  await maria.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
});
test.afterAll(async () => {
  await alexCtx?.close();
  await mariaCtx?.close();
});

test('⌘K → part of a task title → the Search result → Enter opens the task at its own address (t/KEY)', async () => {
  await alex.getByTestId('task-input').fill('Renew the Hydra licence');
  await alex.getByTestId('task-input').press('Enter');
  await expect(row(alex, 'Renew the Hydra licence')).toBeVisible();
  await alex.getByTestId('nav-messenger').click(); // start elsewhere: opening must navigate
  await expect(alex).toHaveURL(/\/acme\/m\/messenger/);

  await openPalette(alex);
  await alex.getByTestId('palette-input').fill('hydra lic');
  const hit = item(alex, 'Renew the Hydra licence', 'search');
  await expect(hit).toBeVisible();
  await expect(active(alex)).toHaveAttribute('data-key', /^search:/); // the found entity is on top
  await alex.keyboard.press('Enter');

  await expect(palette(alex)).toHaveCount(0);
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/t\/GEN-\d+$/);
  await expect(alex.getByTestId('task-page-title')).toHaveText('Renew the Hydra licence');
});

test('a typo still finds it (trigram fallback); arrows move, Enter on navigation goes to the module', async () => {
  await openPalette(alex);
  await alex.getByTestId('palette-input').fill('hydar');
  await expect(item(alex, 'Renew the Hydra licence', 'search')).toBeVisible();
  await alex.getByTestId('palette-input').fill('messages');
  await expect(item(alex, 'Messages', 'navigation')).toBeVisible();
  await expect(active(alex)).toHaveAttribute('data-key', 'item:nav.module.messenger');
  await alex.keyboard.press('ArrowDown');
  await expect(active(alex)).not.toHaveAttribute('data-key', 'item:nav.module.messenger');
  await alex.keyboard.press('ArrowUp');
  await expect(active(alex)).toHaveAttribute('data-key', 'item:nav.module.messenger');
  await alex.keyboard.press('Enter');
  await expect(alex).toHaveURL(/\/acme\/m\/messenger/);
  await alex.getByTestId('nav-tasks').click();
});

test('“New task: купить молоко” → Enter → the task is in the list, and Maria sees it live', async () => {
  await openPalette(alex);
  await alex.getByTestId('palette-input').fill('купить молоко');
  const create = item(alex, 'New task: купить молоко', 'commands');
  await expect(create).toBeVisible();
  await expect(item(alex, 'Ask AI: купить молоко', 'ai')).toBeVisible();
  await expect(alex.getByTestId('palette-searching')).toHaveCount(0); // the list is settled before choosing
  for (let i = 0; i < 10 && (await active(alex).getAttribute('data-key')) !== 'item:tasks.new'; i++) await alex.keyboard.press('ArrowDown');
  await expect(active(alex)).toHaveAttribute('data-key', 'item:tasks.new');
  await alex.keyboard.press('Enter');

  await expect(palette(alex)).toHaveCount(0);
  await expect(alex.getByTestId('task-page-title')).toHaveText('купить молоко');
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/t\/GEN-\d+$/, { timeout: 3000 }); // the id in the address becomes the key
  await expect(row(maria, 'купить молоко')).toBeVisible({ timeout: 3000 });
  expect(await maria.evaluate(() => (window as unknown as { __noReload?: number }).__noReload)).toBe(1);
});

test('Esc closes the palette and gives the focus back to where it was', async () => {
  await openProject(alex);
  await alex.getByTestId('task-input').click();
  await alex.getByTestId('task-input').fill('half-typed');
  await openPalette(alex);
  await alex.getByTestId('palette-input').fill('anything');
  await alex.keyboard.press('Escape');
  await expect(palette(alex)).toHaveCount(0);
  await expect(alex.getByTestId('task-input')).toBeFocused();
  await expect(alex.getByTestId('task-input')).toHaveValue('half-typed');
  await alex.getByTestId('task-input').fill('');
  // Ctrl/⌘K toggles, from inside a text field too.
  await openPalette(alex);
  await alex.keyboard.press('ControlOrMeta+k');
  await expect(palette(alex)).toHaveCount(0);
});

test('Recent: the last opened entity and navigation items are on top of an empty palette', async () => {
  await openPalette(alex);
  const recent = alex.locator('[data-testid=palette-item][data-group=recent]');
  await expect(recent.first()).toBeVisible();
  await expect(recent.getByTestId('palette-item-title')).toContainText(['Messages', 'Renew the Hydra licence']);
  await expect(recent.getByText('New task: купить молоко')).toHaveCount(0); // query-built commands are not replayed
  await alex.keyboard.press('Escape');
});

test('a guest is not offered the commands the guest role may not run', async ({ browser }) => {
  // Alex invites a guest through the same command the Members screen uses.
  const r = await alex.request.post('/v1/commands/core.invite.create', { headers: { 'x-koles-space': 'acme' }, data: { input: { email: GUEST, role: 'guest' } } });
  expect(r.ok()).toBe(true);
  const [, token] = await waitForLetter(alex.request, GUEST, /\/invite\/([\w-]+)/);

  const ctx = await browser.newContext();
  const guest = await ctx.newPage();
  await login(guest, GUEST);
  expect((await guest.request.post('/v1/invites/accept', { data: { token } })).ok()).toBe(true);
  await guest.goto('/acme/m/tasks');
  await expect(guest.getByTestId('me-name')).toContainText('guest');
  await expect(guest.getByTestId('conn')).toHaveText('online');

  await openPalette(guest);
  await guest.getByTestId('palette-input').fill('купить молоко');
  await expect(item(guest, 'Ask AI: купить молоко', 'ai')).toBeVisible();
  await expect(item(guest, 'купить молоко', 'search')).toBeVisible(); // reading is allowed…
  // …and of the creating commands only what the manifests give a guest: a task (tasks plan §2)
  await expect(guest.locator('[data-testid=palette-item][data-group=commands]')).toHaveCount(1);
  await expect(item(guest, 'New task: купить молоко', 'commands')).toBeVisible();
  await guest.keyboard.press('Escape');

  // The server agrees: the command the palette hid is refused, the one it offered is run.
  const denied = await guest.request.post('/v1/commands/messenger.channel.create', { headers: { 'x-koles-space': 'acme' }, data: { input: { name: 'guest-try' } } });
  expect(denied.status()).toBe(403);
  const allowed = await guest.request.post('/v1/commands/tasks.task.create', { headers: { 'x-koles-space': 'acme' }, data: { input: { title: 'guest try' } } });
  expect(allowed.status()).toBe(200);
  await ctx.close();
});
