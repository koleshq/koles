/**
 * Tasks — Calendar (L5b-3, plan §3, prototype tasks/Calendar.tsx + tasks/calendar/*): a bar (When → Deadline)
 * dragged to another day moves both dates in one batch — Maria sees it — and ⌘Z brings it back; an edge stretches the
 * Deadline; a day with five tasks shows “+N more” and opens them; Unscheduled: drag from it onto a day = When, drop into
 * it = no dates; a click on an empty day → quick add with that date; Week: a drop on the 14:30 slot sets the time (30
 * minutes), ghosts of an “every weekday” series next week (a click opens the series); M / W / D, ←/→, T.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { at, command, day, drag, entityData, freshKey, projectId, shot } from './tasks-helpers.ts';

let alex: Page, maria: Page;
const KEY = freshKey('C');
const L3 = 'tasks-l5b3';
let pid = '';
let F = ''; // the first day of the month grid
const ids: Record<string, string> = {};

const plus = (d: string, n: number) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)) + n)).toISOString().slice(0, 10);
const cell = (p: Page, d: string) => p.locator(`[data-testid=cal-day][data-day="${d}"]`);
const bar = (p: Page, title: string) => p.locator(`[data-testid=cal-span][data-title="${title}"]`);
const chip = (p: Page, title: string) => p.locator(`[data-testid=cal-chip][data-title="${title}"]`);
const settled = (p: Page) => expect(p.getByTestId('pending')).toHaveText('0', { timeout: 5000 });
type Dates = { startOn: string | null; startTime: string | null; dueOn: string | null };
const dates = async (p: Page, title: string) => {
  const d = await entityData<Dates>(p, ids[title]!);
  return d && { startOn: d.startOn, startTime: d.startTime, dueOn: d.dueOn };
};
const task = async (title: string, input: Record<string, unknown>) => (ids[title] = (await command<{ id: string }>(alex, 'tasks.task.create', { title, projectId: pid, ...input })).id);

async function openCalendar(p: Page) {
  await p.getByTestId(`tasks-nav-project-${KEY}`).click();
  await p.getByTestId('layout-calendar').click();
  await expect(p).toHaveURL(new RegExp(`/m/tasks/p/${KEY}/calendar`));
  await expect(p.getByTestId('calendar')).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) {
    await expect(p.getByTestId('conn')).toHaveText('online');
    await p.setViewportSize({ width: 1440, height: 900 });
  }
  await maria.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
  await command(alex, 'tasks.project.create', { name: `Calendar ${KEY}`, key: KEY, preset: 'simple' });
  await expect(alex.getByTestId(`tasks-nav-project-${KEY}`)).toBeVisible();
  pid = await projectId(alex, KEY);
});

test.afterAll(async () => {
  await alex.context().close();
  await maria.context().close();
});

test('Month: a bar dragged to another day moves When and the Deadline together; Maria sees it; ⌘Z brings it back', async () => {
  await openCalendar(alex);
  await openCalendar(maria);
  await expect(alex.getByTestId('calendar')).toHaveAttribute('data-mode', 'month');
  F = (await alex.getByTestId('calendar').getAttribute('data-from'))!;
  await task('Trip', { startOn: plus(F, 8), dueOn: plus(F, 9) });
  await expect(bar(alex, 'Trip')).toHaveAttribute('data-span-from', plus(F, 8));
  await expect(bar(alex, 'Trip')).toHaveAttribute('data-span-to', plus(F, 9));
  await settled(alex);
  // grabbed on its first day, dropped two days later
  await drag(alex, await at(bar(alex, 'Trip'), 0.2), await at(cell(alex, plus(F, 10)), 0.5, 0.7), 20);
  await expect.poll(() => dates(alex, 'Trip')).toEqual({ startOn: plus(F, 10), startTime: null, dueOn: plus(F, 11) });
  await expect(alex.getByTestId('undo-toast')).toContainText(`${KEY}-1 → When`);
  await expect(bar(maria, 'Trip')).toHaveAttribute('data-span-from', plus(F, 10), { timeout: 3000 });
  await expect(bar(maria, 'Trip')).toHaveAttribute('data-span-to', plus(F, 11));
  await settled(alex);
  await alex.keyboard.press('ControlOrMeta+z');
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone');
  await expect.poll(() => dates(alex, 'Trip')).toEqual({ startOn: plus(F, 8), startTime: null, dueOn: plus(F, 9) });
  await expect(bar(maria, 'Trip')).toHaveAttribute('data-span-from', plus(F, 8), { timeout: 3000 });
});

test('Month: pulling the end of a bar stretches the Deadline', async () => {
  await settled(alex);
  const edge = bar(alex, 'Trip').getByTestId('span-edge-end');
  await drag(alex, await at(edge), await at(cell(alex, plus(F, 12)), 0.5, 0.7), 15);
  await expect.poll(() => dates(alex, 'Trip')).toEqual({ startOn: plus(F, 8), startTime: null, dueOn: plus(F, 12) });
  await expect(bar(alex, 'Trip')).toHaveAttribute('data-span-to', plus(F, 12));
});

test('Month: a day with five tasks shows “+N more”; it opens the whole day', async () => {
  const busy = plus(F, 15);
  for (let i = 1; i <= 5; i++) await task(`Busy ${i}`, { startOn: busy });
  const more = alex.locator(`[data-testid=cal-more][data-more="${busy}"]`);
  await expect(more).toBeVisible();
  await expect(more).toHaveText(/^\+\d more$/);
  const shown = await alex.locator(`[data-testid=cal-chip][data-chip-day="${busy}"]`).count();
  expect(shown).toBeLessThan(5);
  await expect(more).toHaveText(`+${5 - shown} more`);
  await shot(alex, 'calendar-month', L3);
  await more.click();
  const pop = alex.getByTestId('cal-more-popover');
  await expect(pop.getByTestId('cal-chip')).toHaveCount(5);
  await pop.getByTestId('more-open-day').click();
  await expect(alex.getByTestId('calendar')).toHaveAttribute('data-mode', 'day');
  await expect(alex.getByTestId('calendar')).toHaveAttribute('data-from', busy);
  await alex.locator('[data-cal-mode=month]').click();
});

test('Unscheduled: drag from it onto a day sets When; a drop into it clears the dates', async () => {
  await task('Plan me', {});
  const panel = alex.getByTestId('unscheduled');
  await expect(panel.locator('[data-title="Plan me"]')).toBeVisible();
  await shot(alex, 'calendar-unscheduled', L3);
  await settled(alex);
  await drag(alex, await at(panel.locator('[data-title="Plan me"]')), await at(cell(alex, plus(F, 17)), 0.5, 0.7), 20);
  await expect.poll(() => dates(alex, 'Plan me')).toEqual({ startOn: plus(F, 17), startTime: null, dueOn: null });
  await expect(panel.locator('[data-title="Plan me"]')).toHaveCount(0);
  await expect(chip(alex, 'Plan me')).toHaveAttribute('data-chip-day', plus(F, 17));
  await settled(alex);
  await drag(alex, await at(chip(alex, 'Plan me')), await at(panel, 0.5, 0.5), 20);
  await expect.poll(() => dates(alex, 'Plan me')).toEqual({ startOn: null, startTime: null, dueOn: null });
  await expect(panel.locator('[data-title="Plan me"]')).toBeVisible();
  await expect(alex.getByTestId('undo-toast')).toContainText('no dates');
});

test('a click on an empty day → quick add with that date', async () => {
  const d = plus(F, 20);
  await cell(alex, d).click({ position: { x: 30, y: 60 } });
  await expect(alex.getByTestId('quick-add')).toBeVisible();
  await alex.getByTestId('quick-add-input').fill('Clicked a day');
  await alex.getByTestId('quick-add-input').press('Enter');
  await expect(chip(alex, 'Clicked a day')).toHaveAttribute('data-chip-day', d);
  const id = await chip(alex, 'Clicked a day').getAttribute('data-task-row');
  await expect.poll(async () => (await entityData<Dates>(alex, id!))?.startOn).toBe(d);
});

test('Week: a drop on the hours grid at 14:30 sets When + the time (30-minute slots); a bar and a timed block', async () => {
  // W with no task under the cursor switches to the week (with one, W would pick its When)
  await alex.getByTestId('cal-title').click();
  await alex.keyboard.press('Escape');
  await alex.keyboard.press('w');
  await expect(alex.getByTestId('calendar')).toHaveAttribute('data-mode', 'week');
  const W = (await alex.getByTestId('calendar').getAttribute('data-from'))!;
  await task('Week bar', { startOn: plus(W, 1), dueOn: plus(W, 3) });
  await task('Standup call', { startOn: plus(W, 1), startTime: '09:00' });
  await task('Slot me', {});
  await expect(alex.locator('[data-testid=cal-span][data-title="Week bar"]')).toBeVisible();
  await expect(alex.locator('[data-testid=cal-block][data-title="Standup call"]')).toHaveAttribute('data-time', '09:00');
  await settled(alex);
  const col = alex.locator(`[data-testid=cal-column][data-day="${plus(W, 2)}"]`);
  const box = (await col.boundingBox())!;
  const from = await at(alex.getByTestId('unscheduled').locator('[data-title="Slot me"]'));
  await drag(alex, from, { x: box.x + box.width / 2, y: box.y + 14.5 * 48 + 12 }, 25);
  await expect.poll(() => dates(alex, 'Slot me')).toEqual({ startOn: plus(W, 2), startTime: '14:30', dueOn: null });
  await expect(alex.locator('[data-testid=cal-block][data-title="Slot me"]')).toHaveAttribute('data-time', '14:30');
  await alex.locator('[data-testid=cal-block][data-title="Slot me"]').scrollIntoViewIfNeeded();
  await shot(alex, 'calendar-week', L3);
  // the keyboard way: the cursor on it, W → the When picker (not the week)
  await alex.locator('[data-testid=cal-block][data-title="Slot me"]').click();
  await alex.keyboard.press('w');
  await expect(alex.locator('[data-testid^=picker-]')).toBeVisible();
  await alex.keyboard.press('Escape');
  await alex.keyboard.press('Escape');
});

test('Week: ghosts of an “every weekday” series in a week ahead; a click opens the series; ←/→, T, D, M', async () => {
  await task('Daily check', { startOn: day(0), recurrence: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' });
  await alex.getByTestId('cal-title').click();
  await alex.keyboard.press('t');
  const W = (await alex.getByTestId('calendar').getAttribute('data-from'))!;
  // a week ahead past the days the tests above filled (up to F + 20: «Busy 1–5», «Clicked a day»): on some weekdays of
  // the real calendar those land next week, and its full all-day row folds a ghost into «+N more»
  let ahead = 7;
  while (plus(W, ahead) <= plus(F, 20)) ahead += 7;
  for (let i = 0; i < ahead / 7; i++) await alex.keyboard.press('ArrowRight');
  await expect(alex.getByTestId('calendar')).toHaveAttribute('data-from', plus(W, ahead));
  const ghosts = alex.locator('[data-testid=cal-ghost][data-ghost]');
  await expect(ghosts).toHaveCount(5);
  expect(await ghosts.evaluateAll((els) => els.map((e) => e.getAttribute('data-ghost-day') ?? '').toSorted((a, b) => a.localeCompare(b)))).toEqual([0, 1, 2, 3, 4].map((i) => plus(W, ahead + i)));
  await shot(alex, 'calendar-ghosts', L3);
  await ghosts.first().click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/t/${KEY}-\\d+`));
  await expect(alex.getByTestId('task-page-title')).toHaveText('Daily check');
  await alex.goBack();
  await expect(alex.getByTestId('calendar')).toBeVisible();
  await alex.getByTestId('cal-title').click();
  await alex.keyboard.press('d');
  await expect(alex.getByTestId('calendar')).toHaveAttribute('data-mode', 'day');
  await alex.keyboard.press('m');
  await expect(alex.getByTestId('calendar')).toHaveAttribute('data-mode', 'month');
});
