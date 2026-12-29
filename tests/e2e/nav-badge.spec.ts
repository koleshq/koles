/**
 * The counters on the navigation (rail and phone tabs): each sits on the top-right corner of its icon's tile, at 1, 9 and 12
 * unread ("9+", the exact count in the name of the item), light and dark, and moves nothing around it; the phone's safe areas too.
 *
 * The positions are measured, and compared with pictures (`nav-badge.spec.ts-snapshots/`, made on Linux as CI is; after a
 * wanted change: `--update-snapshots`). In the pictures the names are hidden, since their fonts differ between machines; the
 * icons are the app's own SVG. Where the digit is in its circle: `nav-badge-center.spec.ts`. KOLES_E2E_SHOTS=<folder> saves the real look at 3× instead of comparing.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { login, waitForLetter } from './auth.ts';
import { day } from './tasks-helpers.ts';

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const SHOTS = process.env.KOLES_E2E_SHOTS;
const RUN = Math.random().toString(36).slice(2, 7);
const OWNER = `nora.${RUN}@badge-${RUN}.test`;
const GUEST = `gil.${RUN}@badge-${RUN}-guest.test`;

let nora: Page, gil: Page; // a space of their own: nobody else's messages in the counts
let slug = '';
let room = '';
let sent = 0;

async function command<T>(p: Page, name: string, input: Record<string, unknown>): Promise<T> {
  const r = await p.request.post(`/v1/commands/${name}`, { headers: { 'x-koles-space': slug }, data: { input } });
  expect(r.ok(), `${name}: ${await r.text()}`).toBe(true);
  return ((await r.json()) as { result: T }).result;
}

test.beforeAll(async ({ browser }) => {
  nora = await (await browser.newContext({ deviceScaleFactor: SHOTS ? 3 : 1 })).newPage();
  await login(nora, OWNER);
  await nora.getByTestId('space-name-input').fill(`Badge ${RUN}`);
  await nora.getByTestId('space-create').click();
  await expect(nora).toHaveURL(/\/m\/tasks$/);
  slug = new URL(nora.url()).pathname.split('/')[1]!;
  await nora.getByTestId('nav-members').click();
  await nora.getByTestId('invite-email').fill(GUEST);
  await nora.getByTestId('invite-send').click();
  const [link] = await waitForLetter(nora.request, GUEST, /http:\/\/localhost:\d+\/invite\/[\w-]+/);

  gil = await (await browser.newContext()).newPage();
  await gil.goto(link);
  await gil.getByTestId('invite-sign-in').click();
  await login(gil, GUEST, { goto: false });
  await gil.getByTestId('invite-accept').click();
  await expect(gil).toHaveURL(/\/m\/tasks$/);

  const me = (await (await nora.request.get('/v1/me', { headers: { 'x-koles-space': slug } })).json()) as { account: { id: string } };
  room = (await command<{ discussionId: string }>(gil, 'messenger.channel.create', { name: `badge-${RUN}`, mode: 'chat', isPrivate: true, memberIds: [me.account.id] })).discussionId;
  // the Tasks tab of the phone counts today's tasks
  for (const n of [1, 2, 3]) await command(nora, 'tasks.task.create', { id: crypto.randomUUID(), title: `Today ${n}`, assigneeId: me.account.id, dueOn: day(0) });
});
test.beforeEach(async () => {
  await nora.setViewportSize(DESKTOP);
  await nora.goto(`/${slug}/m/tasks`);
  await expect(nora.getByTestId('conn')).toHaveText('online');
});
test.afterAll(async () => {
  await Promise.all([nora, gil].map((p) => p?.context().close()));
});

/** `n` messages unread for Nora; the first mentions her, so Inbox has a counter as well. */
async function unread(n: number) {
  const me = await nora.evaluate(() => window.__koles!.store.session.accountId);
  for (; sent < n; sent++) await command(gil, 'core.message.post', { id: crypto.randomUUID(), discussionId: room, body: `Message ${sent + 1}`, ...(sent ? {} : { mentions: [me] }) });
}

async function setTheme(t: 'light' | 'dark') {
  await nora.evaluate((x) => window.__kolesUi!.setTheme(x), t);
  await expect.poll(() => nora.evaluate(() => document.documentElement.dataset.theme)).toBe(t);
}

/** How far the counter's centre is from the top-right corner of the icon's tile, and whether it is inside the window. */
const offset = (item: Locator, badge: string) =>
  item.evaluate((el, sel) => {
    const tile = el.querySelector('[data-nav-tile]')?.getBoundingClientRect();
    const b = el.querySelector(sel)?.getBoundingClientRect();
    if (!tile || !b) return null;
    return { x: Math.round((b.left + b.right) / 2 - tile.right), y: Math.round((b.top + b.bottom) / 2 - tile.top), height: b.height, pill: b.width >= b.height, inside: b.left >= 0 && b.right <= innerWidth };
  }, badge);
const at = (y: number) => ({ x: 0, y, height: 16, pill: true, inside: true });

/** The picture of `area` against the saved one; with KOLES_E2E_SHOTS its real look is saved instead. */
async function picture(name: string, area: () => Promise<{ x: number; y: number; width: number; height: number }>) {
  await nora.mouse.move(600, 400);
  const clip = await area();
  if (SHOTS) {
    await nora.screenshot({ path: `${SHOTS}/${name}.png`, clip });
    return;
  }
  if (process.platform !== 'linux') return; // letters are drawn differently elsewhere: only the positions are checked
  const style = await nora.addStyleTag({
    content: `[data-nav-label] { color: transparent !important }
      [data-testid$=-badge] { font-family: 'Liberation Sans', Arial, sans-serif !important }`,
  });
  // room for the edges of a few digits, far less than a counter that moved by two pixels
  await expect.soft(nora).toHaveScreenshot(`${name}.png`, { clip, maxDiffPixels: 40 });
  await style.evaluate((el) => (el as Element).remove());
}

const railItems = async () => {
  const [top, bottom] = await Promise.all(['nav-inbox', 'nav-messenger'].map(async (id) => (await nora.getByTestId(id).boundingBox())!));
  const rail = (await nora.getByTestId('rail').boundingBox())!;
  return { x: rail.x, y: top!.y - 8, width: rail.width, height: bottom!.y + bottom!.height - top!.y + 16 };
};
const tabBar = async () => {
  const b = (await nora.getByTestId('mobile-tabs').boundingBox())!;
  return { x: b.x, y: b.y - 8, width: b.width, height: b.height + 8 };
};

let empty: unknown; // where the items of the rail are without counters
const places = () => nora.getByTestId('rail').locator('[data-testid=nav-inbox], [data-testid^=nav-tasks], [data-testid=nav-messenger]').evaluateAll((els) => els.map((e) => [e, e.lastElementChild!].map((x) => JSON.stringify(x.getBoundingClientRect()))));

for (const n of [1, 9, 12]) {
  const text = n > 9 ? '9+' : String(n);

  test(`${n} unread: the counters of the rail and of the phone's tabs`, async () => {
    const messages = nora.getByTestId('nav-messenger');
    const count = nora.getByTestId('nav-messenger-badge');
    if (!sent) {
      await expect(count).toHaveCount(0);
      empty = await places();
    }
    await unread(n);
    await expect(messages).toHaveAccessibleName(`Messages, ${n} unread`);
    await expect.soft(count).toHaveText(text);
    await expect(nora.getByTestId('nav-inbox')).toHaveAccessibleName('Inbox, 1 needs you');
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(theme);
      await picture(`rail-${n}-${theme}`, railItems);
    }
    expect.soft(await offset(messages, '[data-testid=nav-messenger-badge]')).toEqual(at(0));
    expect.soft(await offset(nora.getByTestId('nav-inbox'), '[data-testid=inbox-badge]')).toEqual(at(0));
    expect.soft(await places(), 'nothing moved').toEqual(empty);

    await nora.setViewportSize(PHONE);
    const chats = nora.locator('[data-testid=mobile-tab][data-tab=messenger]');
    const tasks = nora.locator('[data-testid=mobile-tab][data-tab=tasks]');
    await expect(chats).toHaveAccessibleName(`Chats, ${n} new`);
    await expect.soft(chats.getByTestId('mobile-tab-badge')).toHaveText(text);
    await expect(tasks).toHaveAccessibleName('Tasks, 3 new');
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(theme);
      await picture(`mobile-${n}-${theme}`, tabBar);
    }
    // four pixels lower than the corner: the line over the open tab stays whole
    for (const tab of [chats, tasks]) expect.soft(await offset(tab, '[data-testid=mobile-tab-badge]')).toEqual(at(4));
  });
}

test('on the tile of the open item the ring parts the counter from the tile', async () => {
  await unread(12);
  await nora.goto(`/${slug}/m/messenger/browse`); // a screen that reads no channel
  await expect(nora.getByTestId('conn')).toHaveText('online');
  await expect(nora.getByTestId('nav-messenger')).toHaveAttribute('aria-current', 'page');
  await expect(nora.getByTestId('nav-messenger-badge')).toHaveText('9+');
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(theme);
    await picture(`rail-open-${theme}`, railItems);
  }
});

test('a larger default font of the browser: the counter keeps its shape and its place, inside the rail', async () => {
  await unread(12);
  const messages = nora.getByTestId('nav-messenger');
  await expect(nora.getByTestId('nav-messenger-badge')).toHaveText('9+');
  for (const px of [20, 24, 32]) {
    // every rem of the page follows the root, as it does the browser's setting
    const style = await nora.addStyleTag({ content: `html { font-size: ${px}px }` });
    await nora.setViewportSize(DESKTOP);
    expect.soft(await offset(messages, '[data-testid=nav-messenger-badge]'), `rail, ${px} px`).toEqual(at(0));
    const [rail, badge] = [(await nora.getByTestId('rail').boundingBox())!, (await nora.getByTestId('nav-messenger-badge').boundingBox())!];
    expect.soft({ width: badge.width, height: badge.height }, `${px} px`).toEqual({ width: 22, height: 16 });
    // with its ring of 2 px
    expect.soft(badge.x + badge.width + 2, `the rail's edge, ${px} px`).toBeLessThanOrEqual(rail.x + rail.width);
    await nora.setViewportSize(PHONE);
    const chats = nora.locator('[data-testid=mobile-tab][data-tab=messenger]');
    await expect(chats).toBeVisible();
    expect.soft(await offset(chats, '[data-testid=mobile-tab-badge]'), `phone, ${px} px`).toEqual(at(4));
    await style.evaluate((el) => (el as Element).remove());
  }
});

test('a private channel says so to a screen reader: in the sidebar, in Browse and in its header', async () => {
  await nora.goto(`/${slug}/m/messenger/browse`);
  await expect(nora.getByTestId('conn')).toHaveText('online');
  await expect(nora.getByTestId(`messenger-nav-channel-badge-${RUN}`)).toHaveAccessibleName(new RegExp(`^Private badge-${RUN}`));
  await expect(nora.getByTestId('messenger-browse-row').filter({ hasText: `badge-${RUN}` }).getByRole('img', { name: 'Private' })).toBeVisible();
  await gil.goto(`/${slug}/m/messenger`); // not Nora: her messages stay unread
  await gil.getByTestId(`messenger-nav-channel-badge-${RUN}`).click();
  await expect(gil.getByTestId('messenger-channel').getByRole('img', { name: 'Private' })).toBeVisible();
});

test('the licences of what is built in are one click away', async () => {
  await nora.getByTestId('profile-button').click();
  const [page] = await Promise.all([nora.context().waitForEvent('page'), nora.getByTestId('menu-notices').click()]);
  await expect(page.locator('body')).toContainText('Lucide Icons and Contributors');
  await expect(page.locator('body')).toContainText('Cole Bemis');
  await page.close();
});

test('the whole rail: every icon from one set, the open item in copper', async () => {
  await unread(12);
  await nora.goto(`/${slug}/inbox`);
  await expect(nora.getByTestId('conn')).toHaveText('online');
  await expect(nora.getByTestId('nav-messenger-badge')).toHaveText('9+');
  const rail = nora.getByTestId('rail');
  await expect(rail.locator('svg:not([data-icon])')).toHaveCount(0);
  await expect(rail.locator('svg:not([aria-hidden=true])')).toHaveCount(0);
  for (const id of ['nav-inbox', 'nav-tasks', 'nav-messenger', 'nav-members']) expect.soft((await nora.getByTestId(id).locator('svg').boundingBox())!.width).toBe(20);
  // letters: the space and the person
  const letters = await nora.addStyleTag({ content: '[data-testid=space-switcher], [data-testid=profile-button] { visibility: hidden }' });
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(theme);
    const accent = await nora.evaluate(() => {
      const probe = document.body.appendChild(Object.assign(document.createElement('i'), { className: 'text-accent' }));
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    });
    await expect.soft(nora.getByTestId('nav-inbox').locator('svg')).toHaveCSS('color', accent);
    await expect.soft(nora.getByTestId('nav-messenger').locator('svg')).not.toHaveCSS('color', accent);
    await picture(`rail-icons-${theme}`, async () => (await rail.boundingBox())!);
  }
  await letters.evaluate((el) => (el as Element).remove());
});

test('an installed app on a phone with a notch and a home bar: the tabs stay above the bar, the counters on their icons', async () => {
  await unread(1);
  await nora.setViewportSize(PHONE);
  const chats = nora.locator('[data-testid=mobile-tab][data-tab=messenger]');
  const before = (await chats.boundingBox())!;
  const cdp = await nora.context().newCDPSession(nora);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } });
  await expect.poll(async () => before.y - (await chats.boundingBox())!.y).toBe(34);
  expect(await offset(chats, '[data-testid=mobile-tab-badge]')).toEqual(at(4));
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: {} });
  await cdp.detach();
});
