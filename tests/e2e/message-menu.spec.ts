/**
 * The menus of a message on a narrow screen (375×667): the last message of a channel stands right above the composer, so a
 * menu that opens downward has no room in the feed. “…”, the reaction picker and “Earlier versions” must be whole, inside the
 * window and not under the composer — every item can be pressed; with room below, a menu still opens downward. The keyboard
 * works as on any screen: Tab from “…” goes into the menu, Escape closes it.
 *
 * The page is a phone from `beforeAll` on; the last tests take another size for themselves and give it back. Every other spec runs at the
 * default desktop size, untouched.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';

const NARROW = { width: 375, height: 667 };
const SMALLEST = { width: 320, height: 568 };
const LANDSCAPE = { width: 667, height: 320 };
const DESKTOP = { width: 1280, height: 800 };
const RUN = Math.random().toString(36).slice(2, 7);
const COUNT = 30;
let alex: Page;
let channel = { id: '', discussionId: '' };
let lastId = '';

const row = (text: string) => alex.getByTestId('message').filter({ hasText: text });
const last = () => row(`Line ${COUNT} ${RUN}`);
const menuOf = (r: Locator) => r.getByRole('menu');

async function post(body: string) {
  const id = crypto.randomUUID();
  await alex.evaluate(async (input) => void (await window.__koles!.store.runBatch([{ command: 'core.message.post', input }])), { id, discussionId: channel.discussionId, body });
  return id;
}

/** What is not reachable of a popover's controls: outside the window, or something else is drawn over its middle. */
const unreachable = (pop: Locator, controls: string) =>
  pop.evaluate((el, sel) => {
    const bad: string[] = [];
    for (const c of el.querySelectorAll<HTMLElement>(sel)) {
      const r = c.getBoundingClientRect();
      const inside = r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!inside || !hit || !c.contains(hit)) bad.push(`${c.textContent?.trim()} at ${Math.round(r.top)}–${Math.round(r.bottom)}, drawn there: ${hit?.closest('[data-testid]')?.getAttribute('data-testid') ?? 'nothing'}`);
    }
    return bad;
  }, controls);

async function openMenu(r: Locator) {
  await r.hover();
  await r.getByTestId('message-more').click();
  await expect(menuOf(r)).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  await expect.poll(() => alex.evaluate(() => window.__koles?.store.conn)).toBe('online');
  channel = await alex.evaluate(async (name) => {
    const ids = { id: crypto.randomUUID(), discussionId: crypto.randomUUID() };
    await window.__koles!.store.runBatch([{ command: 'messenger.channel.create', input: { ...ids, name, mode: 'chat', isPrivate: true } }]);
    return ids;
  }, `menu-${RUN}`);
  for (let i = 1; i <= COUNT; i++) lastId = await post(`Line ${i} ${RUN}`);
  await alex.setViewportSize(NARROW);
  await alex.waitForTimeout(300); // a pending save of the workspace lands first
  await alex.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await alex.goto(`/acme/m/messenger/c/${channel.id}`);
  await expect(alex.getByTestId('mobile-shell')).toBeVisible();
  await expect(last()).toBeInViewport();
});

test.afterEach(async () => {
  await alex.keyboard.press('Escape');
});

test('“…” of the last message: every item is above the composer and can be pressed', async () => {
  await openMenu(last());
  await expect(menuOf(last()).getByTestId('message-delete')).toBeAttached();
  expect(await unreachable(menuOf(last()), '[role=menuitem]')).toEqual([]);
  const menu = (await menuOf(last()).boundingBox())!;
  const composer = (await alex.getByTestId('composer').boundingBox())!;
  expect(menu.y + menu.height).toBeLessThanOrEqual(composer.y);
  // a real press on the lowest item, the one the composer used to cover
  await menuOf(last()).getByTestId('message-delete').click();
  await expect(last()).toHaveCount(0);
  await alex.getByTestId('undo-toast-undo').click();
  await expect(last()).toBeVisible({ timeout: 15_000 });
});

test('the reaction picker of the last message is whole too', async () => {
  await last().hover();
  await last().getByTestId('react-open').click();
  const picker = last().getByTestId('reaction-picker');
  await expect(picker).toBeVisible();
  expect(await unreachable(picker, 'button')).toEqual([]);
});

test('“Earlier versions” of the last message is inside the window, whole after they load', async () => {
  await alex.evaluate(async (input) => void (await window.__koles!.store.runBatch([{ command: 'core.message.edit', input }])), { id: lastId, body: `Line ${COUNT} ${RUN} again` });
  await last().getByTestId('message-edited').click();
  await expect(menuOf(last()).getByTestId('revision')).toBeVisible();
  expect(await unreachable(menuOf(last()), '[data-testid=revision]')).toEqual([]);
});

test('with room below the menu opens downward; it goes with its message, and closes when that leaves the feed', async () => {
  const feed = alex.getByTestId('feed');
  const r = row(`Line ${COUNT - 10} ${RUN}`);
  await r.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await feed.evaluate((el) => el.scrollBy(0, -60)); // its toolbar stands a little above it
  await openMenu(r);
  const gap = async () => (await menuOf(r).boundingBox())!.y - (await r.getByTestId('message-more').boundingBox())!.y;
  const before = await gap();
  expect(before).toBeGreaterThan(0);
  expect(await unreachable(menuOf(r), '[role=menuitem]')).toEqual([]);
  await feed.evaluate((el) => el.scrollBy(0, 20));
  await expect.poll(gap).toBeCloseTo(before, 0);
  await feed.evaluate((el) => el.scrollTo(0, 0));
  await expect(menuOf(r)).toHaveCount(0);
  await feed.evaluate((el) => el.scrollTo(0, el.scrollHeight));
});

test('the keyboard: Enter on “…” opens, Tab goes into the menu, Escape closes and gives the focus back; a second press on “…” closes', async () => {
  const more = last().getByTestId('message-more');
  await last().hover();
  await more.focus();
  await alex.keyboard.press('Enter');
  await expect(menuOf(last())).toBeVisible();
  await alex.keyboard.press('Tab');
  await expect(menuOf(last()).getByRole('menuitem').first()).toBeFocused();
  await alex.keyboard.press('Escape');
  await expect(menuOf(last())).toHaveCount(0);
  await expect(more).toBeFocused(); // back where the person was, not at the top of the page
  await more.click();
  await expect(menuOf(last())).toBeVisible();
  await more.click();
  await expect(menuOf(last())).toHaveCount(0);
});

/** The same channel at another size, with its last message on the screen. */
async function at(size: { width: number; height: number }, check: () => Promise<void>) {
  await alex.setViewportSize(size);
  try {
    await alex.getByTestId('feed').evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(last()).toBeInViewport();
    await check();
  } finally {
    await alex.keyboard.press('Escape');
    await alex.setViewportSize(NARROW);
  }
}

test('the smallest phone: “Earlier versions”, as wide as the window, keeps off both edges', async () => {
  await alex.evaluate(async (input) => void (await window.__koles!.store.runBatch([{ command: 'core.message.edit', input }])), { id: lastId, body: `Line ${COUNT} ${RUN} on a small phone` });
  await at(SMALLEST, async () => {
    await last().getByTestId('message-edited').click();
    await expect(menuOf(last()).getByTestId('revision').first()).toBeVisible();
    const box = (await menuOf(last()).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(SMALLEST.width - 8);
  });
});

test('a phone on its side: long “Earlier versions” scroll, and stay where they were read when the feed moves', async () => {
  for (let i = 0; i < 12; i++) await alex.evaluate(async (input) => void (await window.__koles!.store.runBatch([{ command: 'core.message.edit', input }])), { id: lastId, body: `Line ${COUNT} ${RUN} edit ${i}` });
  await at(LANDSCAPE, async () => {
    await last().getByTestId('message-edited').click();
    await expect.poll(() => menuOf(last()).getByTestId('revision').count()).toBeGreaterThan(10);
    // near the end and not at it: the popover grows by what the feed moves, and its end comes nearer by as much
    const read = await menuOf(last()).evaluate((el) => {
      el.scrollTo(0, el.scrollHeight - el.clientHeight - 20);
      return el.scrollTop;
    });
    expect(read).toBeGreaterThan(0);
    await alex.getByTestId('feed').evaluate((el) => el.scrollBy(0, -2));
    await alex.waitForTimeout(100); // the place is counted anew on the scroll event
    expect(await menuOf(last()).evaluate((el) => el.scrollTop)).toBeCloseTo(read, 0);
  });
});

test('on a desktop the menu of the last message is whole as well', async () => {
  await at(DESKTOP, async () => {
    await openMenu(last());
    expect(await unreachable(menuOf(last()), '[role=menuitem]')).toEqual([]);
    const menu = (await menuOf(last()).boundingBox())!;
    expect(menu.y + menu.height).toBeLessThanOrEqual((await alex.getByTestId('composer').boundingBox())!.y);
  });
});
