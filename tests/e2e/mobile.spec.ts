/**
 * The phone (MB1, ADR 0018 §7; plan § MB1, D37, D44, D47, Q2; prototype `mobile/MobileApp.tsx`) in a real browser at
 * 390×844: narrowing the window below 768 px switches to the phone's shell live and back, what is open stays open; the
 * bottom tabs Inbox · Chats · Tasks · Search · You (a personal space: Inbox · Tasks · Search · You) with their badges, live;
 * a long press on You opens the space switcher; a conversation opens on the stack — Back by the browser, the ‹ and a swipe
 * from the left edge; an Inbox row swipes left — Done, right — Later, with Undo, by mouse and by finger, a short swipe does
 * nothing; Search marks the query and opens a hit on the stack; You — profile and status, the desktop's theme and density
 * (no skin), install; «Install app» in the profile menu; the manifest and the service worker make the app installable, and
 * a reload offline shows the shell from the cache.
 *
 * The phone's size is set per test (`setViewportSize`): every other spec runs at the default desktop size, untouched.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';

test.describe.configure({ mode: 'serial' });

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };
const RUN = Math.random().toString(36).slice(2, 7);

let alex: Page, maria: Page;
let alexId = '';
let general = { id: '', discussionId: '' };
let disc = ''; // a discussion everyone in Acme sees (Maria mentions Alex there)

const shell = (p: Page) => p.getByTestId('mobile-shell');
const tabKeys = (p: Page) => p.getByTestId('mobile-tabs').getByTestId('mobile-tab').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.tab));
const tab = (p: Page, key: string) => p.locator(`[data-testid=mobile-tab][data-tab="${key}"]`);
const rows = (p: Page, text: string) => p.getByTestId('mobile-inbox-row').filter({ hasText: text });

/** The number on a tab's badge (its label; the text caps at 99+); 0 without one. */
async function badge(p: Page, key: string): Promise<number> {
  const b = p.locator(`[data-testid=mobile-tab-badge][data-tab="${key}"]`);
  return (await b.count()) ? Number((await b.getAttribute('aria-label'))!.split(' ')[0]) : 0;
}

/** The phone at `path` (the saved workspace forgotten first, so the URL decides). */
async function phone(p: Page, path: string) {
  await p.setViewportSize(PHONE);
  await p.waitForTimeout(300); // a pending save of the workspace lands first
  await p.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await p.goto(path);
  await expect(shell(p)).toBeVisible();
  await expect.poll(() => p.evaluate(() => window.__koles?.store.conn)).toBe('online');
}

async function post(p: Page, input: { discussionId: string; body: string; mentions?: string[] }) {
  await p.evaluate(async (i) => {
    await window.__koles!.store.runBatch([{ command: 'core.message.post', input: { id: crypto.randomUUID(), ...i } }]);
  }, input);
}

/** A mouse drag along a row by `dx` px (pointer events of a real mouse). */
async function mouseSwipe(p: Page, row: Locator, dx: number) {
  const b = (await row.boundingBox())!;
  const x = b.x + b.width / 2;
  const y = b.y + 24;
  await p.mouse.move(x, y);
  await p.mouse.down();
  await p.mouse.move(x + dx / 4, y + 1, { steps: 3 });
  await p.mouse.move(x + dx, y + 2, { steps: 6 });
  await p.mouse.up();
}

/** A finger drag along a row by `dx` px (touch pointer events). */
async function touchSwipe(row: Locator, dx: number) {
  const target = row.getByTestId('mobile-inbox-open');
  const b = (await target.boundingBox())!;
  const y = b.y + 8;
  const x = b.x + b.width / 2;
  const at = (clientX: number) => ({ pointerType: 'touch', pointerId: 11, isPrimary: true, clientX, clientY: y, bubbles: true });
  await target.dispatchEvent('pointerdown', at(x));
  for (const f of [0.1, 0.4, 0.7, 1]) await target.dispatchEvent('pointermove', at(x + dx * f));
  await target.dispatchEvent('pointerup', at(x + dx));
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await expect.poll(() => p.evaluate(() => window.__koles?.store.conn)).toBe('online');
  alexId = await alex.evaluate(() => window.__koles!.store.session.accountId);
  general = await maria.evaluate(() => {
    const e = [...window.__koles!.store.visible().values()].find((x) => x.type === 'messenger.channel' && (x.data as { name?: string }).name === 'general')!;
    return { id: e.id, discussionId: (e.data as { discussionId: string }).discussionId };
  });
  disc = await maria.evaluate(async (title) => {
    const id = crypto.randomUUID();
    await window.__koles!.store.runBatch([{ command: 'core.discussion.create', input: { id, title, audience: null } }]);
    return id;
  }, `Phone check ${RUN}`);
});

test('narrower than 768 px the shell is the phone’s, live — and back; what is open stays open', async () => {
  await alex.setViewportSize(DESKTOP);
  await alex.waitForTimeout(300);
  await alex.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await alex.goto(`/acme/m/messenger/c/${general.id}`);
  await expect(alex.getByTestId('rail')).toBeVisible();
  await expect(shell(alex)).toHaveCount(0);
  await alex.evaluate((r) => ((window as unknown as { __mark: string }).__mark = r), RUN); // gone on a reload

  await alex.setViewportSize({ width: 767, height: 844 });
  await expect(shell(alex)).toBeVisible();
  await expect(alex.getByTestId('rail')).toHaveCount(0);
  await expect(alex.getByTestId('mobile-screen-title')).toHaveText('#general'); // the channel, on the stack
  await expect(alex).toHaveURL(new RegExp(`/acme/m/messenger/c/${general.id}$`));

  await alex.setViewportSize({ width: 768, height: 844 });
  await expect(alex.getByTestId('rail')).toBeVisible();
  await expect(shell(alex)).toHaveCount(0);
  await expect(alex).toHaveURL(new RegExp(`/acme/m/messenger/c/${general.id}$`));

  // opened on the phone → the desktop's focused pane is there
  await alex.setViewportSize(PHONE);
  await alex.getByTestId('mobile-back').click();
  await expect(alex.getByTestId('mobile-root')).toHaveAttribute('data-tab', 'messenger');
  await alex.locator('[data-testid=mobile-chat][data-channel=product]').click();
  await expect(alex.getByTestId('mobile-screen-title')).toHaveText('#product');
  const product = new URL(alex.url()).pathname;
  await alex.setViewportSize(DESKTOP);
  await expect(alex.getByTestId('rail')).toBeVisible();
  await expect(alex).toHaveURL(new RegExp(`${product}$`));
  expect(await alex.evaluate(() => window.__kolesWorkspace?.focusedPath())).toBe(product.replace(/^\/acme/, ''));
  expect(await alex.evaluate(() => (window as unknown as { __mark?: string }).__mark)).toBe(RUN); // never reloaded
});

test('the tabs of a team space: Inbox · Chats · Tasks · Search · You, with live badges', async () => {
  await phone(alex, '/acme/inbox');
  expect(await tabKeys(alex)).toEqual(['inbox', 'messenger', 'tasks', 'search', 'you']);
  await expect(tab(alex, 'inbox')).toHaveAttribute('aria-current', 'page');
  await expect(tab(alex, 'messenger')).toContainText('Chats');

  const inbox0 = await badge(alex, 'inbox');
  await post(maria, { discussionId: disc, body: `@Alex a question for the phone ${RUN}`, mentions: [alexId] });
  await expect.poll(() => badge(alex, 'inbox'), { timeout: 5000 }).toBe(inbox0 + 1);

  const chats0 = await badge(alex, 'messenger');
  await post(maria, { discussionId: general.discussionId, body: `Hello phone ${RUN}` });
  await expect.poll(() => badge(alex, 'messenger'), { timeout: 5000 }).toBeGreaterThan(chats0);
});

test('a personal space has no chats: Inbox · Tasks · Search · You (D37)', async ({ browser }) => {
  const { ctx, page } = await newSession(browser, `mob.${RUN}@gmail.com`);
  await expect(page).toHaveURL(/\/p\/[^/]+\/m\/tasks$/);
  await page.setViewportSize(PHONE);
  await expect(shell(page)).toBeVisible();
  expect(await tabKeys(page)).toEqual(['inbox', 'tasks', 'search', 'you']);
  await expect(page.getByTestId('mobile-root')).toHaveAttribute('data-tab', 'tasks'); // `/m/tasks` is the Tasks tab's root
  await expect(page.getByTestId('mobile-today')).toBeVisible();
  await ctx.close();
});

test('a long press on You opens the space switcher — the desktop’s; a tap opens You', async () => {
  await phone(alex, '/acme/inbox');
  const you = tab(alex, 'you');
  await you.hover();
  await alex.mouse.down();
  await alex.waitForTimeout(650);
  await alex.mouse.up();
  const sheet = alex.getByTestId('mobile-space-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('space-acme')).toBeVisible();
  await expect(sheet.getByTestId('space-settings-open')).toBeVisible();
  await expect(alex).toHaveURL(/\/acme\/inbox$/); // the press was not a tap
  await sheet.getByTestId('mobile-space-sheet-close').click();
  await expect(sheet).toHaveCount(0);

  await you.click();
  await expect(alex).toHaveURL(/\/acme\/you$/);
  await expect(alex.getByTestId('mobile-you')).toBeVisible();
});

test('the stack: a conversation opens over the tab; Back — the browser’s, the ‹, a swipe from the left edge', async () => {
  await phone(alex, '/acme/m/messenger');
  const open = async () => {
    await alex.locator('[data-testid=mobile-chat][data-channel=general]').click();
    await expect(alex.getByTestId('mobile-screen')).toHaveAttribute('data-address', `/m/messenger/c/${general.id}`);
    await expect(alex.getByTestId('mobile-tabs')).toHaveCount(0); // the tab bar shows at a root only
  };
  const atRoot = async () => {
    await expect(alex.getByTestId('mobile-screen')).toHaveCount(0);
    await expect(alex.getByTestId('mobile-root')).toHaveAttribute('data-tab', 'messenger');
    await expect(alex).toHaveURL(/\/acme\/m\/messenger$/);
  };

  await open();
  await alex.goBack();
  await atRoot();
  await alex.goForward(); // the entry keeps its stack
  await expect(alex.getByTestId('mobile-screen')).toHaveAttribute('data-address', `/m/messenger/c/${general.id}`);
  await alex.getByTestId('mobile-back').click();
  await atRoot();

  await open();
  const b = (await alex.getByTestId('mobile-screen').boundingBox())!;
  const y = b.y + b.height / 2;
  await alex.mouse.move(b.x + 6, y);
  await alex.mouse.down();
  await alex.mouse.move(b.x + 60, y + 2, { steps: 4 });
  await alex.mouse.move(b.x + 180, y + 4, { steps: 6 });
  await alex.mouse.up();
  await atRoot();
});

test('Inbox rows swipe: left — Done, right — Later (tomorrow 9:00), Undo in the toast; a mouse and a finger; short — nothing', async () => {
  await post(maria, { discussionId: disc, body: `@Alex first swipe ${RUN}`, mentions: [alexId] });
  await post(maria, { discussionId: disc, body: `@Alex second swipe ${RUN}`, mentions: [alexId] });
  await phone(alex, '/acme/inbox');
  const first = rows(alex, `first swipe ${RUN}`);
  const second = rows(alex, `second swipe ${RUN}`);
  await expect(first).toHaveAttribute('data-state', 'open');
  await expect(second).toHaveAttribute('data-state', 'open');

  // a short swipe springs back: nothing happens, nothing opens
  await mouseSwipe(alex, first, -50);
  await expect(first).toHaveAttribute('data-state', 'open');
  await expect(alex).toHaveURL(/\/acme\/inbox$/);

  // mouse, to the left: Done — the row leaves, Undo brings it back
  await mouseSwipe(alex, first, -170);
  await expect(first).toHaveCount(0);
  await expect(alex.getByTestId('undo-toast')).toContainText('Marked as done');
  await expect(alex).toHaveURL(/\/acme\/inbox$/); // the drag was not a tap on the row
  await alex.getByTestId('undo-toast-undo').click();
  await expect(first).toHaveAttribute('data-state', 'open');

  // a finger, to the right: Later, tomorrow 9:00 — under Later; Undo
  await touchSwipe(second, 160);
  await expect(second).toHaveAttribute('data-state', 'later');
  await expect(second.getByTestId('mobile-inbox-later')).toHaveCount(0); // a later row offers no Later
  await expect(alex.getByTestId('undo-toast')).toContainText('Tomorrow 9:00');
  const until = await alex.evaluate((id) => (window.__koles!.store.visible().get(id)?.data as { laterUntil?: string } | undefined)?.laterUntil, (await second.getAttribute('data-inbox-id'))!);
  expect(new Date(until!).getTime()).toBeGreaterThan(Date.now());
  await alex.getByTestId('undo-toast-undo').click();
  await expect(second).toHaveAttribute('data-state', 'open');

  // a finger, to the left: Done
  await touchSwipe(second, -160);
  await expect(second).toHaveCount(0);
});

test('Search marks the query in the results; a hit opens on the stack, Back returns to the results', async () => {
  const word = `quokka${RUN}`;
  await post(maria, { discussionId: general.discussionId, body: `Where is the ${word} report?` });
  // the server has it in its index before the screen asks
  await expect
    .poll(async () => ((await (await alex.request.get(`/v1/search?q=${word}`, { headers: { 'x-koles-space': 'acme' } })).json()) as { results: unknown[] }).results.length, { timeout: 10_000 })
    .toBeGreaterThan(0);
  await phone(alex, '/acme/search');
  await alex.getByTestId('mobile-search-input').fill(word);
  const hit = alex.getByTestId('mobile-search-hit').filter({ hasText: word }).first();
  await expect(hit).toBeVisible({ timeout: 10_000 });
  await expect(hit.getByTestId('search-mark').first()).toHaveText(new RegExp(`^${word}$`, 'i'));
  await hit.click();
  await expect(alex.getByTestId('mobile-screen')).toHaveAttribute('data-address', new RegExp(`^/m/messenger/c/${general.id}`));
  await expect(alex.getByTestId('mobile-screen-title')).toHaveText('#general');
  await alex.getByTestId('mobile-back').click();
  await expect(alex.getByTestId('mobile-search-input')).toHaveValue(word);
  await expect(hit).toBeVisible();
});

test('You: profile and status, the desktop’s theme and density — no skin, install, sign out', async () => {
  await phone(alex, '/acme/you');
  await expect(alex.getByTestId('mobile-you-profile')).toContainText('alex@acme.test');
  await alex.getByTestId('mobile-you-status').click();
  await expect(alex.getByTestId('mobile-screen-title')).toHaveText('Alex');
  await expect(alex.getByTestId('person-messenger')).toBeVisible(); // the status line (M4) — its editor on your own profile
  await alex.getByTestId('mobile-back').click();

  await alex.getByTestId('mobile-you-theme').locator('[data-value=dark]').click();
  await expect.poll(() => alex.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await alex.getByTestId('mobile-you-density').locator('[data-value=comfortable]').click();
  await expect.poll(() => alex.evaluate(() => document.documentElement.dataset.density)).toBe('comfortable');
  expect(await alex.evaluate(() => document.documentElement.dataset.skin ?? null)).toBeNull(); // Q2: no skin of its own
  await alex.getByTestId('mobile-you-theme').locator('[data-value=light]').click();
  await alex.getByTestId('mobile-you-density').locator('[data-value=compact]').click();
  await expect.poll(() => alex.evaluate(() => document.documentElement.dataset.theme)).toBe('light');

  // no install prompt from the browser: how to add it by hand; once it offers one — Install app
  await expect(alex.getByTestId('mobile-you-install-hint')).toBeVisible();
  await offerInstall(alex);
  await alex.getByTestId('mobile-you-install').click();
  await expect.poll(() => alex.evaluate(() => (window as unknown as { __prompted?: boolean }).__prompted)).toBe(true);
  await expect(alex.getByTestId('mobile-you-sign-out')).toContainText('alex@acme.test');
});

/** The browser's install prompt, as Chrome fires it when the app qualifies (headless Chrome does not show one itself). */
async function offerInstall(p: Page) {
  await p.evaluate(() => {
    const e = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: async () => void ((window as unknown as { __prompted?: boolean }).__prompted = true),
      userChoice: Promise.resolve({ outcome: 'dismissed' }),
    });
    (window as unknown as { __prompted?: boolean }).__prompted = false;
    window.dispatchEvent(e);
  });
}

test('the desktop’s profile menu offers «Install app» once the browser does', async () => {
  await alex.setViewportSize(DESKTOP);
  await alex.goto('/acme/inbox');
  await expect(alex.getByTestId('rail')).toBeVisible();
  await alex.getByTestId('profile-button').click();
  await expect(alex.getByTestId('profile-menu')).toBeVisible();
  await expect(alex.getByTestId('menu-install')).toHaveCount(0);
  await offerInstall(alex);
  await alex.getByTestId('menu-install').click();
  await expect.poll(() => alex.evaluate(() => (window as unknown as { __prompted?: boolean }).__prompted)).toBe(true);
  await expect(alex.getByTestId('profile-menu')).toHaveCount(0);
});

test('PWA: the manifest and the worker make the app installable; a reload offline shows the shell from the cache', async () => {
  const ctx = alex.context();
  // a dev server registers the worker only when asked (`apps/web/src/pwa.ts`); a production build always does
  await alex.evaluate(() => localStorage.setItem('koles:pwa', 'on'));
  await phone(alex, '/acme/inbox');
  await expect.poll(() => alex.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.active), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => alex.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 10_000 }).toBe(true);

  const cdp = await ctx.newCDPSession(alex);
  const manifest = await cdp.send('Page.getAppManifest');
  expect(manifest.errors.filter((e) => e.critical)).toEqual([]);
  const m = JSON.parse(manifest.data!) as { name: string; start_url: string; display: string; icons: Array<{ sizes: string; type: string }> };
  expect(m).toMatchObject({ name: 'Koles', start_url: '/', display: 'standalone' });
  expect(m.icons.filter((i) => i.type === 'image/png').map((i) => i.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
  // a Playwright context is incognito — the only thing Chrome may hold against installing here
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  expect(installabilityErrors.map((e) => e.errorId).filter((id) => id !== 'in-incognito')).toEqual([]);

  // the page and its code pass through the worker once (the worker took over after the first load)
  await alex.reload();
  await expect(shell(alex)).toBeVisible();
  await expect.poll(() => alex.evaluate(() => window.__koles?.store.conn)).toBe('online');
  await alex.waitForTimeout(1000); // the copies land in the cache
  expect(await alex.evaluate(async () => (await (await caches.open('koles-shell-dev')).keys()).length)).toBeGreaterThan(20);

  await ctx.setOffline(true);
  try {
    await alex.reload();
    await expect(shell(alex)).toBeVisible({ timeout: 15_000 });
    await expect(alex.getByTestId('mobile-inbox')).toBeVisible();
    await expect(tab(alex, 'you')).toBeVisible();
    // really offline: the server cannot be reached — the space came from this device (the page through the worker)
    expect(await alex.evaluate(() => fetch('/v1/health').then(() => 'reached', () => 'failed'))).toBe('failed');
    expect(await alex.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).workerStart > 0)).toBe(true);
  } finally {
    await ctx.setOffline(false);
  }
  await expect.poll(() => alex.evaluate(() => window.__koles?.store.conn), { timeout: 20_000 }).toBe('online');
  await alex.evaluate(async () => {
    localStorage.removeItem('koles:pwa');
    await (await navigator.serviceWorker.getRegistration())?.unregister();
  });
});
