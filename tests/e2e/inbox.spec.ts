/**
 * The Inbox (K4, ADR 0018 §3) in a real browser, two people: Alex mentions Maria in a discussion — within 2 s Maria has it
 * under Mentions and the badge on the Inbox item (first in the navigation) counts it, live, on whatever screen she is;
 * Alex has none, nor for mentioning himself. Maria's actions from the keyboard (J / K, E done, L later with presets,
 * N not for me, R / the Done view restore) each with Undo; a swipe on a touch screen (left — done, right — later, as on the
 * phone — MB2); opening an item opens its object —
 * the discussion (dev screen) or the task its discussion is about. An empty inbox says so.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';

test.describe.configure({ mode: 'serial' });

let alex: Page, maria: Page;
let alexId = '';
let mariaId = '';
const RUN = Math.random().toString(36).slice(2, 7);
let disc = ''; // a discussion everyone in Acme sees

const rows = (p: Page) => p.getByTestId('inbox-row');
const row = (p: Page, text: string) => rows(p).filter({ hasText: text });
const mentions = (p: Page) => p.locator('[data-testid="inbox-section"][data-section="mentions"]');
const list = (p: Page) => p.getByTestId('inbox-list');
/** The badge on the Inbox item of the navigation: the exact number of its label (absent = 0). */
async function badge(p: Page): Promise<number> {
  const b = p.getByTestId('inbox-badge');
  return (await b.count()) ? Number((await b.getAttribute('aria-label'))!.split(' ')[0]) : 0;
}

async function openInbox(p: Page, space = 'acme') {
  await p.goto(`/${space}/inbox`);
  await expect(p.getByTestId('conn')).toHaveText('online');
  await expect(p.getByTestId('inbox')).toBeVisible();
}

/** Post through the store (the composer runs the same command) — `mentions` as account ids. */
async function post(p: Page, input: { discussionId?: string; subjectId?: string; body: string; mentions?: string[] }) {
  await p.evaluate(async (i) => {
    const store = window.__koles!.store;
    await store.runBatch([{ command: 'core.message.post', input: { id: crypto.randomUUID(), ...i } }]);
  }, input);
}

/** A finger drag across a row by `dx` px (touch pointer events). */
async function swipe(r: Locator, dx: number) {
  const box = (await r.boundingBox())!;
  const y = box.y + box.height / 2;
  const x = box.x + box.width / 2;
  const at = (clientX: number) => ({ pointerType: 'touch', pointerId: 7, isPrimary: true, clientX, clientY: y, bubbles: true });
  await r.dispatchEvent('pointerdown', at(x));
  await r.dispatchEvent('pointermove', at(x + dx / 2));
  await r.dispatchEvent('pointermove', at(x + dx));
  await r.dispatchEvent('pointerup', at(x + dx));
}

/** Select a row with the keyboard: K to the top, then J until it is the selected one. */
async function select(p: Page, r: Locator) {
  await list(p).focus();
  for (let i = 0; i < 30 && (await r.getAttribute('data-selected')) !== 'true'; i++) await list(p).press(i === 0 ? 'Home' : 'j');
  await expect(r).toHaveAttribute('data-selected', 'true');
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await expect(p.getByTestId('conn')).toHaveText('online');
  alexId = await alex.evaluate(() => window.__koles!.store.session.accountId);
  mariaId = await maria.evaluate(() => window.__koles!.store.session.accountId);
  disc = await alex.evaluate(async (title) => {
    const store = window.__koles!.store;
    const id = crypto.randomUUID();
    await store.runBatch([{ command: 'core.discussion.create', input: { id, title, audience: null } }]);
    return id;
  }, `Inbox review ${RUN}`);
});

test('Inbox is first in the navigation; an empty inbox says so', async ({ browser }) => {
  await expect(alex.locator('nav a').first()).toHaveAttribute('data-testid', 'nav-inbox');
  const { page: bob } = await newSession(browser, EMAIL.Bob);
  await openInbox(bob, 'globex');
  await expect(bob.getByTestId('inbox-empty')).toContainText('You’re all caught up');
  await bob.getByTestId('inbox-view-done').click();
  await expect(bob.getByTestId('inbox-done-empty')).toBeVisible();
  await bob.context().close();
});

test('Alex mentions Maria in a discussion: within 2 s it is under Mentions for her, the badge counts it; Alex has none', async () => {
  // Maria is on another screen: the badge follows live wherever she is.
  await maria.goto('/acme/m/tasks');
  await expect(maria.getByTestId('conn')).toHaveText('online');
  const before = await badge(maria);

  await alex.goto(`/acme/dev/discussion/${disc}`);
  await expect(alex.getByTestId('discussion')).toBeVisible();
  const composer = alex.getByTestId('composer-input');
  await composer.fill('Hey @Ma');
  // pick by name, not by position: the highlighted option must be Maria before Enter
  await expect(alex.getByTestId('mention-picker').getByRole('option', { selected: true })).toHaveAccessibleName('Maria');
  await composer.press('Enter');
  await expect(composer).toHaveValue('Hey @Maria ');
  await composer.pressSequentially(`please review the launch ${RUN}`);
  await expect(composer).toHaveValue(`Hey @Maria please review the launch ${RUN}`); // the caret stayed after the mention
  const t0 = Date.now();
  await composer.press('Enter');
  await expect.poll(() => badge(maria), { timeout: 2000 }).toBe(before + 1);
  const took = Date.now() - t0;
  expect(took).toBeLessThanOrEqual(2000);

  await maria.getByTestId('nav-inbox').click();
  const r = mentions(maria).getByTestId('inbox-row').filter({ hasText: `please review the launch ${RUN}` });
  await expect(r).toBeVisible();
  await expect(r).toHaveAttribute('data-kind', 'core.mention');
  await expect(r.getByTestId('inbox-row-author')).toHaveText('Alex');
  await expect(r.getByTestId('inbox-row-context')).toContainText(`Inbox review ${RUN}`);
  await expect(r.getByTestId('inbox-row-title')).toHaveText('mentioned you');
  await expect(maria.getByTestId('inbox-count')).toHaveText(String(before + 1));

  // Alex: no item for the mention he wrote, none for mentioning himself.
  await post(alex, { discussionId: disc, body: `note to self ${RUN}`, mentions: [alexId] });
  await post(alex, { discussionId: disc, body: `sentinel for Maria ${RUN}`, mentions: [mariaId] });
  await expect(row(maria, `sentinel for Maria ${RUN}`)).toBeVisible({ timeout: 5000 });
  await openInbox(alex);
  await expect(row(alex, RUN)).toHaveCount(0);
});

test('E marks it done — Undo brings it back; the badge follows', async () => {
  const r = row(maria, `please review the launch ${RUN}`);
  const before = await badge(maria);
  await select(maria, r);
  await list(maria).press('e');
  await expect(r).toHaveCount(0);
  await expect(maria.getByTestId('undo-toast')).toContainText('Marked as done');
  await expect.poll(() => badge(maria)).toBe(before - 1);
  await maria.getByTestId('undo-toast-undo').click();
  await expect(maria.getByTestId('undo-toast')).toContainText('Undone 1 change');
  await expect(r).toBeVisible();
  await expect(r).toHaveAttribute('data-state', 'open');
  await expect.poll(() => badge(maria)).toBe(before);
});

test('L puts it off (Tomorrow 9:00, on her clock) into Later; back to the inbox from there', async () => {
  const r = row(maria, `please review the launch ${RUN}`);
  await select(maria, r);
  await list(maria).press('l');
  await expect(maria.getByTestId('inbox-later-menu')).toBeVisible();
  await expect(maria.getByTestId('inbox-later-menu').getByRole('menuitem')).toContainText(['In 3 hours', 'Tomorrow 9:00', 'Next Monday 9:00']);
  await list(maria).press('2');
  await expect(maria.getByTestId('undo-toast')).toContainText('Reminder set · Tomorrow 9:00');
  const later = maria.getByTestId('inbox-later').getByTestId('inbox-row').filter({ hasText: `please review the launch ${RUN}` });
  await expect(later).toBeVisible();
  await expect(later).toHaveAttribute('data-state', 'later');
  await expect(later.getByTestId('inbox-row-time')).toHaveText(/Tomorrow 9:00/);
  await expect(mentions(maria).getByTestId('inbox-row').filter({ hasText: `please review the launch ${RUN}` })).toHaveCount(0);
  // The server agrees: 9:00 tomorrow in the account's time zone (the browser's, synced by the shell).
  const until = await later.evaluate((el) => {
    const e = window.__koles!.store.visible().get(el.getAttribute('data-inbox-id')!)!;
    return (e.data as { laterUntil: string }).laterUntil;
  });
  expect(new Date(until).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })).toBe('09:00');

  await later.hover();
  await later.getByTestId('inbox-restore').click();
  await expect(mentions(maria).getByTestId('inbox-row').filter({ hasText: `please review the launch ${RUN}` })).toBeVisible();
});

test('N — not for me: out of the inbox, in the Done view, restored from there', async () => {
  const r = row(maria, `please review the launch ${RUN}`);
  await select(maria, r);
  await list(maria).press('n');
  await expect(r).toHaveCount(0);
  await expect(maria.getByTestId('undo-toast')).toContainText('Not for me');
  await maria.getByTestId('inbox-view-done').click();
  const handled = maria.getByTestId('inbox-handled').getByTestId('inbox-row').filter({ hasText: `please review the launch ${RUN}` });
  await expect(handled).toHaveAttribute('data-state', 'not_for_me');
  await expect(handled.getByTestId('inbox-row-time')).toHaveText('Not for me');
  await select(maria, handled);
  await list(maria).press('r');
  await expect(handled).toHaveCount(0);
  await maria.getByTestId('inbox-view-inbox').click();
  await expect(mentions(maria).getByTestId('inbox-row').filter({ hasText: `please review the launch ${RUN}` })).toBeVisible();
});

test('J / K walk the rows; Enter opens the discussion the mention is in', async () => {
  const first = rows(maria).first();
  await list(maria).focus();
  await list(maria).press('Home');
  await expect(first).toHaveAttribute('data-selected', 'true');
  if ((await rows(maria).count()) > 1) {
    await list(maria).press('j');
    await expect(rows(maria).nth(1)).toHaveAttribute('data-selected', 'true');
    await list(maria).press('k');
    await expect(first).toHaveAttribute('data-selected', 'true');
  }
  await select(maria, row(maria, `please review the launch ${RUN}`));
  await list(maria).press('Enter');
  await expect(maria).toHaveURL(new RegExp(`/acme/dev/discussion/${disc}$`));
  await expect(maria.getByTestId('discussion')).toBeVisible();
});

test('a mention in a task’s discussion opens the task', async () => {
  // A task both see (the demo seed's shared project).
  const task = await alex.evaluate(() => {
    const store = window.__koles!.store;
    return [...store.visible().values()].filter((e) => e.type === 'tasks.task').map((e) => ({ id: e.id, title: e.title }));
  });
  const mine = new Set(await maria.evaluate(() => [...window.__koles!.store.visible().values()].filter((e) => e.type === 'tasks.task').map((e) => e.id)));
  const shared = task.find((t) => mine.has(t.id));
  expect(shared, 'a task both Alex and Maria see').toBeTruthy();
  await post(alex, { subjectId: shared!.id, body: `can you take this task ${RUN}`, mentions: [mariaId] });
  await openInbox(maria);
  const r = row(maria, `can you take this task ${RUN}`);
  await expect(r).toBeVisible({ timeout: 5000 });
  await expect(r.getByTestId('inbox-row-context')).toContainText(shared!.title);
  await r.click();
  await expect(maria).toHaveURL(/\/acme\/m\/tasks\/t\//);
});

test('a swipe on a touch screen: left — done, right — tomorrow 9:00 (the phone’s directions, MB2)', async () => {
  await post(alex, { discussionId: disc, body: `swipe me left ${RUN}`, mentions: [mariaId] });
  await post(alex, { discussionId: disc, body: `swipe me right ${RUN}`, mentions: [mariaId] });
  await openInbox(maria);
  const left = row(maria, `swipe me left ${RUN}`);
  await expect(left).toBeVisible({ timeout: 5000 });
  await swipe(left, -140);
  await expect(left).toHaveCount(0);
  await expect(maria.getByTestId('undo-toast')).toContainText('Marked as done');
  const right = row(maria, `swipe me right ${RUN}`);
  await swipe(right, 140);
  await expect(maria.getByTestId('inbox-later').getByTestId('inbox-row').filter({ hasText: `swipe me right ${RUN}` })).toBeVisible();
  // A short drag springs back and does nothing.
  await post(alex, { discussionId: disc, body: `barely moved ${RUN}`, mentions: [mariaId] });
  const still = row(maria, `barely moved ${RUN}`);
  await expect(still).toBeVisible({ timeout: 5000 });
  await swipe(still, 30);
  await expect(still).toHaveAttribute('data-state', 'open');
  await expect(maria).toHaveURL(/\/acme\/inbox$/);
});
