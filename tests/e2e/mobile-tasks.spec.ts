/**
 * Tasks on a phone (MB2, plan § MB2; grill P2; prototype `mobile/MobileTasks.tsx`) in a real browser at 390×844: the
 * Tasks tab — Today / Upcoming / My tasks / Projects; a row swipes **left — done** (Undo in the toast brings it back), **right —
 * move** (a sheet: Tomorrow / Next week / Someday / a typed day; a task planned only by its deadline moves by its deadline,
 * Someday keeps a deadline), by mouse and by finger, a short swipe does nothing; ＋ opens the quick add with the module's
 * parser; a tap opens the task on the stack — its page with the Discussion tab (T1) — and Back returns; a project reads as a
 * list by status, whatever layout its address names.
 *
 * The phone's size is set per test (`setViewportSize`): every other spec runs at the default desktop size, untouched.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, day, entityData, meId, projectId } from './tasks-helpers.ts';

test.describe.configure({ mode: 'serial' });

const PHONE = { width: 390, height: 844 };
const RUN = Math.random().toString(36).slice(2, 7);
let alex: Page;
let me = '';
const ids: Record<string, string> = {};

const row = (p: Page, title: string) => p.locator(`[data-testid=mobile-task-row][data-title="${title}"]`);
const segment = (p: Page, key: string) => p.locator(`[data-testid=mobile-tasks-segment][data-segment=${key}]`);
const nextMonday = () => day((8 - new Date().getDay()) % 7 || 7);

/** The phone at `path` (the saved workspace forgotten first, so the URL decides). */
async function phone(p: Page, path: string) {
  await p.setViewportSize(PHONE);
  await p.waitForTimeout(300);
  await p.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await p.goto(path);
  await expect(p.getByTestId('mobile-shell')).toBeVisible();
  await expect.poll(() => p.evaluate(() => window.__koles?.store.conn)).toBe('online');
}

/** A mouse drag along a row by `dx` px. */
async function mouseSwipe(p: Page, r: Locator, dx: number) {
  const b = (await r.boundingBox())!;
  const x = b.x + b.width / 2;
  const y = b.y + b.height / 2;
  await p.mouse.move(x, y);
  await p.mouse.down();
  await p.mouse.move(x + dx / 4, y + 1, { steps: 3 });
  await p.mouse.move(x + dx, y + 2, { steps: 6 });
  await p.mouse.up();
}

/** A finger drag along a row by `dx` px (touch pointer events). */
async function touchSwipe(r: Locator, dx: number) {
  const target = r.getByTestId('mobile-task-open');
  const b = (await target.boundingBox())!;
  const y = b.y + 10;
  const x = b.x + b.width / 2;
  const at = (clientX: number) => ({ pointerType: 'touch', pointerId: 21, isPrimary: true, clientX, clientY: y, bubbles: true });
  await target.dispatchEvent('pointerdown', at(x));
  for (const f of [0.1, 0.4, 0.7, 1]) await target.dispatchEvent('pointermove', at(x + dx * f));
  await target.dispatchEvent('pointerup', at(x + dx));
}

async function task(title: string, fields: Record<string, unknown>) {
  const id = crypto.randomUUID();
  await command(alex, 'tasks.task.create', { id, title, assigneeId: me, projectId: null, ...fields });
  ids[title] = id;
  return id;
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  me = await meId(alex);
  await task(`Phone done ${RUN}`, { startOn: day(0) });
  await task(`Phone finger ${RUN}`, { startOn: day(0) });
  await task(`Phone move ${RUN}`, { startOn: day(0), startTime: '15:00' });
  await task(`Phone deadline ${RUN}`, { dueOn: day(0) });
  await task(`Phone typed ${RUN}`, { startOn: day(0) });
  await alex.setViewportSize(PHONE);
  await expect.poll(() => alex.evaluate(() => window.__koles?.store.conn)).toBe('online');
  await task(`Phone in GEN ${RUN}`, { projectId: await projectId(alex, 'GEN'), assigneeId: null });
});

test('the Tasks tab: Today / Upcoming / My tasks / Projects; Today lists mine with the count on the tab', async () => {
  await phone(alex, '/acme/m/tasks');
  await expect(alex.getByTestId('mobile-root')).toHaveAttribute('data-tab', 'tasks');
  await expect(alex.getByTestId('mobile-tasks-segment')).toHaveText(['Today', 'Upcoming', 'My tasks', 'Projects']);
  await expect(alex.getByTestId('mobile-today')).toBeVisible();
  for (const t of ['done', 'finger', 'move', 'deadline', 'typed']) await expect(row(alex, `Phone ${t} ${RUN}`)).toBeVisible();
  const badge = alex.locator('[data-testid=mobile-tab-badge][data-tab="tasks"]');
  await expect.poll(async () => Number((await badge.getAttribute('aria-label'))?.split(' ')[0] ?? 0)).toBeGreaterThanOrEqual(5);
  await segment(alex, 'mine').click();
  await expect(alex.getByTestId('mobile-tasks-mine')).toBeVisible();
  await expect(row(alex, `Phone done ${RUN}`)).toBeVisible();
  await segment(alex, 'upcoming').click();
  await expect(alex.getByTestId('mobile-upcoming-day').first()).toBeVisible();
  await segment(alex, 'today').click();
});

test('swipe left — done, Undo brings it back; by mouse and by finger; a short swipe does nothing', async () => {
  await phone(alex, '/acme/m/tasks');
  const r = row(alex, `Phone done ${RUN}`);
  await mouseSwipe(alex, r, 30);
  await expect(r).toHaveAttribute('data-category', 'todo');
  await mouseSwipe(alex, r, -160);
  await expect(alex.getByTestId('undo-toast')).toContainText('Completed');
  await expect(r).toHaveCount(0);
  await expect.poll(async () => (await entityData<{ category: string }>(alex, ids[`Phone done ${RUN}`]!))?.category).toBe('done');
  await alex.getByTestId('undo-toast').getByRole('button', { name: /undo/i }).click();
  await expect(r).toBeVisible();
  await expect.poll(async () => (await entityData<{ category: string }>(alex, ids[`Phone done ${RUN}`]!))?.category).toBe('todo');

  const f = row(alex, `Phone finger ${RUN}`);
  await touchSwipe(f, -160);
  await expect(f).toHaveCount(0);
  await expect(alex.getByTestId('undo-toast')).toContainText('Completed');
  // a tap on the status box does the same
  await row(alex, `Phone done ${RUN}`).getByTestId('mobile-task-check').click();
  await expect(row(alex, `Phone done ${RUN}`)).toHaveCount(0);
});

test('swipe right — move: Tomorrow keeps the time, a deadline-only task moves by its deadline, a typed day; Undo', async () => {
  await phone(alex, '/acme/m/tasks');
  await mouseSwipe(alex, row(alex, `Phone move ${RUN}`), 160);
  const sheet = alex.getByTestId('mobile-move-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('mobile-move-option')).toHaveText([/Tomorrow/, /Next week/, /Someday/]);
  await sheet.locator('[data-testid=mobile-move-option][data-choice=tomorrow]').click();
  await expect(sheet).toHaveCount(0);
  await expect(alex.getByTestId('undo-toast')).toContainText('→ Tomorrow');
  await expect(row(alex, `Phone move ${RUN}`)).toHaveCount(0);
  await expect.poll(async () => entityData<{ startOn: string; startTime: string }>(alex, ids[`Phone move ${RUN}`]!)).toMatchObject({ startOn: day(1), startTime: '15:00' });
  await segment(alex, 'upcoming').click();
  await expect(alex.getByTestId('mobile-upcoming-day').filter({ hasText: 'Tomorrow' }).locator(`[data-title="Phone move ${RUN}"]`)).toBeVisible();
  await alex.getByTestId('undo-toast').getByRole('button', { name: /undo/i }).click();
  await expect.poll(async () => (await entityData<{ startOn: string }>(alex, ids[`Phone move ${RUN}`]!))?.startOn).toBe(day(0));
  await segment(alex, 'today').click();

  // only a deadline: it moves by the deadline; Someday would drop nothing — it is off and says why
  await touchSwipe(row(alex, `Phone deadline ${RUN}`), 160);
  await expect(sheet.locator('[data-choice=someday]')).toBeDisabled();
  await expect(sheet.locator('[data-choice=someday]')).toContainText('keeps its deadline');
  await sheet.locator('[data-choice=nextWeek]').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('→ Deadline');
  await expect.poll(async () => entityData<{ dueOn: string; startOn: string | null }>(alex, ids[`Phone deadline ${RUN}`]!)).toMatchObject({ dueOn: nextMonday(), startOn: null });

  // a day typed as in the quick add
  await mouseSwipe(alex, row(alex, `Phone typed ${RUN}`), 160);
  await sheet.getByTestId('mobile-move-input').fill('in 3 days');
  await expect(sheet.getByTestId('mobile-move-day')).toBeEnabled();
  await sheet.getByTestId('mobile-move-day').click();
  await expect.poll(async () => (await entityData<{ startOn: string }>(alex, ids[`Phone typed ${RUN}`]!))?.startOn).toBe(day(3));
});

test('＋ opens the quick add: the module’s parser, the screen’s defaults', async () => {
  await phone(alex, '/acme/m/tasks');
  await alex.getByTestId('mobile-add-task').click();
  await expect(alex.getByTestId('mobile-quick-add')).toBeVisible();
  const input = alex.getByTestId('mobile-quick-add-input');
  await input.fill(`Phone quick ${RUN} tomorrow p1`);
  await expect(alex.getByTestId('mobile-quick-add').locator('[data-token=when]')).toBeVisible();
  await input.press('Enter');
  await expect(alex.getByTestId('mobile-quick-add')).toHaveCount(0);
  await expect(alex.getByTestId('undo-toast')).toContainText(`Phone quick ${RUN}`);
  const made = await alex.evaluate(
    (t) => [...window.__koles!.store.visible().values()].find((e) => e.type === 'tasks.task' && (e.data as { title: string }).title === t)?.data as { startOn: string; priority: string; assigneeId: string } | undefined,
    `Phone quick ${RUN}`,
  );
  expect(made).toMatchObject({ startOn: day(1), priority: 'urgent', assigneeId: me });
  await segment(alex, 'upcoming').click();
  await expect(row(alex, `Phone quick ${RUN}`)).toBeVisible();
  await segment(alex, 'today').click();
});

test('a tap opens the task on the stack — its page with the Discussion tab; Back returns to the list', async () => {
  await phone(alex, '/acme/m/tasks');
  await segment(alex, 'mine').click();
  await row(alex, `Phone move ${RUN}`).getByTestId('mobile-task-open').click();
  const screen = alex.getByTestId('mobile-screen');
  await expect(screen).toHaveAttribute('data-address', /^\/m\/tasks\/t\/[A-Z0-9]+-\d+$/);
  await expect(alex.getByTestId('task-page')).toBeVisible();
  const width = await alex.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(PHONE.width);
  await alex.getByTestId('tab-discussion').click();
  await expect(screen).toHaveAttribute('data-address', /\/discussion$/);
  await alex.getByTestId('mobile-back').click();
  await alex.getByTestId('mobile-back').click();
  await expect(screen).toHaveCount(0);
  await expect(alex.getByTestId('mobile-tasks')).toHaveAttribute('data-segment', 'mine');
});

test('a project reads as a list by status — on any layout’s address', async () => {
  await phone(alex, '/acme/m/tasks');
  await segment(alex, 'projects').click();
  await alex.locator('[data-testid=mobile-project][data-key=GEN]').click();
  await expect(alex.getByTestId('mobile-screen')).toHaveAttribute('data-address', '/m/tasks/p/GEN');
  await expect(alex.getByTestId('mobile-project-list')).toBeVisible();
  await expect(alex.getByTestId('mobile-project-status').first()).toBeVisible();
  await expect(row(alex, `Phone in GEN ${RUN}`)).toBeVisible();
  await alex.getByTestId('mobile-back').click();
  await phone(alex, '/acme/m/tasks/p/GEN/board');
  await expect(alex.getByTestId('mobile-project-list')).toHaveAttribute('data-key', 'GEN');
});
